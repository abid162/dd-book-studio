/**
 * Full mock book end to end, headless (no netlify dev needed):
 *   npm run mock:e2e
 * Uses a temp MOCK_ROOT, fast mock timings, inline advance(). Exercises the §13 acceptance list.
 */
export {};
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "dd-e2e-"));
Object.assign(process.env, {
  MOCK_MODE: "true", ADVANCE_INLINE: "true", MOCK_ROOT: root,
  MOCK_N8N_MIN_S: "0.2", MOCK_N8N_MAX_S: "0.8", MOCK_N8N_ERROR_RATE: process.env.MOCK_N8N_ERROR_RATE ?? "0.15",
  MOCK_CLAUDE_ACCEPT_RATE: process.env.MOCK_CLAUDE_ACCEPT_RATE ?? "0.75",
  MAX_PARALLEL_JOBS: "3", JOB_SPACING_SECONDS: "0.3",
  APP_PASSWORD: "test-password", SESSION_SECRET: "x".repeat(40), ANTHROPIC_API_KEY: "", OPENROUTER_API_KEY: "",
});

const { seedMockStorage } = await import("../src/server/mocks/seed");
const { storage } = await import("../src/server/storage");
const { db } = await import("../src/server/db");
const svc = await import("../src/server/services");
const { dispatch } = await import("../src/server/dispatcher");
const { encodePng, placeholder } = await import("../src/server/image");
const { sessionCookie } = await import("../src/server/http");
const { assembleServerSide } = await import("../src/server/pdf");
const { PDFDocument, PDFName, PDFStream, PDFArray, PDFRef } = await import("pdf-lib");
const { findPageImage } = await import("../src/lib/pdfAssemble");

