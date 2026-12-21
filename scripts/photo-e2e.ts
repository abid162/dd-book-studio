/**
 * Characters from a photo, end to end in mock mode (no network):
 *   npm run mock:photo
 * Builds a Girl, a Boy and a Girl-with-hijab character from synthetic photos, checks that the outfit
 * is locked to the template, the buyer confirmation flow, the shop order API and photo retention.
 */
export {};
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "dd-photo-"));
Object.assign(process.env, {
  MOCK_MODE: "true", ADVANCE_INLINE: "true", MOCK_ROOT: root,
  MOCK_N8N_MIN_S: "0.1", MOCK_N8N_MAX_S: "0.3", MOCK_N8N_ERROR_RATE: process.env.MOCK_N8N_ERROR_RATE ?? "0.1",
  MOCK_CLAUDE_ACCEPT_RATE: process.env.MOCK_CLAUDE_ACCEPT_RATE ?? "0.7",
  MAX_PARALLEL_JOBS: "4", JOB_SPACING_SECONDS: "0",
  APP_PASSWORD: "test-password", SESSION_SECRET: "x".repeat(40), ANTHROPIC_API_KEY: "", OPENROUTER_API_KEY: "",
  ORDER_API_SECRET: "order-secret-123",
});

const { seedMockStorage } = await import("../src/server/mocks/seed");
const { storage } = await import("../src/server/storage");
const { db } = await import("../src/server/db");
const { dispatch } = await import("../src/server/dispatcher");
const { blank, decodeImage, encodeJpeg, encodePng, fillRect } = await import("../src/server/image");
const { getSettings, saveSettings } = await import("../src/server/settings");
const cb = await import("../src/server/character-build");
const { ellipseMask, headSwapLock } = await import("../src/server/headswap");

