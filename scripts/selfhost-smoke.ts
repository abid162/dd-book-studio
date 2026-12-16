/**
 * Smoke test for the self-hosted Node server, over HTTP only (no direct imports of server state):
 *   npm run build:selfhost && npm run selfhost:smoke
 * Starts dist-server/server.mjs in MOCK_MODE on a spare port with a temp MOCK_ROOT, then logs in,
 * creates a character through signed uploads, runs two pages and waits until the built-in dispatcher
 * timer + in-process background handlers have moved them to a review/done step.
 */
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodePng, placeholder } from "../src/server/image";
import { seedMockStorage } from "../src/server/mocks/seed";

const PORT = 5199;
const BASE = `http://127.0.0.1:${PORT}`;
const root = mkdtempSync(join(tmpdir(), "dd-selfhost-"));
const env = {
  ...process.env, MOCK_MODE: "true", MOCK_ROOT: root, PORT: String(PORT), DISPATCH_EVERY_SECONDS: "2",
  MOCK_N8N_MIN_S: "0.5", MOCK_N8N_MAX_S: "1.5", MOCK_N8N_ERROR_RATE: "0", MOCK_CLAUDE_ACCEPT_RATE: "1",
  JOB_SPACING_SECONDS: "0.5", APP_PASSWORD: "smoke-password-123", SESSION_SECRET: "s".repeat(40), ANTHROPIC_API_KEY: "", OPENROUTER_API_KEY: "",
};
process.env.MOCK_ROOT = root;
process.env.MOCK_MODE = "true";
await seedMockStorage();

const child = spawn(process.execPath, ["dist-server/server.mjs"], { env, stdio: ["ignore", "pipe", "pipe"] });
let out = "";
child.stdout.on("data", (d) => (out += d));
child.stderr.on("data", (d) => (out += d));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const results: Array<[string, boolean, string?]> = [];
const check = (n: string, ok: boolean, info?: string) => { results.push([n, ok, info]); console.log(`${ok ? "PASS" : "FAIL"}  ${n}${info ? `  (${info})` : ""}`); };

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* not up yet */ } await sleep(100); }
  check("healthz answers", (await fetch(`${BASE}/healthz`)).ok);
  check("SPA route serves index.html", (await (await fetch(`${BASE}/runs/whatever`)).text()).includes("<div id=\"root\""));
  check("probe path //?pp=env does not crash", (await fetch(`${BASE}//?pp=env`)).status < 500);
  check("functions reject without cookie", (await fetch(`${BASE}/.netlify/functions/runs`)).status === 401);

  const login = await fetch(`${BASE}/.netlify/functions/auth-login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "smoke-password-123" }) });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  check("login sets cookie", login.ok && cookie.startsWith("dd_session="));
  const api = async (path: string, init: RequestInit = {}) => {
    const r = await fetch(`${BASE}/.netlify/functions/${path}`, { ...init, headers: { "content-type": "application/json", cookie, ...(init.headers ?? {}) } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`${path}: HTTP ${r.status} ${JSON.stringify(j)}`);
    return j as any;
  };

  const up = await api("characters", { method: "POST", body: JSON.stringify({ action: "upload-urls", slug: "smoke-kid" }) });
  for (const k of ["full", "outfit"] as const) {
    const r = await fetch(new URL(up[k].url, BASE), { method: up[k].method ?? "PUT", headers: { "content-type": "image/png", ...(up[k].headers ?? {}) }, body: new Blob([new Uint8Array(encodePng(placeholder(256, 384, [120, 90, 190], ["SMOKE", k])))]) });
    if (!r.ok) throw new Error(`upload ${k}: ${r.status}`);
  }
  const { character } = await api("characters", { method: "POST", body: JSON.stringify({ display_name: "Smoke", slug: "smoke-kid", pronoun: "he", description: "a small test boy in a blue jumper and grey trousers", upload_full_path: up.full.path, upload_outfit_path: up.outfit.path }) });
  check("character created", !!character?.id);

  let refs = "";
  for (let i = 0; i < 40 && refs !== "done"; i++) { await sleep(500); refs = (await api("characters")).characters.find((c: any) => c.id === character.id)?.refs_status; }
  check("dispatcher timer stored the references (dd-store)", refs === "done", refs);

  const { run } = await api("runs", { method: "POST", body: JSON.stringify({ name: "smoke", character_id: character.id, pages: [2, 4] }) });
  await api("runs", { method: "POST", body: JSON.stringify({ id: run.id, action: "start" }) });
  let steps: string[] = [];
  for (let i = 0; i < 120; i++) {
    await sleep(1000);
    const d = await api(`runs?id=${run.id}`);
    steps = (d.pages ?? d.page_runs ?? []).map((p: any) => p.step);
    if (steps.length && steps.every((s) => !["pending", "generate", "composite", "qc", "final", "fallback", "cover"].includes(s))) break;
  }
  check("pages advanced past the queue via timer + background handler", steps.length === 2 && steps.every((s) => s !== "pending"), steps.join(","));
  check("background advance went through the HTTP path", !/could not invoke advance-background/.test(out));
} catch (err) {
  check("no exception", false, (err as Error).message);
} finally {
  child.kill("SIGTERM");
  await sleep(500);
}
const failed = results.filter((r) => !r[1]);
if (failed.length) console.log("\n--- server output ---\n" + out.slice(-4000));
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