const claudeCalls: Array<{ tool: string; labels: string[]; text: string }> = [];
(globalThis as any).__mockClaudeCalls = claudeCalls;
const results: Array<[string, boolean, string?]> = [];
const check = (name: string, ok: boolean, info?: string) => { results.push([name, ok, info]); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${info ? `  (${info})` : ""}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SPACING_MS = 300, MAX_PAR = 3;

console.log("MOCK_ROOT", root);
await seedMockStorage();

// ---- 1. auth
const runsFn = (await import("../netlify/functions/runs")).default;
const loginFn = (await import("../netlify/functions/auth-login")).default;
const r401 = await runsFn(new Request("http://x/.netlify/functions/runs"));
const bad = await loginFn(new Request("http://x/", { method: "POST", body: JSON.stringify({ password: "nope" }) }));
const good = await loginFn(new Request("http://x/", { method: "POST", body: JSON.stringify({ password: "test-password" }) }));
const cookie = (good.headers.get("set-cookie") ?? "").split(";")[0];
const r200 = await runsFn(new Request("http://x/.netlify/functions/runs", { headers: { cookie } }));
let allFns = true;
for (const f of ["characters", "runs", "page-action", "signed-url", "settings", "mock-tick"]) {
  const fn = (await import(`../netlify/functions/${f}`)).default;
  const r = await fn(new Request(`http://x/.netlify/functions/${f}?path=books/x.pdf`, { method: "GET" }));
  if (r.status !== 401) allFns = false;
}
check("login + functions reject requests without the cookie", r401.status === 401 && bad.status === 401 && good.status === 200 && r200.status === 200 && allFns && !!(await sessionCookie()));

// ---- 2. characters
const up = await svc.characterUploadUrls("zainab-a-hijab");
await storage().upload(up.full.path, encodePng(placeholder(512, 768, [190, 90, 120], ["ZAINAB", "FULL"])), "image/png");
await storage().upload(up.outfit.path, encodePng(placeholder(512, 768, [190, 90, 120], ["ZAINAB", "OUTFIT"])), "image/png");
const charInput = { display_name: "Zainab", slug: "zainab-a-hijab", pronoun: "she", description: "a 7-year-old girl with warm brown skin, a soft pink hijab, a yellow long-sleeved top, green trousers and white trainers", upload_full_path: up.full.path, upload_outfit_path: up.outfit.path };
const character = await svc.createCharacter(charInput);
let dup = false, forb = false;
try { await svc.createCharacter(charInput); } catch { dup = true; }
try { await svc.createCharacter({ ...charInput, slug: "girl" }); } catch { forb = true; }
for (let i = 0; i < 30 && !(await storage().exists(character.ref_full_path)); i++) { await dispatch(); await sleep(200); }
const listed = (await svc.listCharacters()).some((c) => c.slug === "zainab-a-hijab" && c.refs_status === "done");
check("character created with 2 images, stored via dd-store; duplicate + forbidden slugs rejected", listed && dup && forb);

// ---- 3. run pages [2,4,8,1]
const run = await svc.createRun({ name: "Zainab - hijab edition", character_id: character.id, pages: [2, 4, 8, 1] });
await svc.runAction(run.id, "start");

let maxActive = 0, retriedWithNotes = false, humanActions = 0;
const deadline = Date.now() + 6 * 60_000;
while (Date.now() < deadline) {
  await dispatch({ allowSleep: false });
  maxActive = Math.max(maxActive, (await db().listJobsByStatus(["sent", "running"])).length);
  const prs = await db().listPageRuns(run.id);
  // exercise "Retry with notes" once, on the first page that reaches the composite review
  const target = prs.find((p) => p.step === "review_comp");
  if (!retriedWithNotes && target) {
    const job = (await db().listJobsForPage(run.id, target.page)).at(-1)!;
    if (job.status === "queued") {
      await svc.pageAction({ run_id: run.id, page: target.page, action: "retry", notes: "keep the hijab edge soft against the sky" });
      retriedWithNotes = true;
    }
  }
  // humans unblock pages that hit a limit
  for (const p of prs.filter((x) => x.step === "needs_human")) {
    humanActions++;
    await svc.pageAction({ run_id: run.id, page: p.page, action: p.current_final_path ? "mark-done" : "approve" }).catch(async () => {
      await svc.pageAction({ run_id: run.id, page: p.page, action: "reset", notes: "start over" });
    });
  }
  if (prs.every((p) => p.step === "done")) break;
  await sleep(150);
}
const prs = await db().listPageRuns(run.id);
check("run [2,4,8,1] reaches done on its own", prs.every((p) => p.step === "done") && (await db().getRun(run.id))!.status === "done",
  prs.map((p) => `p${p.page}:${p.step}`).join(" ") + ` human-unblocks=${humanActions}`);

const jobs = await db().listJobsByRun(run.id);
const sentTimes = (await db().listJobsByStatus(["sent", "running", "done", "error"])).filter((j) => j.sent_at).map((j) => Date.parse(j.sent_at!)).sort((a, b) => a - b);
const minGap = Math.min(...sentTimes.slice(1).map((t, i) => t - sentTimes[i]));
check(`never more than MAX_PARALLEL_JOBS sent; >= JOB_SPACING between sends`, maxActive <= MAX_PAR && minGap >= SPACING_MS - 5, `maxActive=${maxActive} minGapMs=${minGap}`);

const errored = jobs.filter((j) => j.status === "error" && !String(j.result?.error).startsWith("cancelled"));
const retried = errored.filter((j) => jobs.some((k) => ((k.payload as any)._meta?.retry_of) === j.job_name));
const v2 = retried.some((j) => /_v1$/.test(j.job_name)) ? jobs.some((k) => /_v2$/.test(k.job_name) && (k.payload as any)._meta?.retry_of) : true;
check("errored jobs retry once with a new _v<n+1> name", errored.length === 0 || (retried.length > 0 && v2), `errored=${errored.length} retried=${retried.length}`);
const codeRetry = jobs.find((k) => k.kind === "code" && (k.payload as any)._meta?.retry_of);
if (codeRetry) check("dd-code retry drops the self-check paragraph", !String((codeRetry.payload as any).instructions).includes("check your own result"));

// stuck job timeout
const stuck = await db().insertJob({ run_id: null, page: null, kind: "generate", job_name: "stuck_test_v1", payload: {} });
await db().updateJob(stuck.id, { status: "sent", sent_at: new Date(Date.now() - 6 * 60_000).toISOString() });
await dispatch();
check("stuck jobs time out", (await db().getJobByName("stuck_test_v1"))!.status === "error");

const logs = await db().listLogs(run.id, undefined, 10000);
const rejects = logs.filter((l) => l.role === "claude" && /"verdict":"reject"/.test(l.message));
const regenAfterReject = jobs.some((j) => /_gen_v[2-9]$/.test(j.job_name) || /_cover_v[2-9]$/.test(j.job_name));
check("rejected review causes regenerate with revised prompt", rejects.length === 0 || regenAfterReject, `rejects=${rejects.length}`);
const notesInPrompt = logs.some((l) => l.role === "system" && /Queued .*_comp_v\d/.test(l.message) && l.message.includes("Also: keep the hijab edge soft"));
check("human 'Retry with notes' puts the notes into the next prompt (agent log)", retriedWithNotes && notesInPrompt);

const finals = jobs.filter((j) => /_final_v\d+$/.test(j.job_name));
const cfg = (await import("../src/server/config")).bookConfig();
const finalsOk = finals.length > 0 && finals.every((j) => {
  const p = j.payload as any;
  const order = [p.input_paths[0].includes("composite"), p.input_paths[1] === character.ref_full_path, p.input_paths[2] === character.ref_outfit_path, JSON.stringify(p.input_paths.slice(3)) === JSON.stringify(cfg.brand_refs)];
  const hasFixes = ((p._meta?.qc_fixes?.length ?? 0) + (p._meta?.extra_fixes?.length ?? 0)) === 0 || p.prompt.includes("Also fix these QC findings:");
  return p.input_paths.length === 9 && order.every(Boolean) && hasFixes && p.size === "2048x1024";
});
check("final prompts have the QC fixes clause + 9 inputs in order", finalsOk, `finals=${finals.length}`);

// ---- PDF
const src = await PDFDocument.load(await storage().download(cfg.source_pdf));
const asm = await assembleServerSide(run.id);
const out = await PDFDocument.load(await storage().download(asm.path));
const approved = prs.filter((p) => p.final_approved).map((p) => p.page);
let contentSame = true, imagesOk = true;
for (let i = 1; i <= 20; i++) {
  const a = src.getPage(i - 1).node.Contents(), b = out.getPage(i - 1).node.Contents();
  const bytesOf = (c: any) => { const s = c instanceof PDFArray ? out.context.lookup(c.get(0)) : c; return s instanceof PDFStream ? (s as any).getContents?.() ?? (s as any).contents : null; };
  const sa = bytesOf(a), sb = bytesOf(b);
  if (!sa || !sb || Buffer.compare(Buffer.from(sa), Buffer.from(sb)) !== 0) contentSame = false;
  const info = findPageImage(out, i)!;
  const so = out.context.lookup(info.ref) as any;
  const filter = so.dict.get(PDFName.of("Filter"));
  const orig = findPageImage(src, i)!;
  if (info.width !== orig.width || info.height !== orig.height || filter !== PDFName.of("DCTDecode") || so.dict.get(PDFName.of("DecodeParms"))) imagesOk = false;
}
check("assembled PDF: 20 pages, finals replaced, text layer untouched", out.getPageCount() === 20 && asm.replaced.sort().join() === approved.sort().join() && contentSame && imagesOk,
  `replaced=${asm.replaced.join(",")} approved=${approved.join(",")}`);

const sum = logs.reduce((s, l) => s + Number(l.cost_usd ?? 0), 0);
const listedRun = (await svc.listRuns()).find((r) => r.id === run.id)!;
check("cost tracker sums agent_log costs per run", sum > 0 && Math.abs(listedRun.cost_usd - sum) < 1e-9 && Math.abs(Number((await db().getRun(run.id))!.cost_usd) - sum) < 1e-9, `$${sum.toFixed(4)}`);

// ---- automation: Claude sees the original page, retries remember, nothing waits for a person
const pageCalls = claudeCalls.filter((c) => c.tool !== "review_image" || c.labels.some((l) => /New composite|Generated replacement/.test(l)));
const seesOriginal = pageCalls.filter((c) => !/Original cover/.test(c.labels.join())).every((c) => c.labels.some((l) => /original page|ORIGINAL/i.test(l)));
check("Claude sees the original page in every page step (prompt, gen review, composite notes/review, QC, final)", seesOriginal,
  [...new Set(pageCalls.map((c) => c.tool))].join(","));
const codeJobs = jobs.filter((j) => j.kind === "code");
check("dd-code instructions are plain ASCII", codeJobs.length > 0 && codeJobs.every((j) => /^[\x00-\x7F]*$/.test(String((j.payload as any).instructions))), `code jobs=${codeJobs.length}`);

// stress run: Claude rejects most things; the page must still finish with no human action
process.env.MOCK_CLAUDE_ACCEPT_RATE = "0.15";
const stress = await svc.createRun({ name: "stress", character_id: character.id, pages: [5] });
await svc.runAction(stress.id, "start");
let stressHuman = 0;
const deadline2 = Date.now() + 6 * 60_000;
while (Date.now() < deadline2) {
  await dispatch({ allowSleep: false });
  const s = await db().listPageRuns(stress.id);
  if (s.some((p) => p.step === "needs_human")) { stressHuman++; break; }
  if (s.every((p) => p.step === "done")) break;
  await sleep(100);
}
const sp = (await db().listPageRuns(stress.id))[0];
const sLogs = await db().listLogs(stress.id, undefined, 10000);
const restarts = sLogs.filter((l) => /Restarting page \(round/.test(l.message)).length;
check("mostly-rejecting run still finishes on its own via page restarts", sp.step === "done" && stressHuman === 0 && restarts > 0, `step=${sp.step} restarts=${restarts}`);
const sJobs = await db().listJobsByRun(stress.id);
const lastMem = (sJobs.at(-1)!.payload as any)._meta?.mem;
const memCarried = !!lastMem && lastMem.history.length > 0 && lastMem.cycle > 1;
const historyInPrompt = claudeCalls.some((c) => c.text.includes("EARLIER ATTEMPTS ON THIS PAGE FAILED") && c.text.includes("Page 5"));
check("retries carry the page's earlier failures and must-keep list", memCarried && historyInPrompt && (lastMem?.must_keep?.length ?? 0) > 0,
  `cycle=${lastMem?.cycle} history=${lastMem?.history.length} must_keep=${lastMem?.must_keep?.length}`);

// ---- background lock: the final render may zoom, shift and add clouds; only the child may change
{
  const { lockBackground } = await import("../src/server/lock");
  const { rebuildSoftMask, findPageArtLayers } = await import("../src/lib/pdfAssemble");
  const { decodeImage: dec } = await import("../src/server/image");
  const W = 600, H = 300;
  const scene = (x: number, y: number): [number, number, number] => [
    120 + 60 * Math.sin(x / 23) + 40 * Math.cos(y / 17), 140 + 50 * Math.sin((x + y) / 31), 200 + 40 * Math.cos(x / 41 - y / 29)];
  const mk = (f: (x: number, y: number) => [number, number, number]) => {
    const d = new Uint8Array(W * H * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const [r, g, b] = f(x, y); const p = (y * W + x) * 4; d[p] = r; d[p + 1] = g; d[p + 2] = b; d[p + 3] = 255; }
    return { width: W, height: H, data: d };
  };
  const inBox = (x: number, y: number, b: number[]) => x >= b[0] && x < b[2] && y >= b[1] && y < b[3];
  const OLD = [100, 120, 180, 280], NEW = [300, 110, 380, 280], CLOUD = [40, 20, 140, 60];
  const girl = (x: number, y: number): [number, number, number] => [230, 60 + ((x * 7 + y * 3) % 50), 90];
  const original = mk((x, y) => (inBox(x, y, OLD) ? [40, 80, 160] : scene(x, y)));
  const plate = mk(scene);
  const oldChild = mk(() => [0, 0, 0]);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) oldChild.data[(y * W + x) * 4 + 3] = inBox(x, y, OLD) ? 255 : 0;
  const comp = mk((x, y) => (inBox(x, y, NEW) ? girl(x, y) : scene(x, y)));
  // render: zoomed 1.04x about the centre, shifted, with a new white cloud in the sky
  const s = 1.04, tx = 6, ty = -4;
  const finalImg = mk((x, y) => {
    if (inBox(x, y, CLOUD)) return [250, 250, 250];
    const px = (x - W / 2 - tx) / s + W / 2, py = (y - H / 2 - ty) / s + H / 2;
    return inBox(px, py, NEW) ? girl(Math.round(px), Math.round(py)) : scene(px, py);
  });
  const res = lockBackground({ original, plate, oldChild, comp, final: finalImg });
  let bgDiff = 0, bgN = 0, childDiff = 0, childN = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = (y * W + x) * 4;
    const d = Math.abs(res.image.data[p] - plate.data[p]) + Math.abs(res.image.data[p + 1] - plate.data[p + 1]) + Math.abs(res.image.data[p + 2] - plate.data[p + 2]);
    if (inBox(x, y, CLOUD)) { bgDiff += d; bgN++; }
    if (inBox(x, y, [NEW[0] + 8, NEW[1] + 8, NEW[2] - 8, NEW[3] - 8])) { childDiff += Math.abs(res.image.data[p] - 230); childN++; }
  }
  check("background lock: render's zoom, shift and new cloud are undone, the new child is kept",
    res.stats.aligned && Math.abs(res.stats.scale - s) < 0.01 && bgDiff / bgN < 6 && childDiff / childN < 10,
    `scale=${res.stats.scale} dx=${res.stats.dx} dy=${res.stats.dy} cloud_diff=${(bgDiff / bgN).toFixed(1)} child_diff=${(childDiff / childN).toFixed(1)}`);

  const lockedPrs = prs.filter((p) => p.final_approved && p.page !== 1);
  let lockedOk = lockedPrs.length > 0;
  for (const p of lockedPrs) {
    if (!/_locked\.png$/.test(p.current_final_path ?? "")) { lockedOk = false; continue; }
    if (!(await storage().exists(p.current_final_path!.replace(/_locked\.png$/, "_locked_masks.png")))) lockedOk = false;
  }
  const lockLogs = logs.filter((l) => /^Background locked/.test(l.message)).length;
  check("every finished child page uses the locked final + mask, and the log says so", lockedOk && lockLogs >= lockedPrs.length, `pages=${lockedPrs.map((p) => p.page).join(",")} logs=${lockLogs}`);

  // soft-masked overlay (pages 5/7): old child shape leaves the mask, the new child joins it
  const doc = await PDFDocument.create();
  const pg = doc.addPage([W, H]);
  const baseImg = await doc.embedPng(encodePng(original));
  const overlay = mk(() => [0, 0, 0]);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) overlay.data[(y * W + x) * 4 + 3] = inBox(x, y, OLD) || inBox(x, y, [450, 100, 520, 280]) ? 255 : 0;
  const ovImg = await doc.embedPng(encodePng(overlay));
  pg.drawImage(baseImg, { x: 0, y: 0, width: W, height: H });
  pg.drawText("HERE I AM", { x: 300, y: 150, size: 40 });
  pg.drawImage(ovImg, { x: 0, y: 0, width: W, height: H });
  await doc.flush();
  const layers = findPageArtLayers(doc, 1);
  const ov = layers.find((l) => (doc.context.lookup(l.ref) as any).dict.get(PDFName.of("SMask")));
  const m = dec(encodePng(res.masks));
  const front = new Uint8Array(W * H), old = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) { front[i] = m.data[i * 4]; old[i] = m.data[i * 4 + 1]; }
  const why = ov ? rebuildSoftMask(doc, ov, () => ({ front, old })) : "no overlay";
  const { decodePDFRawStream } = await import("pdf-lib");
  const smRef = ov ? (doc.context.lookup(ov.ref) as any).dict.get(PDFName.of("SMask")) : null;
  const sm = smRef ? decodePDFRawStream(doc.context.lookup(smRef) as any).decode() : new Uint8Array();
  const at = (x: number, y: number) => sm[y * W + x];
  check("front mask over the lettering: old child removed, new child and other characters kept",
    why === null && at(140, 200) === 0 && at(340, 200) > 200 && at(480, 200) === 255 && at(20, 20) === 0,
    `why=${why} old=${at(140, 200)} new=${at(340, 200)} other=${at(480, 200)}`);

  // the real book stores these soft masks as Flate with a PNG predictor (page 5) and as JPEG (page 7)
  {
    const { deflateSync } = await import("node:zlib");
    const jpegLib = (await import("jpeg-js")).default;
    const { PDFRawStream: RS } = await import("pdf-lib");
    const grey = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) grey[y * W + x] = inBox(x, y, OLD) || inBox(x, y, [450, 100, 520, 280]) ? 255 : 0;
    // PNG predictor rows: alternate Sub and Paeth
    const rows = new Uint8Array((W + 1) * H);
    for (let y = 0; y < H; y++) {
      const t = y % 2 ? 4 : 1; rows[y * (W + 1)] = t;
      for (let x = 0; x < W; x++) {
        const a = x ? grey[y * W + x - 1] : 0, b = y ? grey[(y - 1) * W + x] : 0, c = x && y ? grey[(y - 1) * W + x - 1] : 0;
        let p = a;
        if (t === 4) { const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
        rows[y * (W + 1) + 1 + x] = (grey[y * W + x] - p) & 255;
      }
    }
    const rgba = new Uint8Array(W * H * 4);
    for (let i = 0; i < W * H; i++) { rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = grey[i]; rgba[i * 4 + 3] = 255; }
    const variants: Array<[string, (d: any) => any]> = [
      ["flate+png-predictor", (d) => { d.set(PDFName.of("Filter"), PDFName.of("FlateDecode")); d.set(PDFName.of("DecodeParms"), doc.context.obj({ Predictor: 15, Colors: 1, BitsPerComponent: 8, Columns: W })); return RS.of(d, new Uint8Array(deflateSync(rows))); }],
      ["jpeg", (d) => { d.set(PDFName.of("Filter"), PDFName.of("DCTDecode")); d.delete(PDFName.of("DecodeParms")); return RS.of(d, new Uint8Array(jpegLib.encode({ width: W, height: H, data: rgba }, 95).data)); }],
    ];
    const outcome: string[] = [];
    let allOk = true;
    for (const [name, make] of variants) {
      const smR = (doc.context.lookup(ov!.ref) as any).dict.get(PDFName.of("SMask"));
      const d = (doc.context.lookup(smR) as any).dict.clone(doc.context);
      d.delete(PDFName.of("Length")); d.delete(PDFName.of("Decode"));
      doc.context.assign(smR, make(d));
      const why2 = rebuildSoftMask(doc, ov!, () => ({ front, old }));
      const sm2 = decodePDFRawStream(doc.context.lookup(smR) as any).decode();
      const ok = why2 === null && sm2[200 * W + 140] < 10 && sm2[200 * W + 340] > 200 && sm2[200 * W + 480] > 240 && sm2[20 * W + 20] < 10;
      if (!ok) allOk = false;
      outcome.push(`${name}:${why2 ?? "ok"}`);
    }
    check("front mask is rebuilt from Flate+predictor and JPEG soft masks too (pages 5 and 7)", allOk, outcome.join(" "));
  }

  // pages 8, 10 and 12 have ONE image, whose soft mask is the outline of the art: it must stay untouched
  {
    const { assemblePdf } = await import("../src/lib/pdfAssemble");
    const jpegLib = (await import("jpeg-js")).default;
    const jpg = new Uint8Array(jpegLib.encode({ width: W, height: H, data: original.data }, 93).data);
    const maskOf = async (bytes: Uint8Array) => {
      const d = await PDFDocument.load(bytes);
      const l = findPageArtLayers(d, 1).find((i) => (d.context.lookup(i.ref) as any).dict.get(PDFName.of("SMask")))!;
      return decodePDFRawStream(d.context.lookup((d.context.lookup(l.ref) as any).dict.get(PDFName.of("SMask"))) as any).decode();
    };
    const outcome: string[] = [];
    let allOk = true;
    for (const withBase of [false, true]) {
      const d = await PDFDocument.create();
      const p = d.addPage([W, H]);
      if (withBase) p.drawImage(await d.embedPng(encodePng(original)), { x: 0, y: 0, width: W, height: H });
      p.drawImage(await d.embedPng(encodePng(overlay)), { x: 0, y: 0, width: W, height: H });
      const src = await d.save();
      const before = await maskOf(src);
      for (const layered of [false, true]) {
        const r = await assemblePdf(src, [{ page: 1, layered, makeJpeg: async () => jpg, makeMasks: async () => ({ front, old }) }]);
        const after = await maskOf(r.bytes);
        const same = after.length === before.length && after.every((v, i) => v === before[i]);
        const ok = r.replaced.length === 1 && same === !withBase && r.masks_rebuilt.length === (withBase ? 1 : 0);
        if (!ok) allOk = false;
        outcome.push(`${withBase ? "base+copy" : "single"}${layered ? "/layered" : ""}:${same ? "kept" : "rebuilt"}`);
      }
    }
    check("a single masked image keeps its own mask (pages 8, 10, 12); only a front copy over a base is rebuilt", allOk, outcome.join(" "));
  }
}

