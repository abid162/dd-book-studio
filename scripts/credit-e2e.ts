/**
 * Running out of AI credit, end to end in mock mode (no network):
 *   npm run mock:credit
 * Books and photo builds must wait and carry on by themselves after a top-up: no page in needs_human,
 * no failed build, no try used. Also checks the real Claude client against a fake OpenRouter.
 */
export {};
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "dd-credit-"));
Object.assign(process.env, {
  MOCK_MODE: "true", ADVANCE_INLINE: "true", MOCK_ROOT: root,
  MOCK_N8N_MIN_S: "0.02", MOCK_N8N_MAX_S: "0.08", MOCK_N8N_ERROR_RATE: "0", MOCK_CLAUDE_ACCEPT_RATE: "1", MOCK_CREDIT_OUT: "",
  MAX_PARALLEL_JOBS: "3", JOB_SPACING_SECONDS: "0",
  APP_PASSWORD: "test-password", SESSION_SECRET: "x".repeat(40), ANTHROPIC_API_KEY: "", OPENROUTER_API_KEY: "",
});

const { seedMockStorage } = await import("../src/server/mocks/seed");
const { mockWrite, storage } = await import("../src/server/storage");
const { db } = await import("../src/server/db");
const svc = await import("../src/server/services");
const { dispatch } = await import("../src/server/dispatcher");
const { blank, encodeJpeg, encodePng, fillRect } = await import("../src/server/image");
const { getSettings, saveSettings } = await import("../src/server/settings");
const cb = await import("../src/server/character-build");
const credit = await import("../src/server/credit");
const { callClaude, probeClaude } = await import("../src/server/claude");

const results: boolean[] = [];
const check = (name: string, ok: boolean, info?: string) => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${info ? `  (${info})` : ""}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const out = (what: string) => { process.env.MOCK_CREDIT_OUT = what; };

await seedMockStorage();
const figure = (head: [number, number, number]) => {
  const img = blank(1024, 1536, [255, 255, 255]);
  fillRect(img, 440, 154, 143, 200, head);
  fillRect(img, 358, 384, 307, 690, [40, 70, 150]);
  return img;
};
const refs = { ref_full_path: "pipeline-assets/characters/zainab/ref_full.png", ref_outfit_path: "pipeline-assets/characters/zainab/ref_outfit.png" };
mockWrite(refs.ref_full_path, encodePng(figure([240, 200, 170])));
mockWrite(refs.ref_outfit_path, encodePng(figure([255, 255, 255])));
const character = await db().insertCharacter({ slug: "zainab", display_name: "ZAINAB", pronoun: "she", description: "a 7 year old girl, the template", ...refs });

async function book(name: string, pages: number[]) {
  const run = await svc.createRun({ name, character_id: character.id, pages });
  await svc.runAction(run.id, "start");
  return run.id;
}
const steps = async (id: string) => (await db().listPageRuns(id)).map((p) => p.step);
/** Dispatch until `ok`; with force, every tick also presses "Check now" instead of waiting minutes. */
async function until(ok: () => Promise<boolean>, force = false, maxMs = 90_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    if (force) await credit.checkCredit({ force: true });
    await dispatch();
    if (await ok()) return true;
    await sleep(30);
  }
  return false;
}
const allDone = async (...ids: string[]) => (await Promise.all(ids.map(steps))).flat().every((s) => s === "done");
const ticks = async (n: number) => { for (let i = 0; i < n; i++) { await dispatch(); await sleep(60); } };
const jobsOf = async (...ids: string[]) => (await Promise.all(ids.map((id) => db().listJobsByRun(id)))).flat();
const retries = async (...ids: string[]) => (await jobsOf(...ids)).filter((j) => ((j.payload as any)._meta?.retries ?? 0) > 0).length;

// ---- 1. Claude runs out in the middle of two books, at every kind of step
{
  const a = await book("claude-a", [2, 4, 8, 1]), b = await book("claude-b", [6, 11]);
  const seen = new Set<string>();
  let human = 0;
  for (let round = 0; round < 12 && !(await allDone(a, b)); round++) {
    await ticks(2);
    out("claude");
    await until(async () => !!(await credit.creditHold()), false, 1_500);
    for (const s of [...(await steps(a)), ...(await steps(b))]) { seen.add(s); if (s === "needs_human" || s.startsWith("review_g") || s === "review_final") human++; }
    out("");
    await until(async () => !(await credit.creditHold()), true, 5_000);
  }
  await until(() => allDone(a, b), true);
  check("Claude out of credit again and again: no page stops, both books finish", human === 0 && (await allDone(a, b)), `seen while paused: ${[...seen].join(" ")}`);
  check("no job was retried or made twice", (await retries(a, b)) === 0 && (await jobsOf(a, b)).every((j) => /_v1$/.test(j.job_name)));
}

