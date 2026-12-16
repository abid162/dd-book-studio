/**
 * Claude at the decision points. Each call is a short, independent Messages API call:
 * cached system prompt + cached character/brand reference images + only what the step needs.
 *
 * Structured output: each call offers exactly ONE tool with strict: true and tells Claude to
 * answer through it. (Current models - claude-opus-5-5 / claude-sonnet-5-5 - reject forced
 * tool_choice {type:"tool"} with a 400, so we use tool_choice auto + strict schema + a
 * re-prompt if no tool call came back. Output is validated with zod either way.)
 *
 * Backend: api.anthropic.com (ANTHROPIC_API_KEY) or OpenRouter's Anthropic-compatible Messages API
 * (OPENROUTER_API_KEY, base https://openrouter.ai/api, model anthropic/claude-opus-5.5). OpenRouter does
 * its own provider failover, so the Anthropic-only server-side-fallback beta is not sent there, and the
 * tool is not marked strict (zod validation + re-prompt still apply).
 */
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { claudeProvider, env, openRouterModel } from "./env";
import { db } from "./db";
import { storage } from "./storage";
import { decodeImage, encodeJpeg, fitLongEdge } from "./image";
import { costUsd } from "../lib/pricing";
import { getSettings } from "./settings";
import { SYSTEM_PROMPT } from "./prompts";

// ---------------------------------------------------------------- tools
export const TOOL_OUTPUTS = {
  write_generate_prompt: z.object({ prompt: z.string().min(1), must_keep: z.array(z.string()).default([]) }),
  review_image: z.object({
    verdict: z.enum(["accept", "reject"]),
    problems: z.array(z.string()),
    revised_prompt_or_fix: z.string().optional(),
    send_back_to: z.enum(["generate", "composite"]).optional(),
  }),
  write_code_notes: z.object({ extra_notes: z.string() }),
  qc_to_fixes: z.object({ fixes: z.array(z.string()) }),
  review_final: z.object({
    verdict: z.enum(["accept", "pasted_on", "defect"]),
    fix_sentence: z.string().optional(),
    reason: z.string(),
  }),
} as const;
export type ToolName = keyof typeof TOOL_OUTPUTS;
export type ToolOutput<T extends ToolName> = z.infer<(typeof TOOL_OUTPUTS)[T]>;

const TOOL_DEFS: Record<ToolName, { description: string; input_schema: Record<string, unknown> }> = {
  write_generate_prompt: {
    description: "Return the pose detail sentence that will be inserted into the image-generation prompt template (the {{pose_detail}} slot). State pose, gaze direction, hands, feet and crop explicitly, and name every object the child holds or touches. Also return must_keep: a checklist of every element of the original page that belongs to the child's layer and must survive the swap (held objects such as a balloon and its string, props, other characters in the layer, their logos), each as a short phrase with its position.",
    input_schema: {
      type: "object", additionalProperties: false, required: ["prompt", "must_keep"],
      properties: { prompt: { type: "string" }, must_keep: { type: "array", items: { type: "string" } } },
    },
  },
  review_image: {
    description: "Judge an image strictly against the quality bar and the original page. Any element on the must-keep checklist that is missing, cut off or changed is a reject. On reject, give the concrete problems and either a full revised prompt (for generations) or precise fix instructions (for composites). For composites, set send_back_to to 'generate' when the problem is in the generated layer itself (something missing or wrong in it) and cannot be fixed by compositing, otherwise 'composite'.",
    input_schema: {
      type: "object", additionalProperties: false, required: ["verdict", "problems"],
      properties: {
        verdict: { type: "string", enum: ["accept", "reject"] },
        problems: { type: "array", items: { type: "string" } },
        revised_prompt_or_fix: { type: "string" },
        send_back_to: { type: "string", enum: ["generate", "composite"] },
      },
    },
  },
  write_code_notes: {
    description: "Return page-specific extra notes for the compositing engineer (empty string if none are needed).",
    input_schema: { type: "object", additionalProperties: false, required: ["extra_notes"], properties: { extra_notes: { type: "string" } } },
  },
  qc_to_fixes: {
    description: "Turn every relevant QC finding into one plain fix sentence. Ignore pure resolution/print-size notes. Rewrite details (e.g. 'curls') to match the new character.",
    input_schema: { type: "object", additionalProperties: false, required: ["fixes"], properties: { fixes: { type: "array", items: { type: "string" } } } },
  },
  review_final: {
    description: "Review the final page against the original page: every must-keep element present, outfit correct, medals spelled exactly 'Moo'/'Baa', bear logos present, nothing moved, the character does not look pasted on. Say 'reads too small' in reason if the character reads too small.",
    input_schema: {
      type: "object", additionalProperties: false, required: ["verdict", "reason"],
      properties: {
        verdict: { type: "string", enum: ["accept", "pasted_on", "defect"] },
        fix_sentence: { type: "string" },
        reason: { type: "string" },
      },
    },
  },
};

// ---------------------------------------------------------------- inputs
export interface LabeledImage { label: string; path: string }
export interface ClaudeCall<T extends ToolName> {
  tool: T;
  runId: string | null;
  page: number | null;
  model: string;
  /** Character + brand references (sent first, cached). */
  refs: LabeledImage[];
  /** Step-specific images. */
  images: LabeledImage[];
  text: string;
}

export interface ClaudeResult<T extends ToolName> { output: ToolOutput<T>; costUsd: number }

