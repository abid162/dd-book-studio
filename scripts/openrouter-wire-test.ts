/**
 * Checks the OpenRouter wiring without a real key: a fake Anthropic-compatible server stands in for
 * https://openrouter.ai/api and records what the app sends.
 *   npm run test:openrouter
 */
export {};
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const seen: Array<{ path: string; headers: Record<string, string | string[] | undefined>; body: any }> = [];
let replies = 0;
const server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
  seen.push({ path: req.url ?? "", headers: req.headers, body });
  replies++;
  // 1st reply: no tool call (forces the re-prompt), 2nd: a valid tool call.
  const content = replies === 1
    ? [{ type: "text", text: "Looks fine to me." }]
    : [{ type: "tool_use", id: "toolu_1", name: "review_image", input: { verdict: "accept", problems: [] } }];
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    id: `msg_${replies}`, type: "message", role: "assistant", model: body.model, content,
    stop_reason: replies === 1 ? "end_turn" : "tool_use", stop_sequence: null,
    usage: { input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  }));
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const port = (server.address() as { port: number }).port;

Object.assign(process.env, {
  MOCK_MODE: "true", MOCK_ROOT: mkdtempSync(join(tmpdir(), "dd-or-")),
  ANTHROPIC_API_KEY: "", OPENROUTER_API_KEY: "sk-or-test-key", OPENROUTER_BASE_URL: `http://127.0.0.1:${port}`,
});
const { seedMockStorage } = await import("../src/server/mocks/seed");
const { callClaude } = await import("../src/server/claude");
const { claudeProvider, openRouterModel } = await import("../src/server/env");
await seedMockStorage();

const results: Array<[string, boolean, string?]> = [];
const check = (n: string, ok: boolean, info?: string) => { results.push([n, ok, info]); console.log(`${ok ? "PASS" : "FAIL"}  ${n}${info ? `  (${info})` : ""}`); };

check("provider is openrouter", claudeProvider() === "openrouter");
check("model mapping", openRouterModel("claude-opus-5-5") === "anthropic/claude-opus-5.5" && openRouterModel("claude-sonnet-5-5") === "anthropic/claude-sonnet-5.5" && openRouterModel("anthropic/claude-opus-5.5") === "anthropic/claude-opus-5.5");

try {
  const r = await callClaude({
    tool: "review_image", runId: null, page: 2, model: "claude-opus-5-5",
    refs: [{ label: "Ref:", path: "pipeline-assets/studio/brand/baa_1.png" }],
    images: [{ label: "Image 1:", path: "pipeline-assets/studio/brand/baa_2.png" }],
    text: "Review this.",
  });
  const first = seen[0];
  check("calls <base>/v1/messages", seen.length === 2 && first.path.startsWith("/v1/messages"), `${seen.length} calls, ${first?.path}`);
  check("sends the OpenRouter key as Bearer, no x-api-key", first.headers.authorization === "Bearer sk-or-test-key" && !first.headers["x-api-key"]);
  check("model is the OpenRouter slug", first.body.model === "anthropic/claude-opus-5.5", first.body.model);
  check("no Anthropic-only beta / fallbacks", !String(first.headers["anthropic-beta"] ?? "").includes("server-side-fallback") && first.body.fallbacks === undefined);
  check("tool offered, not strict, tool_choice auto", first.body.tools?.length === 1 && first.body.tools[0].strict === undefined && first.body.tool_choice?.type === "auto");
  check("effort + cached system prompt sent", !!first.body.output_config?.effort && first.body.system?.[0]?.cache_control?.type === "ephemeral");
  check("images sent as base64 image blocks", first.body.messages[0].content.filter((b: any) => b.type === "image" && b.source?.type === "base64").length === 2);
  check("re-prompt after a reply with no tool call, then valid output", r.output.verdict === "accept" && seen[1].body.messages.length === 3);
  check("cost tracked", r.costUsd > 0, `$${r.costUsd.toFixed(4)}`);
} catch (err) {
  check("no exception", false, (err as Error).message);
}
server.close();
const failed = results.filter((x) => !x[1]).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