// ---- 2. the hold itself: nothing is sent, the state survives a restart, check times are respected
{
  out("claude");
  const a = await book("hold", [2, 6]);
  const h = await credit.creditHold();
  check("a page that cannot start keeps its step and the hold opens", !!h && h.needs.join() === "claude" && (await steps(a)).every((s) => s === "pending"), (await steps(a)).join(" "));
  const saved = JSON.parse(new TextDecoder().decode(await storage().download(credit.CREDIT_PATH)));
  check("the hold is saved, so a restart keeps it", saved.hold?.since === h?.since);
  const store = await db().insertJob({ run_id: null, page: null, kind: "store", job_name: "store_x_v1", payload: { files: [] } });
  const before = (await db().listLogs(a)).length;
  await ticks(4);
  check("waiting is quiet: no sends, no log lines, no checks before their time", (await jobsOf(a)).length === 0 && (await db().listLogs(a)).length === before && h!.checks === 0);
  check("character copies (dd-store) still go out", (await db().getJobByName(store.job_name))!.status === "done");
  out("");
  await ticks(2);
  check("credit back, but not checked yet: still held", !!(await credit.creditHold()));
  h!.next_check_at = new Date(Date.now() - 1).toISOString();
  check("the timed check releases the books by itself", (await until(() => allDone(a))) && !(await credit.creditHold()));
  const logs = (await db().listLogs(a)).map((l) => l.message).join("\n");
  check("the book's log says when it paused and when it went on", /Out of credit, so the book is paused/.test(logs) && /Credit is back/.test(logs));
}

// ---- 3. n8n runs out ("Payment required"): jobs go back to the queue, one trial at a time
{
  const a = await book("images", [2, 4, 6, 11]);
  out("images");
  await until(async () => (await credit.creditHold())?.needs.includes("images") ?? false);
  await ticks(6);
  const sentNow = async () => (await db().listJobsByStatus(["sent", "running"])).length;
  let maxSent = 0;
  const trials = new Set<string>();
  for (let i = 0; i < 12; i++) { await credit.checkCredit({ force: true }); await dispatch(); maxSent = Math.max(maxSent, await sentNow()); trials.add((await credit.creditHold())?.trial ?? ""); await sleep(40); }
  const h = (await credit.creditHold())!;
  check("n8n out of credit: books wait and only one trial job goes out at a time", !!h && h.checks > 1 && maxSent === 1 && !(await steps(a)).includes("needs_human"), `checks=${h?.checks} maxSent=${maxSent}`);
  trials.delete("");
  check("a different job is used for each trial", trials.size > 1, [...trials].join(" "));
  out("");
  check("after the top-up the book finishes with no try used", (await until(() => allDone(a), true)) && (await retries(a)) === 0);
}

// ---- 4. dd-code uses OpenAI, which can run out on its own
{
  const a = await book("coder", [2, 6]);
  out("coder");
  await until(async () => (await credit.creditHold())?.needs.includes("coder") ?? false);
  await ticks(3);
  const held = (await steps(a)).join(" ");
  out("");
  check("OpenAI out of quota pauses and carries on too", (await until(() => allDone(a), true)) && (await retries(a)) === 0, held);
}

// ---- 5. "Forbidden": a spent key limit when several jobs say it, a content block when only one does
{
  const a = await book("forbidden-many", [2, 4, 6]);
  out("forbidden");
  await until(async () => !!(await credit.creditHold()));
  await ticks(4);
  check("Forbidden on several pages pauses the books", !!(await credit.creditHold()) && !(await steps(a)).includes("needs_human"));
  out("");
  check("and they finish once it is lifted", await until(() => allDone(a), true));

  // forget the outage above, then let one page alone be refused while nothing else fails
  for (const j of await db().listJobsByStatus(["error"])) await db().updateJob(j.id, { finished_at: new Date(Date.now() - 3 * 3600_000).toISOString() });
  const b = await book("forbidden-one", [2]);
  out("forbidden");
  const stopped = await until(async () => (await steps(b)).includes("needs_human"), false, 15_000);
  check("one page that is always Forbidden stops alone and does not pause the studio", stopped && !(await credit.creditHold()), (await steps(b)).join(" "));
  out("");
}

// ---- 6. a job that failed before the release, but is only looked at after it, does not pause everything again
{
  const a = await book("late", [2]);
  const j = (await jobsOf(a))[0];
  await credit.openHold("claude", "test");
  await db().updateJob(j.id, { status: "error", result: { outputs: [], error: "Payment required" }, finished_at: new Date().toISOString() });
  await sleep(5);
  await credit.checkCredit({ force: true });
  await dispatch();
  const again = await credit.creditHold();
  check("an old credit error is sent again without a new pause", !again && (await until(() => allDone(a))) && (await jobsOf(a)).every((x) => /_v1$/.test(x.job_name)));
}