async function imageBlock(path: string, cache = false): Promise<Anthropic.ImageBlockParam> {
  const img = fitLongEdge(decodeImage(await storage().download(path)), 1568);
  const b64 = Buffer.from(encodeJpeg(img, 90)).toString("base64");
  return {
    type: "image",
    source: { type: "base64", media_type: "image/jpeg", data: b64 },
    ...(cache ? { cache_control: { type: "ephemeral" as const } } : {}),
  };
}

async function buildContent(call: ClaudeCall<ToolName>): Promise<Anthropic.ContentBlockParam[]> {
  const blocks: Anthropic.ContentBlockParam[] = [];
  if (call.refs.length) {
    blocks.push({ type: "text", text: "REFERENCE IMAGES (the new character and brand details):" });
    for (let i = 0; i < call.refs.length; i++) {
      blocks.push({ type: "text", text: call.refs[i].label });
      blocks.push(await imageBlock(call.refs[i].path, i === call.refs.length - 1));
    }
  }
  for (const im of call.images) {
    blocks.push({ type: "text", text: im.label });
    blocks.push(await imageBlock(im.path));
  }
  blocks.push({ type: "text", text: `${call.text}\n\nAnswer only by calling the ${call.tool} tool.` });
  return blocks;
}

// ---------------------------------------------------------------- real
let client: Anthropic | null = null;

async function callReal<T extends ToolName>(call: ClaudeCall<T>): Promise<ClaudeResult<T>> {
  const viaOpenRouter = claudeProvider() === "openrouter";
  client ??= viaOpenRouter
    ? new Anthropic({ apiKey: null, authToken: env().OPENROUTER_API_KEY, baseURL: env().OPENROUTER_BASE_URL, maxRetries: 3 })
    : new Anthropic({ apiKey: env().ANTHROPIC_API_KEY });
  const settings = await getSettings();
  const tool = {
    name: call.tool, description: TOOL_DEFS[call.tool].description, input_schema: TOOL_DEFS[call.tool].input_schema as Anthropic.Tool.InputSchema,
    ...(viaOpenRouter ? {} : { strict: true }),
  };
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: (await buildContent(call)) as Anthropic.Beta.BetaContentBlockParam[] }];
  const price = settings.prices[call.model] ?? settings.prices["claude-opus-5-5"];
  let totalCost = 0;
  let usageSum = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await client.beta.messages.create({
      model: viaOpenRouter ? openRouterModel(call.model) : call.model,
      max_tokens: 16000,
      ...(viaOpenRouter ? {} : { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }),
      output_config: { effort: settings.effort },
      system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
      tools: [tool],
      tool_choice: { type: "auto" },
      messages,
    });
    const u = res.usage;
    const step = {
      input_tokens: u.input_tokens ?? 0,
      output_tokens: u.output_tokens ?? 0,
      cache_read_input_tokens: u.cache_read_input_tokens ?? 0,
      cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0,
    };
    usageSum = {
      input_tokens: usageSum.input_tokens + step.input_tokens,
      output_tokens: usageSum.output_tokens + step.output_tokens,
      cache_read_input_tokens: usageSum.cache_read_input_tokens + step.cache_read_input_tokens,
      cache_creation_input_tokens: usageSum.cache_creation_input_tokens + step.cache_creation_input_tokens,
    };
    totalCost += costUsd(step, price);

    if (res.stop_reason === "refusal") {
      await logClaude(call, `REFUSED (${res.stop_details?.category ?? "unknown"})`, usageSum, totalCost);
      throw new Error(`Claude declined the request (${res.stop_details?.category ?? "refusal"})`);
    }
    const use = res.content.find((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use" && b.name === call.tool);
    if (use) {
      const parsed = TOOL_OUTPUTS[call.tool].safeParse(use.input);
      if (parsed.success) {
        await logClaude(call, JSON.stringify(parsed.data), usageSum, totalCost);
        return { output: parsed.data as ToolOutput<T>, costUsd: totalCost };
      }
      messages.push({ role: "assistant", content: res.content as Anthropic.Beta.BetaContentBlockParam[] });
      messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: use.id, is_error: true, content: `Invalid input: ${parsed.error.message}. Call ${call.tool} again with valid input.` }] });
    } else {
      messages.push({ role: "assistant", content: res.content as Anthropic.Beta.BetaContentBlockParam[] });
      messages.push({ role: "user", content: [{ type: "text", text: `Please answer only by calling the ${call.tool} tool.` }] });
    }
  }
  await logClaude(call, "ERROR: no valid tool call after re-prompt", usageSum, totalCost);
  throw new Error(`Claude did not return a valid ${call.tool} call`);
}

async function logClaude(call: ClaudeCall<ToolName>, message: string, u: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number }, cost: number) {
  await db().insertLog({
    run_id: call.runId, page: call.page, role: "claude",
    message: `[${call.tool}] ${message}`,
    input_tokens: u.input_tokens, output_tokens: u.output_tokens, cache_read_tokens: u.cache_read_input_tokens, cost_usd: cost,
  });
}

// ---------------------------------------------------------------- mock
import { mockClaude } from "./mocks/claude-mock";

export async function callClaude<T extends ToolName>(call: ClaudeCall<T>): Promise<ClaudeResult<T>> {
  if (claudeProvider() === "mock") {
    const { output, usage } = mockClaude(call);
    const parsed = TOOL_OUTPUTS[call.tool].parse(output) as ToolOutput<T>;
    const settings = await getSettings();
    const cost = costUsd(usage, settings.prices[call.model] ?? settings.prices["claude-opus-5-5"]);
    await logClaude(call, `(mock) ${JSON.stringify(parsed)}`, { ...usage, cache_read_input_tokens: usage.cache_read_input_tokens ?? 0 }, cost);
    return { output: parsed, costUsd: cost };
  }
  return callReal(call);
}