const results: Array<[string, boolean, string?]> = [];
const check = (name: string, ok: boolean, info?: string) => { results.push([name, ok, info]); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${info ? `  (${info})` : ""}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

console.log("MOCK_ROOT", root);
await seedMockStorage();

// ---- templates: white background, outfit block, skin-coloured head and hands
function figure(outfit: [number, number, number], skin: [number, number, number]) {
  const W = 1024, H = 1536;
  const img = blank(W, H, [255, 255, 255]);
  fillRect(img, Math.round(W * 0.43), Math.round(H * 0.1), Math.round(W * 0.14), Math.round(H * 0.13), skin); // head
  fillRect(img, Math.round(W * 0.35), Math.round(H * 0.25), Math.round(W * 0.3), Math.round(H * 0.45), outfit); // dress
  fillRect(img, Math.round(W * 0.4), Math.round(H * 0.36), Math.round(W * 0.05), Math.round(H * 0.06), [255, 255, 255]); // flower
  fillRect(img, Math.round(W * 0.3), Math.round(H * 0.45), Math.round(W * 0.05), Math.round(H * 0.05), skin); // hand
  fillRect(img, Math.round(W * 0.38), Math.round(H * 0.7), Math.round(W * 0.24), Math.round(H * 0.22), [40, 50, 110]); // legs
  return img;
}
async function addTemplate(slug: string, pronoun: "he" | "she", outfit: [number, number, number]) {
  const full = `pipeline-assets/characters/${slug}/ref_full.png`, out = `pipeline-assets/characters/${slug}/ref_outfit.png`;
  const { mockWrite } = await import("../src/server/storage");
  mockWrite(full, encodePng(figure(outfit, [240, 200, 170])));
  mockWrite(out, encodePng(figure(outfit, [255, 255, 255])));
  await db().insertCharacter({ slug, display_name: slug.toUpperCase(), pronoun, description: `template ${slug}`, ref_full_path: full, ref_outfit_path: out });
}
async function photo(tag: string) {
  const img = blank(900, 900, [200, 210, 220]);
  fillRect(img, 270, 135, 360, 405, [150, 100, 70]); // face, darker skin than the template
  fillRect(img, 315, 72, 270, 72, [30, 20, 15]); // hair
  const p = `pipeline-runs/builds/uploads/${tag}/photo_1.jpg`;
  await storage().upload(p, encodeJpeg(img, 92), "image/jpeg");
  return p;
}
/** Book runs started by finished builds share the n8n queue; pause them so the next build isn't slowed. */
async function pauseRuns() {
  for (const run of await db().listRuns()) if (run.status === "running") await db().updateRun(run.id, { status: "paused" });
}
async function until(id: string, ok: (b: NonNullable<Awaited<ReturnType<typeof cb.getBuild>>>) => boolean, maxMs = 90_000) {
  const t0 = Date.now();
  for (;;) {
    await dispatch({ allowSleep: false });
    const b = await cb.getBuild(id);
    if (b && ok(b)) return b;
    if (Date.now() - t0 > maxMs) return b!;
    await sleep(120);
  }
}

// studio review is on by default; the automatic path is tested first, review in section 4
check("studio review is on by default", (await getSettings()).build.studio_review === true);
{ const s0 = await getSettings(); await saveSettings({ ...s0, build: { ...s0.build, studio_review: false } }); }

// ---- 1. missing template fails clearly
let samId = "";
{
  const b = await cb.createBuild({ name: "Sam", kind: "boy", photos: [await photo("sam")], source: "dashboard" });
  samId = b.id;
  const r = await until(b.id, (x) => x.status !== "running");
  check("missing template fails with a setup message", r.status === "failed" && /Template character "boy"/.test(r.error ?? ""), r.error ?? r.status);
}

await addTemplate("zainab", "she", [40, 70, 150]);
await addTemplate("zainab-hijab", "she", [40, 70, 150]);

// ---- 1b. the boy template is made from the book's own boy, and waits for the studio's approval
{
  const t = await cb.createTemplateBuild("boy");
  let r = await until(t.id, (x) => x.status !== "running");
  const jobs = (await db().listJobsByStatus(["queued", "sent", "running", "done", "error"])).filter((j) => j.job_name.startsWith(`cb${t.id.slice(0, 6)}`));
  const { pageConfig } = await import("../src/server/config");
  const fromBook = cb.cropFigure(decodeImage(await storage().download(pageConfig(cb.TEMPLATE_SOURCE_PAGE).gen_input)), 1024, 1536);
  const full = r.ref_full ? decodeImage(await storage().download(r.ref_full)) : null;
  const same = !!full && Buffer.compare(Buffer.from(encodePng(full)), Buffer.from(encodePng(fromBook))) === 0;
  check("boy template is the book's own page 6 cut-out (no image model) and waits for approval", r.status === "awaiting_review" && !!r.ref_outfit && same && jobs.length === 0 && !r.character_id, `${r.status} jobs=${jobs.length} same=${same} ${r.error ?? ""}`);
  if (full && r.ref_outfit) {
    const out = decodeImage(await storage().download(r.ref_outfit));
    let changed = 0, whiteHead = true;
    for (let i = 0; i < out.data.length; i += 4) if (out.data[i] !== full.data[i]) { changed++; if (out.data[i] < full.data[i]) whiteHead = false; }
    check("outfit reference = the cut-out with only the head painted white", changed > 0 && changed < (out.data.length / 4) * 0.25 && whiteHead, `changed ${changed}`);
  }
  await cb.reviewAction(t.id, "confirm");
  r = await until(t.id, (x) => x.status !== "running");
  const boy = await db().getCharacterBySlug("boy");
  check("approved template is saved as character \"boy\" without starting a book", r.status === "done" && !!boy && !r.run_id && (await storage().exists(boy!.ref_full_path)), r.status);
  let dup = "";
  try { await cb.createTemplateBuild("boy"); } catch (e) { dup = (e as Error).message; }
  check("the boy template cannot be made twice", /already exists/.test(dup), dup);
  await cb.restartBuild(samId);
  const sam = await until(samId, (x) => x.status !== "running");
  check("the failed boy build finishes after a restart", sam.status === "done" && !!sam.character_id, `${sam.status} ${sam.error ?? ""}`);
  await pauseRuns();
}

// ---- 2. bad photo
{
  const p = await photo("bad-photo");
  const b = await cb.createBuild({ name: "Lee", kind: "girl", photos: [p], source: "dashboard" });
  const r = await until(b.id, (x) => x.status !== "running");
  check("unusable photo is rejected before any image job", r.status === "failed" && /^Photo not usable/.test(r.error ?? "") && r.portraits.length === 0, r.error ?? "");
}

// ---- 3. girl, fully automatic
let girlRun: string | null = null;
{
  const b = await cb.createBuild({ name: "Amina", kind: "girl", photos: [await photo("amina")], source: "dashboard" });
  const r = await until(b.id, (x) => x.status !== "running");
  check("girl build finishes and starts the book run", r.status === "done" && !!r.character_id && !!r.run_id, `${r.status} ${r.error ?? ""} flags=${r.flags.length}`);
  girlRun = r.run_id;
  // JPEG shifts colours by a few levels: compare within 4
  const near = (h: string | null, want: [number, number, number]) => !!h && [1, 3, 5].every((o, k) => Math.abs(parseInt(h.slice(o, o + 2), 16) - want[k]) <= 4);
  check("skin and hair colours are measured from the photo", near(r.measured.skin, [150, 100, 70]) && near(r.measured.hair, [30, 20, 15]), JSON.stringify(r.measured));
  check("description is head-only and names the measured colours", r.description.includes(r.measured.skin!) && !/dress|leggings|body/i.test(r.description.replace("Wears the outfit of the reference images.", "")));
  const c = await db().getCharacter(r.character_id!);
  const tplOut = await storage().download("pipeline-assets/characters/zainab/ref_outfit.png");
  const newOut = await storage().download(c!.ref_outfit_path);
  check("outfit reference is the template's own file", Buffer.compare(Buffer.from(tplOut), Buffer.from(newOut)) === 0);
  // outside the head zone (and hands), the full body equals the template
  const tpl = decodeImage(await storage().download("pipeline-assets/characters/zainab/ref_full.png"));
  const full = decodeImage(await storage().download(c!.ref_full_path));
  const zone = ellipseMask(tpl.width, tpl.height, r.template!.zone);
  let diff = 0, n = 0;
  for (let y = Math.round(tpl.height * 0.3); y < tpl.height; y += 3)
    for (let x = 0; x < tpl.width; x += 3) {
      const i = y * tpl.width + x;
      if (zone[i]) continue;
      if (x > tpl.width * 0.28 && x < tpl.width * 0.37 && y > tpl.height * 0.43 && y < tpl.height * 0.52) continue; // hand
      const p = i * 4;
      diff += Math.abs(tpl.data[p] - full.data[p]) + Math.abs(tpl.data[p + 1] - full.data[p + 1]) + Math.abs(tpl.data[p + 2] - full.data[p + 2]);
      n++;
    }
  check("outfit pixels are locked to the template", diff / n < 1, `mean diff ${(diff / n).toFixed(3)}`);
  const zi = Math.round(tpl.height * 0.16) * tpl.width + Math.round(tpl.width * 0.5);
  check("head area comes from the render", Math.abs(full.data[zi * 4] - tpl.data[zi * 4]) > 40);
  check("probe pages were rendered before the run", r.probes.length === 2 && r.probes.every((p) => !!p.path || !!p.error));
  const run = await db().getRun(r.run_id!);
  check("the run uses the new character", run?.character_id === r.character_id && run?.status === "running");
  await pauseRuns();
  const genJobs = (await db().listJobsByStatus(["queued", "sent", "running", "done", "error"])).filter((j) => j.job_name.startsWith(`cb${r.id.slice(0, 6)}_`));
  const photoUsed = genJobs.filter((j) => ((j.payload as { input_paths: string[] }).input_paths ?? []).some((p) => p.startsWith("pipeline-runs/builds/uploads/")));
  check("the real photo only goes to portrait jobs", photoUsed.length > 0 && photoUsed.every((j) => /_portrait_r\d+_v\d+$/.test(j.job_name)), `${photoUsed.length} jobs`);
}

// ---- 4. hijab with studio review (+ one retry)
{
  const s = await getSettings();
  await saveSettings({ ...s, build: { ...s.build, studio_review: true, auto_start_run: false } });
  const b = await cb.createBuild({ name: "Maryam", kind: "girl_hijab", photos: [await photo("maryam")], source: "dashboard" });
  let r = await until(b.id, (x) => x.status !== "running");
  check("hijab build waits for the studio's approval", r.status === "awaiting_review" && !!r.ref_full && !r.character_id, `${r.status} ${r.step} ${r.log.slice(-4).map((l) => l.message.slice(0, 160)).join(" | ")}`);
  check("hijab build measures no hair and keeps it out of the prompts", r.measured.hair === null && !/Hair exactly/.test(r.log.map((l) => l.message).join("\n")));
  await cb.reviewAction(b.id, "retry", "her eyes are a bit bigger");
  r = await until(b.id, (x) => x.status !== "running");
  check("a studio retry rebuilds with the studio's note", r.status === "awaiting_review" && r.review_retries === 1 && r.log.some((l) => /The art director says: her eyes are a bit bigger/.test(l.message)));
  await cb.reviewAction(b.id, "confirm");
  r = await until(b.id, (x) => x.status !== "running");
  check("approved hijab build saves the character, no auto run", r.status === "done" && !!r.character_id && !r.run_id, r.status);
  await saveSettings({ ...s, build: { ...s.build, studio_review: false, auto_start_run: true } });
}

// ---- 5. shop order API
{
  const fn = (await import("../netlify/functions/orders")).default;
  const photoB64 = Buffer.from(await storage().download(await photo("order"))).toString("base64");
  const body = { order_ref: "SHOP-1001", child_name: "Yusuf", kind: "boy", photos: [`data:image/jpeg;base64,${photoB64}`], consent: true };
  const no = await fn(new Request("http://x/", { method: "POST", body: JSON.stringify(body) }));
  const wrong = await fn(new Request("http://x/", { method: "POST", headers: { "x-dd-order-secret": "nope" }, body: JSON.stringify(body) }));
  const ok = await fn(new Request("http://x/", { method: "POST", headers: { "x-dd-order-secret": "order-secret-123" }, body: JSON.stringify(body) }));
  const noConsent = await fn(new Request("http://x/", { method: "POST", headers: { "x-dd-order-secret": "order-secret-123" }, body: JSON.stringify({ ...body, order_ref: "SHOP-1002", consent: false }) }));
  check("order API needs the secret and consent", no.status === 401 && wrong.status === 401 && ok.status === 201 && noConsent.status === 400, `${no.status} ${wrong.status} ${ok.status} ${noConsent.status}`);
  const dup = await fn(new Request("http://x/", { method: "POST", headers: { "x-dd-order-secret": "order-secret-123" }, body: JSON.stringify(body) }));
  const dj = await dup.json() as { duplicate?: boolean; order_ref?: string };
  check("a webhook retry of the same order returns the first build (200, duplicate)", dup.status === 200 && dj.duplicate === true && dj.order_ref === "SHOP-1001", `${dup.status} ${JSON.stringify(dj)}`);
  // two deliveries at the same moment still start one build
  const H2 = { "x-dd-order-secret": "order-secret-123" };
  const race = await Promise.all([0, 1].map(() => fn(new Request("http://x/", { method: "POST", headers: H2, body: JSON.stringify({ ...body, order_ref: "SHOP-RACE" }) }))));
  const raceBuilds = (await cb.listBuilds()).filter((e) => e.order_ref === "SHOP-RACE");
  check("simultaneous retries start one build", race.map((r) => r.status).sort().join() === "200,201" && raceBuilds.length === 1, `${race.map((r) => r.status)} builds=${raceBuilds.length}`);
  // photo given as a link instead of base64
  const { createServer } = await import("node:http");
  const jpg = Buffer.from(photoB64, "base64");
  const srv = createServer((req, res) => {
    if (req.url === "/kid.jpg") { res.writeHead(200, { "content-type": "image/jpeg" }); res.end(jpg); }
    else if (req.url === "/moved") { res.writeHead(302, { location: "/kid.jpg" }); res.end(); }
    else { res.writeHead(404); res.end(); }
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const viaUrl = await fn(new Request("http://x/", { method: "POST", headers: H2, body: JSON.stringify({ order_ref: "SHOP-URL", child_name: "Yusuf", kind: "boy", photo_urls: [`${base}/moved`], consent: true }) }));
  const missing = await fn(new Request("http://x/", { method: "POST", headers: H2, body: JSON.stringify({ order_ref: "SHOP-URL404", child_name: "Yusuf", kind: "boy", photo_urls: [`${base}/nope.jpg`], consent: true }) }));
  const none = await fn(new Request("http://x/", { method: "POST", headers: H2, body: JSON.stringify({ order_ref: "SHOP-NONE", child_name: "Yusuf", kind: "boy", consent: true }) }));
  srv.close();
  const { isPrivateAddress } = await import("../src/server/build-api");
  const pub = ["104.18.38.10", "172.64.149.246", "8.8.8.8", "2606:4700::6812:260a", "::ffff:104.18.38.10"];
  const priv = ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.5", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "nonsense"];
  const misjudged = [...pub.filter((a) => isPrivateAddress(a)), ...priv.filter((a) => !isPrivateAddress(a))];
  check("photo links: public addresses (Supabase, IPv4 and IPv6) pass, private ones are refused", misjudged.length === 0, misjudged.join(" "));
  const mj = await missing.json() as { error?: string };
  check("photo_urls are downloaded (redirects followed); a dead link or no photo is a 400", viaUrl.status === 201 && missing.status === 400 && /Photo link 1/.test(mj.error ?? "") && none.status === 400, `${viaUrl.status} ${missing.status} ${none.status} ${mj.error}`);
  const b = (await cb.findBuildByOrder("SHOP-1001"))!;
  await until(b.id, (x) => x.status !== "running");
  const st = await fn(new Request("http://x/?ref=SHOP-1001", { headers: { "x-dd-order-secret": "order-secret-123" } }));
  const sj = await st.json() as { status: string; run_id: string | null; preview?: unknown };
  check("order status shows the run and no character previews", st.status === 200 && sj.status === "done" && !!sj.run_id && sj.preview === undefined, JSON.stringify(sj));
  type OS = { stage: string; avatar_url: string | null; character_url: string | null; cover_url: string | null; book_status: string | null };
  const os = sj as unknown as OS;
  check("a finished character gives the shop avatar and character links first", !!os.avatar_url && !!os.character_url && ["cover", "book"].includes(os.stage), `${os.stage} ${os.avatar_url?.slice(0, 60)}`);
  const getStatus = async () => (await (await fn(new Request("http://x/?ref=SHOP-1001", { headers: { "x-dd-order-secret": "order-secret-123" } }))).json()) as OS;
  let cov = await getStatus();
  for (let t0 = Date.now(); !cov.cover_url && Date.now() - t0 < 120_000; cov = await getStatus()) { await dispatch({ allowSleep: false }); await sleep(150); }
  const coverFile = cov.cover_url ? new URL(cov.cover_url, "http://x").searchParams.get("path") : null;
  check("the cover link appears once the cover page is accepted", !!cov.cover_url && cov.stage !== "avatar" && !!coverFile && await storage().exists(coverFile), `${cov.stage} ${cov.book_status} ${coverFile}`);
  const dash = (await import("../netlify/functions/builds")).default;
  const unauth = await dash(new Request("http://x/.netlify/functions/builds"));
  check("dashboard builds API needs the login cookie", unauth.status === 401);
}

// ---- 5b. every phone format is accepted and stored as an upright PNG; the original is never stored
{
  const { readFileSync } = await import("node:fs");
  const fn = (await import("../netlify/functions/orders")).default;
  const H = { "x-dd-order-secret": "order-secret-123" };
  const fx = (f: string) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url)).toString("base64");
  let ok = true, info: string[] = [];
  for (const [f, kind] of [["photo.heic", "girl_hijab"], ["photo.webp", "girl"], ["photo.avif", "boy"], ["photo-exif-rotated.jpg", "girl"]] as const) {
    const ref = `FMT-${f}`.replace(/[^\w.\-#]/g, "-");
    const r = await fn(new Request("http://x/", { method: "POST", headers: H, body: JSON.stringify({ order_ref: ref, child_name: "Zara", kind, photos: [fx(f)], consent: true }) }));
    const b = await cb.findBuildByOrder(ref);
    const stored = b?.photos[0] ?? "";
    const img = stored ? decodeImage(await storage().download(stored)) : null;
    const upright = f.includes("rotated") ? img?.width === 700 && img?.height === 900 : img?.width === 900 && img?.height === 700;
    const good = r.status === 201 && stored.endsWith(".png") && !!upright;
    info.push(`${f}:${r.status}${good ? "" : ` ${stored} ${img?.width}x${img?.height}`}`);
    ok &&= good;
  }
  check("HEIC, WebP, AVIF and EXIF-rotated JPEG orders become upright PNGs", ok, info.join(" "));
  const gif = Buffer.from("GIF89a" + "x".repeat(200)).toString("base64");
  const bad = await fn(new Request("http://x/", { method: "POST", headers: H, body: JSON.stringify({ order_ref: "FMT-gif", child_name: "Zara", kind: "girl", photos: [gif], consent: true }) }));
  const msg = ((await bad.json()) as { error: string }).error;
  check("an unsupported file is refused with the list of formats", bad.status === 400 && /HEIC\/HEIF, WebP or AVIF/.test(msg), msg);
  {
    const small = blank(300, 360, [200, 210, 220]); fillRect(small, 90, 50, 120, 160, [150, 100, 70]);
    const tiny = blank(120, 120, [200, 210, 220]);
    const b64 = (img: ReturnType<typeof blank>) => Buffer.from(encodeJpeg(img, 90)).toString("base64");
    const t = await fn(new Request("http://x/", { method: "POST", headers: H, body: JSON.stringify({ order_ref: "SMALL-tiny", child_name: "Ali", kind: "boy", photos: [b64(tiny)], consent: true }) }));
    const tmsg = ((await t.json()) as { error: string }).error;
    check("a photo under 150 px is still refused", t.status === 400 && /at least 150 px/.test(tmsg), tmsg);
    const r = await fn(new Request("http://x/", { method: "POST", headers: H, body: JSON.stringify({ order_ref: "SMALL-300", child_name: "Ali", kind: "boy", photos: [b64(small)], consent: true }) }));
    const id = (await cb.findBuildByOrder("SMALL-300"))?.id ?? "";
    const sb = await until(id, (x) => !["enhance", "review_enhance"].includes(x.step));
    const jobs = (await db().listJobsByStatus(["queued", "sent", "running", "done", "error"])).filter((j) => j.job_name.startsWith(`cb${id.slice(0, 6)}_enhance`));
    const used = !!sb.photos_original && sb.photos[0] !== sb.photos_original[0] && sb.photos[0] === (jobs[0]?.result?.outputs?.[0]?.path ?? "");
    check("a 300 px photo is accepted and enhanced once before the photo check", r.status === 201 && jobs.length === 1 && used && sb.log.some((l) => /Photo 1 enhanced/.test(l.message)), `${r.status} jobs=${jobs.length} used=${used} step=${sb.step}`);
    await pauseRuns();
  }
  const loginFn = (await import("../netlify/functions/auth-login")).default;
  const login = await loginFn(new Request("http://x/", { method: "POST", body: JSON.stringify({ password: "test-password" }) }));
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  const dash = (await import("../netlify/functions/builds")).default;
  const r = await dash(new Request("http://x/", { method: "POST", headers: { cookie }, body: JSON.stringify({ action: "create", name: "Noor", kind: "girl_hijab", photos: [`data:image/heic;base64,${fx("photo.heic")}`] }) }));
  const j = (await r.json()) as { build?: { photos: string[] } };
  check("the dashboard accepts a HEIC photo", r.status === 201 && !!j.build?.photos[0]?.endsWith(".png"), String(r.status));
}

// ---- 5b. a build stuck on "Saving character" (approved, but the save never ran) can be restarted
{
  const done = (await cb.listBuilds()).filter((e) => e.status === "done" && !e.order_ref);
  const src = (await cb.getBuild(done[0].id))!;
  const id = "00000000-0000-4000-8000-00000000abcd";
  const b = { ...structuredClone(src), id, name: "Stuck", status: "running" as const, step: "store" as const, store_job: null, character_id: null, slug: null, run_id: null, finished_at: null, updated_at: new Date(Date.now() - 10 * 60_000).toISOString(), log: [] };
  await db().upsertBuild({ id, name: b.name, kind: b.kind, status: b.status, step: b.step, order_ref: null, created_at: b.created_at, updated_at: b.updated_at, finished_at: null, photos_deleted: false, data: b });
  check("a build approved more than 3 minutes ago but not saved counts as stuck", cb.isStuckSaving((await cb.getBuild(id))!));
  await cb.restartBuild(id);
  const r = await until(id, (x) => x.status !== "running");
  check("restarting a stuck save queues dd-store and finishes the character", r.status === "done" && !!r.store_job && !!r.character_id, `${r.status} ${r.step} ${r.error ?? ""}`);
  await pauseRuns();
}

// ---- 5c. builds saved by an older release (storage files + index.json) are imported into the table once
{
  const { JsonDb } = await import("../src/server/db");
  const fresh = new JsonDb(join(root, "legacy-db"));
  const legacy = { ...structuredClone((await cb.getBuild((await cb.listBuilds())[0].id))!), id: "00000000-0000-4000-8000-0000000legc".replace("legc", "1e9c"), name: "Legacy", status: "running", step: "store" };
  await storage().upload(`pipeline-runs/builds/${legacy.id}/build.json`, new TextEncoder().encode(JSON.stringify(legacy)), "application/json");
  await storage().upload("pipeline-runs/builds/index.json", new TextEncoder().encode(JSON.stringify([{ id: legacy.id, name: legacy.name, kind: legacy.kind, status: "awaiting_review", step: "confirm", order_ref: null, created_at: legacy.created_at, finished_at: null, photos_deleted: false }])), "application/json");
  const n = await cb._importLegacyInto(fresh);
  const row = await fresh.getBuild(legacy.id);
  check("old builds are imported from their own build.json (not the stale index)", n === 1 && row?.status === "running" && row?.step === "store", `${n} ${row?.status} ${row?.step}`);
}

// ---- 6. photo retention
{
  const done = (await cb.listBuilds()).filter((e) => e.status === "done");
  const b = (await cb.getBuild(done[0].id))!;
  b.finished_at = new Date(Date.now() - 40 * 86_400_000).toISOString();
  await db().upsertBuild({ id: b.id, name: b.name, kind: b.kind, status: b.status, step: b.step, order_ref: b.order_ref, created_at: b.created_at, updated_at: b.updated_at, finished_at: b.finished_at, photos_deleted: b.photos_deleted, data: b });
  const n = await cb.purgeOldPhotos();
  const after = (await cb.getBuild(b.id))!;
  check("buyer photos are deleted after the retention period", n >= 1 && after.photos_deleted && !(await storage().exists(b.photos[0])));
}

// ---- 7. head swap lock refuses a render that moved the body
{
  const tpl = figure([40, 70, 150], [240, 200, 170]);
  const moved = blank(tpl.width, tpl.height, [255, 255, 255]);
  fillRect(moved, 100, 900, 300, 300, [200, 30, 30]);
  const res = headSwapLock({ template: tpl, render: moved, zone: { cx: 0.5, cy: 0.17, rx: 0.2, ry: 0.15 } });
  check("a render that changed the body is not used", !res.stats.aligned && Buffer.compare(Buffer.from(res.image.data), Buffer.from(tpl.data)) === 0, JSON.stringify(res.stats));
}

void girlRun;
const failed = results.filter((r) => !r[1]);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