// ---- 7. a book the user paused stays paused
{
  const a = await book("user-paused", [2]);
  await svc.runAction(a, "pause");
  await credit.openHold("images", "test");
  await until(async () => !(await credit.creditHold()), true, 5_000);
  await ticks(3);
  check("a hold ends even if the only queued job is in a book the user paused, and that book stays paused", !(await credit.creditHold()) && (await db().getRun(a))!.status === "paused" && (await jobsOf(a))[0].status === "queued");
}

// ---- 8. characters from a photo
{
  const s = await getSettings();
  await saveSettings({ ...s, build: { ...s.build, studio_review: false, auto_start_run: false } });
  // small, so the one-pass enhancement (which has no retries) is covered as well
  const img = blank(300, 300, [200, 210, 220]);
  fillRect(img, 90, 45, 120, 135, [150, 100, 70]);
  const photo = "pipeline-runs/builds/uploads/credit/photo_1.jpg";
  await storage().upload(photo, encodeJpeg(img, 92), "image/jpeg");
  const { id } = await cb.createBuild({ name: "Amina", kind: "girl", photos: [photo], source: "dashboard" });
  const get = async () => (await cb.getBuild(id))!;
  const paused = new Set<string>();
  let bad = "";
  for (let round = 0; round < 30 && (await get()).status === "running"; round++) {
    out(["claude", "images", "claude,images"][round % 3]);
    await until(async () => !!(await credit.creditHold()) || (await get()).status !== "running", false, 1_500);
    await ticks(2);
    const b = await get();
    paused.add(b.step);
    if (b.status === "failed" || b.error) bad = b.error ?? b.status;
    out("");
    await until(async () => !(await credit.creditHold()), true, 5_000);
  }
  await until(async () => (await get()).status !== "running", true);
  const b = await get();
  const retried = [...b.portraits, ...b.bodies, ...b.probes].some((c) => c.retries || c.error);
  check("a photo build waits at every step and finishes", b.status === "done" && !bad && !retried, `${b.status} ${bad} paused at: ${[...paused].join(" ")}`);
  check("the photo clean-up pass is not skipped", b.photos_original?.length === 1 && b.enhance?.every((c) => !!c.path) === true);
}

// ---- 9. the dashboard endpoint
{
  const { sessionCookie } = await import("../src/server/http");
  const fn = (await import("../netlify/functions/credit")).default;
  const cookie = (await sessionCookie()).split(";")[0];
  const call = async (init: RequestInit = {}) => fn(new Request("http://x/", { ...init, headers: { cookie } }));
  await credit.openHold("claude", "402 test");
  const on = await (await call()).json();
  const off = await (await call({ method: "POST", body: JSON.stringify({ action: "check" }) })).json();
  check("the dashboard sees the hold, and Check now ends it", on.hold?.reason === "402 test" && off.hold === null && (await fn(new Request("http://x/"))).status === 401);
}

// ---- 10. the real client against a fake OpenRouter
{
  let status = 402, message = "This request requires more credits, or fewer max_tokens. You requested up to 16000 tokens, but can only afford 13480.";
  const seen: any[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    seen.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(status === 200
      ? { id: "m", type: "message", role: "assistant", model: "x", content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 9, output_tokens: 1 } }
      : { type: "error", error: { type: "error", message } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  Object.assign(process.env, { OPENROUTER_API_KEY: "sk-or-test", OPENROUTER_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
  const ask = () => callClaude({ tool: "qc_to_fixes", runId: null, page: null, model: "claude-opus-5-5", refs: [], images: [], text: "x" }).then(() => null, (e: Error) => e);
  const e1 = await ask(), n1 = seen.length, e2 = await ask();
  check("a real 402 opens the hold after one request, and the next call is not sent", e1 instanceof credit.CreditError && e2 instanceof credit.CreditError && n1 === 1 && seen.length === 1, e1?.message);
  check("the probe reserves at least as much as a real call", !(await probeClaude()).ok && seen[1].max_tokens >= seen[0].max_tokens, `${seen[1]?.max_tokens} vs ${seen[0]?.max_tokens}`);
  status = 403; message = "Key limit exceeded (total limit). Manage it using https://openrouter.ai/settings/keys";
  check("a spent key limit (403) is not credit", !(await probeClaude()).ok);
  status = 500; message = "server error";
  check("a provider outage does not count as credit being back", !(await probeClaude()).ok);
  status = 200;
  await credit.checkCredit({ force: true });
  check("a passing probe ends the hold", !(await credit.creditHold()));
  status = 403; message = "Request blocked: prompt injection patterns detected";
  const e3 = await ask();
  check("a content block (403) is an ordinary error, not a credit hold", !!e3 && !(e3 instanceof credit.CreditError) && !(await credit.creditHold()), e3?.message);
  status = 403; message = "Key limit exceeded (total limit).";
  check("a spent key limit opens the hold", (await ask()) instanceof credit.CreditError);
  server.close();
}

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
