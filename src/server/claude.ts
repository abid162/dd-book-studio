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
import { claudeProvider, env, mockCreditOut, openRouterModel } from "./env";
import { db } from "./db";
import { storage } from "./storage";
import { decodeImage, encodeJpeg, fitLongEdge } from "./image";
import { costUsd } from "../lib/pricing";
import { getSettings } from "./settings";
import { SYSTEM_PROMPT } from "./prompts";
import { blocksClaude, creditHold, CreditError, isClaudeCreditError, openHold } from "./credit";

// ---------------------------------------------------------------- tools
const BoxZ = z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), w: z.number().min(0).max(1), h: z.number().min(0).max(1) });
const BOX_JSON = {
  type: "object", additionalProperties: false, required: ["x", "y", "w", "h"],
  properties: { x: { type: "number" }, y: { type: "number" }, w: { type: "number" }, h: { type: "number" } },
};

export const TOOL_OUTPUTS = {
  analyze_photo: z.object({
    usable: z.boolean(),
    problems: z.array(z.string()),
    children_in_photo: z.number().int().min(0),
    apparent_age: z.number().min(0).max(99),
    face_box: BoxZ,
    skin_box: BoxZ,
    hair_box: BoxZ.nullable(),
    wears_hijab: z.boolean(),
    hair: z.string(),
    eyes: z.string(),
    face: z.string(),
    details: z.array(z.string()),
  }),
  locate_head: z.object({
    zone: z.object({ cx: z.number().min(0).max(1), cy: z.number().min(0).max(1), rx: z.number().min(0.01).max(0.6), ry: z.number().min(0.01).max(0.6) }),
    skin_box: BoxZ,
    hair_box: BoxZ.nullable(),
  }),
  judge_character: z.object({
    candidates: z.array(z.object({
      index: z.number().int().min(1),
      likeness: z.number().min(0).max(10),
      style: z.number().min(0).max(10),
      quality: z.number().min(0).max(10),
      problems: z.array(z.string()),
    })).min(1),
    best: z.number().int().min(1),
    fix: z.string(),
  }),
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
  analyze_photo: {
    description: "Check a buyer's photo of their child and describe the child's face for a book illustrator. usable=false if there is not exactly one child, the face is not clearly visible (too small, blurred, turned away, covered by sunglasses, a mask or a filter), or the person is clearly not a child; problems are short sentences for the buyer. Boxes are normalised 0..1 (x, y = top-left): face_box around the face, skin_box a patch of plain cheek or forehead skin (no hair, eyes or shadow), hair_box a patch of plain hair (null if the hair is covered). Describe ONLY the head: hair (colour, texture straight/wavy/curly/coily, length, style, parting, fringe), eyes (colour, shape), face (shape, eyebrows, cheeks, nose, smile), details (freckles, dimples, glasses, gap tooth, birthmark...). Never describe the body or clothes.",
    input_schema: {
      type: "object", additionalProperties: false,
      required: ["usable", "problems", "children_in_photo", "apparent_age", "face_box", "skin_box", "hair_box", "wears_hijab", "hair", "eyes", "face", "details"],
      properties: {
        usable: { type: "boolean" }, problems: { type: "array", items: { type: "string" } },
        children_in_photo: { type: "integer" }, apparent_age: { type: "number" },
        face_box: BOX_JSON, skin_box: BOX_JSON, hair_box: { anyOf: [BOX_JSON, { type: "null" }] },
        wears_hijab: { type: "boolean" }, hair: { type: "string" }, eyes: { type: "string" }, face: { type: "string" },
        details: { type: "array", items: { type: "string" } },
      },
    },
  },
  locate_head: {
    description: "On a full-body character image, return the ellipse (normalised 0..1, centre cx, cy and radii rx, ry as a share of the image width and height) that covers the area a head swap may change, skin_box: a patch of plain face skin, and hair_box: a patch of plain hair (null if the hair is covered). For a character with visible hair, the ellipse covers the whole head, all of the hair (buns, curls) and the neck down to the collar, with a small margin, and nothing of the outfit below the collar. For a character in a hijab, it covers only the face opening inside the hijab, not the hijab.",
    input_schema: {
      type: "object", additionalProperties: false, required: ["zone", "skin_box", "hair_box"],
      properties: {
        zone: { type: "object", additionalProperties: false, required: ["cx", "cy", "rx", "ry"], properties: { cx: { type: "number" }, cy: { type: "number" }, rx: { type: "number" }, ry: { type: "number" } } },
        skin_box: BOX_JSON,
        hair_box: { anyOf: [BOX_JSON, { type: "null" }] },
      },
    },
  },
  judge_character: {
    description: "Score each numbered candidate 0-10 on likeness (would the parent recognise their child from the photo: hair colour, texture and style, skin tone, eye colour, face shape and identity details), style (looks rendered by the same 3D animation studio as the template, not a photo pasted on and not a different cartoon style; reads about 7 years old) and quality (eyes, teeth, ears, hairline, hands, no seam at the neck, no white fringe, head size in proportion to the body). List concrete problems. best = the index of the best candidate. fix = one short paragraph telling the image model what to change next time (empty if nothing).",
    input_schema: {
      type: "object", additionalProperties: false, required: ["candidates", "best", "fix"],
      properties: {
        candidates: {
          type: "array",
          items: {
            type: "object", additionalProperties: false, required: ["index", "likeness", "style", "quality", "problems"],
            properties: { index: { type: "integer" }, likeness: { type: "number" }, style: { type: "number" }, quality: { type: "number" }, problems: { type: "array", items: { type: "string" } } },
          },
        },
        best: { type: "integer" }, fix: { type: "string" },
      },
    },
  },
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
const MAX_TOKENS = 16_000;
/** A little more than a real call reserves, so the probe does not pass on a balance that real calls would fail on. */
const PROBE_MAX_TOKENS = 20_000;

function anthropic(): Anthropic {
  client ??= claudeProvider() === "openrouter"
    ? new Anthropic({ apiKey: null, authToken: env().OPENROUTER_API_KEY, baseURL: env().OPENROUTER_BASE_URL, maxRetries: 3 })
    : new Anthropic({ apiKey: env().ANTHROPIC_API_KEY });
  return client;
}

/**
 * Is there credit for a real call? Providers check the balance against max_tokens before running, so this asks
 * for a one-word answer with a full-size max_tokens. It is refused for free, or costs a fraction of a cent.
 */
export async function probeClaude(): Promise<{ ok: boolean; error?: string }> {
  if (claudeProvider() === "mock") return { ok: !mockCreditOut("claude") };
  const model = (await getSettings()).claude_model;
  try {
    await anthropic().messages.create({
      model: claudeProvider() === "openrouter" ? openRouterModel(model) : model,
      max_tokens: PROBE_MAX_TOKENS, messages: [{ role: "user", content: "Reply with the single word OK." }],
    }, { maxRetries: 0, timeout: 60_000 });
    return { ok: true };
  } catch (err) {
    const status = (err as { status?: number }).status;
    // a request the provider judged on its content got past the credit check
    const pastCredit = !isClaudeCreditError(err) && [400, 404, 413, 422].includes(status ?? 0);
    return { ok: pastCredit, error: (err as Error).message };
  }
}

async function callReal<T extends ToolName>(call: ClaudeCall<T>): Promise<ClaudeResult<T>> {
  const viaOpenRouter = claudeProvider() === "openrouter";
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
    const res = await anthropic().beta.messages.create({
      model: viaOpenRouter ? openRouterModel(call.model) : call.model,
      max_tokens: MAX_TOKENS,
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
  // the account is known to be empty: don't build and send a large request just to be refused
  const hold = await creditHold();
  if (hold && blocksClaude(hold)) throw new CreditError(hold.reason);
  try {
    return await callProvider(call);
  } catch (err) {
    if (!isClaudeCreditError(err)) throw err;
    const reason = (err as Error).message;
    await openHold("claude", reason);
    throw new CreditError(reason);
  }
}

async function callProvider<T extends ToolName>(call: ClaudeCall<T>): Promise<ClaudeResult<T>> {
  if (claudeProvider() === "mock") {
    if (mockCreditOut("claude")) throw Object.assign(new Error("402 (mock) This request requires more credits, or fewer max_tokens."), { status: 402 });
    const { output, usage } = mockClaude(call);
    const parsed = TOOL_OUTPUTS[call.tool].parse(output) as ToolOutput<T>;
    const settings = await getSettings();
    const cost = costUsd(usage, settings.prices[call.model] ?? settings.prices["claude-opus-5-5"]);
    await logClaude(call, `(mock) ${JSON.stringify(parsed)}`, { ...usage, cache_read_input_tokens: usage.cache_read_input_tokens ?? 0 }, cost);
    return { output: parsed, costUsd: cost };
  }
  return callReal(call);
}