// ---- story text boxes come from the PDF; big display lettering is ignored
{
  const { textBoxesFromPdf, boxesInGenInput, textAreaClause } = await import("../src/server/textBoxes");
  const { StandardFonts } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  const pg = doc.addPage([1000, 500]);
  const art = await doc.embedPng(encodePng(placeholder(400, 200, [100, 150, 220], ["ART"])));
  pg.drawImage(art, { x: 0, y: 0, width: 1000, height: 500 });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  pg.drawText("The hole grew deeper.", { x: 550, y: 440, size: 20, font });
  pg.drawText("DIG", { x: 50, y: 50, size: 90, font });
  const boxes = await textBoxesFromPdf(await doc.save(), 1);
  const b = boxes?.[0];
  const clause = textAreaClause(boxesInGenInput(8, [{ x0: 0, y0: 0, x1: 5000, y1: 5000 }]));
  check("story text boxes are read from the PDF (body text only) and named in the generate prompt",
    boxes?.length === 1 && !!b && Math.abs(b.x0 - 0.55) < 0.01 && Math.abs(b.y0 - 0.086) < 0.01 && clause.includes("story text"),
    JSON.stringify(boxes));
}

// OpenAI refuses the coder request (generic 400) while the notes are in it: the page must re-composite without notes
process.env.MOCK_CLAUDE_ACCEPT_RATE = "1";
process.env.MOCK_N8N_ERROR_RATE = "0";
process.env.MOCK_N8N_REFUSE_NOTES = "true";
const refused = await svc.createRun({ name: "refused-notes", character_id: character.id, pages: [18] });
await svc.runAction(refused.id, "start");
const deadline3 = Date.now() + 3 * 60_000;
while (Date.now() < deadline3) {
  await dispatch({ allowSleep: false });
  const s = await db().listPageRuns(refused.id);
  if (s.every((p) => ["done", "needs_human"].includes(p.step))) break;
  await sleep(100);
}
process.env.MOCK_N8N_REFUSE_NOTES = "false";
const rp = (await db().listPageRuns(refused.id))[0];
const rLogs = await db().listLogs(refused.id, undefined, 10000);
const rJobs = await db().listJobsByRun(refused.id);
const stripped = rJobs.find((j) => (j.payload as any)._meta?.plain_template);
const noNotes = !!stripped && !String((stripped.payload as any).instructions).includes("(mock) Keep the bench");
check("OpenAI-refused coder job re-composites from the template without notes, then finishes",
  rp.step === "done" && noNotes && rLogs.some((l) => /refused by OpenAI/.test(l.message)), `step=${rp.step} stripped=${stripped?.job_name}`);
const notesCall = claudeCalls.find((c) => c.tool === "write_code_notes");
check("composite-notes request tells Claude to keep body and clothing out", !!notesCall && notesCall.text.includes("Never mention the torso"));

const failed = results.filter((r) => !r[1]);
console.log(`\n${results.length - failed.length}/${results.length} checks passed. Mock data in ${root}`);
process.exit(failed.length ? 1 : 0);
void PDFRef;
