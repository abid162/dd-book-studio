/**
 * Character from a photo (e-orders).
 *
 * A buyer uploads a photo of their child and picks Boy, Girl or Girl with hijab. This builds a normal
 * character (ref_full + ref_outfit) in the book's style, so the 16-page pipeline runs unchanged:
 *
 *   analyze  Claude checks the photo (one child, face clearly visible) and writes a face-only
 *            likeness sheet; code measures skin and hair colour from the photo pixels.
 *   template the locked outfit template for the chosen kind; its head zone is located once and cached.
 *   portrait image model: photo + template -> head-and-shoulders portrait in the book's style
 *            (N candidates); Claude scores likeness / style / quality, retries with fixes.
 *   body     image model: template full body + chosen portrait -> new head on the template; code
 *            pastes the template back outside the head zone (headswap.ts), so the outfit is exact.
 *   probe    two pages (generate step only) to check the likeness holds at other angles.
 *   confirm  while the flow is being proven: the studio approves the character or asks for another
 *            try with a note (settings.build.studio_review). The buyer has no say.
 *   store    the character is saved (dd-store job), then the book run starts automatically.
 *
 * The real photo is used only in analyze and portrait. Page renders only ever see the stylised
 * character. No step waits for the studio: after the last round the best result is used and flagged.
 * State lives in storage as JSON (pipeline-runs/builds/<id>/build.json), so no schema change is needed.
 */
import { randomUUID } from "node:crypto";
import { db, type BuildRow, type BuildSummary, type Db } from "./db";
import { env } from "./env";
import { storage } from "./storage";
import { callClaude, type ToolOutput } from "./claude";
import { getSettings, type BuildSettings, type Settings, type TemplateKind } from "./settings";
import { decodeImage, encodePng, resize, sizeOf, type RGBA } from "./image";
import { blur01 } from "./lock";
import { describeHeadSwap, ellipseMask, headSwapLock, hex, measureColor, parseHex, type HeadSwapStats, type HeadZone } from "./headswap";
import { bookConfig, pageConfig } from "./config";
import { fill, generatePrompt } from "./prompts";
import { PROMPTS } from "./generated/prompts";
import { blocksClaude, creditHold, CreditError, holdJobForCredit } from "./credit";
import type { Character, Job } from "./types";

export const BUILD_STEPS = ["tpl_full", "enhance", "review_enhance", "analyze", "template", "portrait", "review_portrait", "body", "review_body", "probe", "review_probe", "confirm", "store", "review_store", "done", "failed"] as const;
export type BuildStep = (typeof BUILD_STEPS)[number];
export type BuildStatus = "running" | "awaiting_review" | "done" | "failed";

export interface Scores { likeness: number; style: number; quality: number }
export interface Candidate {
  job: string;
  path?: string;
  locked_path?: string;
  mask_path?: string;
  page?: number;
  stats?: HeadSwapStats;
  scores?: Scores;
  problems?: string[];
  error?: string;
  retries?: number;
}

export interface Build {
  id: string;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
  status: BuildStatus;
  step: BuildStep;
  kind: TemplateKind;
  name: string;
  /** "template": builds a locked outfit template from the book itself (no photo). */
  source: "dashboard" | "order" | "template";
  order_ref: string | null;
  photos: string[];
  /** Photos as uploaded, when a small one was replaced by its enhanced version (kept for retention deletion). */
  photos_original?: string[];
  /** One-pass enhancement jobs for photos below ENHANCE_BELOW px (no retries). */
  enhance?: Candidate[];
  photos_deleted: boolean;
  template: { slug: string; full: string; outfit: string; zone: HeadZone; skin: string | null; hair?: string | null } | null;
  analysis: ToolOutput<"analyze_photo"> | null;
  measured: { skin: string | null; hair: string | null };
  description: string;
  /** Portrait round (1..rounds) and body tries within the current portrait. */
  round: number;
  body_tries: number;
  probe_rounds: number;
  /** Image model refused the photo: portraits are made from the likeness sheet only. */
  photo_free: boolean;
  history: string[];
  fix: string;
  review_note: string | null;
  review_retries: number;
  portraits: Candidate[];
  portrait: string | null;
  portrait_scores: Scores | null;
  bodies: Candidate[];
  ref_full: string | null;
  ref_outfit: string | null;
  body_scores: Scores | null;
  probes: Candidate[];
  flags: string[];
  slug: string | null;
  character_id: string | null;
  run_id: string | null;
  store_job: string | null;
  error: string | null;
  cost_usd: number;
  log: Array<{ at: string; message: string }>;
}

const ROOT = "pipeline-runs/builds";
const INDEX = `${ROOT}/index.json`;
const buildPath = (id: string) => `${ROOT}/${id}/build.json`;
const templateCache = (slug: string) => `pipeline-runs/templates/${slug}.json`;
const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v, null, 2));
const dec = <T>(b: Uint8Array) => JSON.parse(new TextDecoder().decode(b)) as T;
const now = () => new Date().toISOString();

export const KIND_LABEL: Record<TemplateKind, string> = { boy: "Boy", girl: "Girl", girl_hijab: "Girl with hijab" };

// ---------------------------------------------------------------- persistence
// Builds live in the studio_builds table (one row each, the state in `data`). They used to be JSON files in
// storage plus a shared index.json; reads there are cached for up to an hour and one hung index upload
// stalled every later save (18 Dec), so storage is only read once to import builds made before the table.
interface IndexEntry { id: string; name: string; kind: TemplateKind; status: BuildStatus; step: BuildStep; order_ref: string | null; created_at: string; finished_at: string | null; photos_deleted: boolean }

const toRow = (b: Build): BuildRow => ({
  id: b.id, name: b.name, kind: b.kind, status: b.status, step: b.step, order_ref: b.order_ref,
  created_at: b.created_at, updated_at: b.updated_at, finished_at: b.finished_at, photos_deleted: b.photos_deleted, data: b,
});

/** Copy builds saved as storage files (before the table existed) into `target`, from each build's own file. */
export async function _importLegacyInto(target: Db): Promise<number> {
  if ((await target.countBuilds()) > 0 || !(await storage().exists(INDEX))) return 0;
  let idx: IndexEntry[] = [];
  try { idx = dec<IndexEntry[]>(await storage().download(INDEX)); } catch { return 0; }
  let n = 0;
  for (const e of idx) {
    try {
      if (!(await storage().exists(buildPath(e.id)))) continue;
      await target.upsertBuild(toRow(dec<Build>(await storage().download(buildPath(e.id)))));
      n++;
    } catch (err) { console.error("import build", e.id, (err as Error).message); }
  }
  if (n) console.log(`imported ${n} photo builds from storage into ${"studio_builds"}`);
  return n;
}
let imported: Promise<unknown> | null = null;
/** One time per process: import builds made before the table existed. */
function importLegacyBuilds(): Promise<unknown> {
  imported ??= _importLegacyInto(db()).catch((err) => { imported = null; throw err; });
  return imported;
}

export async function getBuild(id: string): Promise<Build | null> {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  await importLegacyBuilds();
  const row = await db().getBuild(id);
  return row ? (row.data as Build) : null;
}
async function save(b: Build) {
  b.updated_at = now();
  await db().upsertBuild(toRow(b));
}
const summary = (r: BuildSummary): IndexEntry => ({
  id: r.id, name: r.name, kind: r.kind as TemplateKind, status: r.status as BuildStatus, step: r.step as BuildStep,
  order_ref: r.order_ref, created_at: r.created_at, finished_at: r.finished_at, photos_deleted: r.photos_deleted,
});
async function listEntries(f: { status?: string; order_ref?: string; limit?: number } = {}): Promise<IndexEntry[]> {
  await importLegacyBuilds();
  return (await db().listBuilds(f)).map(summary);
}
export async function listBuilds(limit = 50): Promise<IndexEntry[]> {
  return listEntries({ limit });
}
export async function findBuildByOrder(orderRef: string): Promise<Build | null> {
  const e = (await listEntries({ order_ref: orderRef, limit: 1 }))[0];
  return e ? getBuild(e.id) : null;
}

function note(b: Build, message: string) {
  b.log.push({ at: now(), message });
  if (b.log.length > 200) b.log = b.log.slice(-200);
}

// ---------------------------------------------------------------- create
export interface NewBuild { name: string; kind: TemplateKind; photos: string[]; source: Build["source"]; order_ref?: string | null }

export async function createBuild(d: NewBuild): Promise<Build> {
  const tpl = d.source === "template";
  const b: Build = {
    id: randomUUID(), created_at: now(), updated_at: now(), finished_at: null,
    status: "running", step: tpl ? "tpl_full" : "enhance", kind: d.kind, name: d.name.trim(), source: d.source, order_ref: d.order_ref ?? null,
    photos: d.photos, photos_deleted: false, template: null, analysis: null, measured: { skin: null, hair: null }, description: "",
    round: 1, body_tries: 0, probe_rounds: 0, photo_free: false, history: [], fix: "", review_note: null, review_retries: 0,
    portraits: [], portrait: null, portrait_scores: null, bodies: [], ref_full: null, ref_outfit: null, body_scores: null, probes: [],
    flags: [], slug: null, character_id: null, run_id: null, store_job: null, error: null, cost_usd: 0, log: [],
  };
  note(b, `Build started (${KIND_LABEL[b.kind]}, ${b.photos.length} photo${b.photos.length === 1 ? "" : "s"}, ${b.source}${b.order_ref ? ` ${b.order_ref}` : ""}).`);
  await save(b);
  return b;
}

/** Storage path for a buyer photo (always PNG: photos are converted at intake). */
export function photoUploadPath(k: number) {
  return `${ROOT}/uploads/${Date.now()}-${randomUUID().slice(0, 8)}/photo_${k}.png`;
}

// ---------------------------------------------------------------- advance
const busy = new Map<string, Promise<void>>();
const WAITING_NOTE = "Out of credit. The build waits here and carries on by itself after the top-up.";
const HELD_JOB = "stopped because the credit ran out. It is back in the queue; no try was used.";
/** Steps that only copy files, so they go on without credit. */
const NO_AI_STEPS: BuildStep[] = ["confirm", "store", "review_store"];

/** Advance one build as far as it can go without waiting. Serialised per build within this process. */
export async function advanceBuild(id: string): Promise<void> {
  const prev = busy.get(id);
  if (prev) return prev;
  const p = (async () => {
    const b = await getBuild(id);
    if (!b || b.status !== "running") return;
    const settings = await getSettings();
    try {
      for (let i = 0; i < 12; i++) {
        const before = b.step;
        const more = await step(b, settings);
        await save(b);
        if (!more || b.status !== "running" || (b.step === before && !more)) break;
      }
    } catch (err) {
      if (err instanceof CreditError) {
        // the step runs again after the top-up; an older error on the page would only mislead
        b.error = null;
        if (b.log.at(-1)?.message !== WAITING_NOTE) note(b, WAITING_NOTE);
        await save(b);
        return;
      }
      note(b, `Error in step ${b.step}: ${(err as Error).message}`);
      b.error = (err as Error).message;
      await save(b);
    }
  })().finally(() => busy.delete(id));
  busy.set(id, p);
  return p;
}

/** Called by the dispatcher every minute. */
export async function advanceBuilds(): Promise<string[]> {
  const blocked = blocksClaude(await creditHold());
  const active = (await listEntries({ status: "running" })).filter((e) => !blocked || NO_AI_STEPS.includes(e.step));
  // self-hosted: Claude calls run in the background so page dispatching never waits on them
  const wait = env().MOCK_MODE || env().ADVANCE_INLINE;
  for (const e of active) {
    const p = advanceBuild(e.id).catch((err) => console.error("build", e.id, err));
    if (wait) await p;
  }
  return active.map((e) => e.id.slice(0, 6));
}

/** Returns true if the build can take another step right away. */
async function step(b: Build, s: Settings): Promise<boolean> {
  const cfg = s.build;
  switch (b.step) {
    case "tpl_full": return enqueueTemplateFull(b, s);
    case "enhance": return enqueueEnhance(b);
    case "review_enhance": return reviewEnhance(b);
    case "analyze": return analyze(b, s);
    case "template": return loadTemplate(b, s);
    case "portrait": return enqueuePortraits(b, cfg);
    case "review_portrait": return reviewPortraits(b, s);
    case "body": return enqueueBodies(b, cfg);
    case "review_body": return reviewBodies(b, s);
    case "probe": return enqueueProbes(b, cfg);
    case "review_probe": return reviewProbes(b, s);
    case "confirm":
      if (cfg.studio_review || b.source === "template") { b.status = "awaiting_review"; note(b, "Waiting for the studio to approve the character."); return false; }
      b.step = "store";
      return true;
    case "store": return storeCharacter(b);
    case "review_store": return finishStore(b, s);
    default: return false;
  }
}

// ---------------------------------------------------------------- enhance (small photos)
/** Photos with a shorter side below this get one image-model pass to restore detail before anything else. */
export const ENHANCE_BELOW = 400;
const ENHANCE_PROMPT = "Restore and upscale this photo of a child to a sharp, clean, high-resolution photo. Keep it a real photograph and keep everything exactly the same: the child's face, identity, features, expression, skin tone, hair style, hair colour, clothes, pose, framing and background. Only remove blur, noise, pixelation and compression artifacts. Do not stylise, beautify, smooth the skin, or change any feature. No text.";

async function enqueueEnhance(b: Build): Promise<boolean> {
  b.enhance = [];
  for (let k = 0; k < b.photos.length; k++) {
    const img = decodeImage(await storage().download(b.photos[k]));
    if (Math.min(img.width, img.height) >= ENHANCE_BELOW) continue;
    const r = img.width / img.height;
    const size = r > 1.2 ? "1536x1024" : r < 0.83 ? "1024x1536" : "1024x1024";
    const c = await enqueueGen(b, `enhance_p${k + 1}`, { size, input_paths: [b.photos[k]], prompt: ENHANCE_PROMPT });
    b.enhance.push({ ...c, page: k + 1 });
    note(b, `Photo ${k + 1} is small (${img.width}x${img.height} px); one enhancement pass queued before the photo check.`);
  }
  b.step = b.enhance.length ? "review_enhance" : "analyze";
  return !b.enhance.length;
}

/** Single run: a failed enhancement is not retried; the build carries on with the original photo. */
async function reviewEnhance(b: Build): Promise<boolean> {
  for (const c of b.enhance ?? []) {
    if (c.path || c.error) continue;
    const j = await db().getJobByName(c.job);
    if (!j || !["done", "error"].includes(j.status)) return false;
    if (await holdJobForCredit(j)) { note(b, `${c.job} ${HELD_JOB}`); return false; }
    const out = j.status === "done" ? imageOut(j) : null;
    if (out) c.path = out; else c.error = j.result?.error ?? "no image in the result";
  }
  const photos = [...b.photos];
  for (const c of b.enhance ?? []) {
    const k = (c.page ?? 1) - 1;
    if (c.path) { photos[k] = c.path; note(b, `Photo ${k + 1} enhanced (${c.job}); the build uses the enhanced photo.`); }
    else note(b, `Enhancing photo ${k + 1} failed (${c.error}); carrying on with the original photo.`);
  }
  if (photos.some((p, k) => p !== b.photos[k])) { b.photos_original = b.photos; b.photos = photos; }
  b.step = "analyze";
  return true;
}

// ---------------------------------------------------------------- analyze
async function analyze(b: Build, s: Settings): Promise<boolean> {
  const kindText = b.kind === "girl_hijab"
    ? "The buyer chose: girl with hijab. Only the face will be used; the hair will be covered by the book's hijab."
    : `The buyer chose: ${b.kind}. The face, hair style, hair colour and skin tone will be used; the outfit comes from the book.`;
  const r = await callClaude({
    tool: "analyze_photo", runId: null, page: null, model: s.claude_model, refs: [],
    images: b.photos.map((p, i) => ({ label: `Photo ${i + 1} of the child (from the buyer):`, path: p })),
    text: `A buyer uploaded ${b.photos.length === 1 ? "this photo" : "these photos"} of their child to personalise a picture book. ${kindText}\nCheck the photo and describe the child's head for the illustrator.`,
  });
  b.cost_usd += r.costUsd;
  const a = r.output;
  b.analysis = a;
  if (!a.usable || a.children_in_photo !== 1) {
    const reasons = a.problems.length ? a.problems : [a.children_in_photo === 1 ? "The photo cannot be used." : `The photo shows ${a.children_in_photo} children; please upload a photo of just your child.`];
    return fail(b, `Photo not usable: ${reasons.join(" ")}`, "photo");
  }
  const photo = decodeImage(await storage().download(b.photos[0]));
  const skin = measureColor(photo, a.skin_box);
  const hair = a.hair_box && b.kind !== "girl_hijab" ? measureColor(photo, a.hair_box) : null;
  b.measured = { skin: skin ? hex(skin) : null, hair: hair ? hex(hair) : null };
  if (a.wears_hijab && b.kind !== "girl_hijab") note(b, `The photo shows a hijab but the buyer chose ${KIND_LABEL[b.kind]}; following the buyer's choice.`);
  b.description = describe(b);
  note(b, `Photo checked (about ${a.apparent_age} years). Measured skin ${b.measured.skin ?? "n/a"}, hair ${b.measured.hair ?? "n/a"}. Look: ${b.description}`);
  b.step = "template";
  return true;
}

/** The character description used in every later prompt. Head only: body descriptions trip OpenAI's filter. */
function describe(b: Build): string {
  const a = b.analysis!;
  const skin = b.measured.skin ? `skin tone ${b.measured.skin}` : "skin tone as in the reference";
  const details = a.details.length ? `; ${a.details.join(", ")}` : "";
  if (b.kind === "girl_hijab") return `a 7 year old girl with a navy hijab (as in the reference images, no hair visible); ${a.face}; ${a.eyes} eyes; ${skin}${details}. Wears the outfit of the reference images.`;
  const noun = b.kind === "boy" ? "boy" : "girl";
  return `a 7 year old ${noun}; hair: ${a.hair}${b.measured.hair ? ` (colour ${b.measured.hair})` : ""}; ${a.face}; ${a.eyes} eyes; ${skin}${details}. Wears the outfit of the reference images.`;
}

// ---------------------------------------------------------------- template
async function loadTemplate(b: Build, s: Settings): Promise<boolean> {
  const slug = s.build.templates[b.kind];
  const c = await db().getCharacterBySlug(slug);
  if (!c) return fail(b, `Template character "${slug}" (${KIND_LABEL[b.kind]}) is missing. Add it on the Characters page or pick another slug in Settings.`, "setup");
  if (!(await storage().exists(c.ref_full_path)) || !(await storage().exists(c.ref_outfit_path))) {
    return fail(b, `Template "${slug}" has no reference images in storage yet.`, "setup");
  }
  let cached: { zone: HeadZone; skin: string | null; hair?: string | null } | null = null;
  if (await storage().exists(templateCache(slug))) {
    try { cached = dec(await storage().download(templateCache(slug))); } catch { cached = null; }
  }
  if (!cached) {
    const r = await callClaude({
      tool: "locate_head", runId: null, page: null, model: s.claude_model, refs: [],
      images: [{ label: `Template character (${KIND_LABEL[b.kind]}), full body:`, path: c.ref_full_path }],
      text: b.kind === "girl_hijab"
        ? "This character wears a hijab. Return the ellipse over the face opening only (the hijab stays)."
        : "Return the ellipse over the whole head, all the hair and the neck down to the collar.",
    });
    b.cost_usd += r.costUsd;
    const img = decodeImage(await storage().download(c.ref_full_path));
    const skin = measureColor(img, r.output.skin_box);
    const tHair = r.output.hair_box ? measureColor(img, r.output.hair_box) : null;
    cached = { zone: r.output.zone, skin: skin ? hex(skin) : null, hair: tHair ? hex(tHair) : null };
    await storage().upload(templateCache(slug), enc(cached), "application/json");
    note(b, `Located the head zone on template "${slug}" (cached for later orders).`);
  }
  b.template = { slug, full: c.ref_full_path, outfit: c.ref_outfit_path, zone: cached.zone, skin: cached.skin, hair: cached.hair ?? null };
  b.step = "portrait";
  return true;
}

// ---------------------------------------------------------------- jobs
async function enqueueGen(b: Build, tag: string, body: { size: string; input_paths: string[]; prompt: string }, page?: number): Promise<Candidate> {
  const prefix = `cb${b.id.slice(0, 6)}_${tag}_v`;
  const v = (await db().countJobsWithPrefix(prefix)) + 1;
  const job_name = `${prefix}${v}`;
  const payload = { job_name, ...body, output_prefix: `${ROOT}/${b.id}/${tag}_v${v}`, _meta: { build_id: b.id } };
  await db().insertJob({ run_id: null, page: null, kind: "generate", job_name, payload });
  note(b, `Queued ${job_name} (${body.input_paths.length} inputs):\n${body.prompt}`);
  return { job: job_name, ...(page ? { page } : {}) };
}

/**
 * Settle a set of candidate jobs: record outputs, retry errored jobs (limits.job_retries).
 * Returns "waiting" while any job is still out.
 */
async function settle(b: Build, list: Candidate[], s: Settings, retag: (c: Candidate) => Promise<Candidate>): Promise<"waiting" | "settled"> {
  let waiting = false;
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (c.path || c.error) continue;
    const j = await db().getJobByName(c.job);
    if (!j || !["done", "error"].includes(j.status)) { waiting = true; continue; }
    if (j.status === "done") {
      const out = imageOut(j);
      if (out) { c.path = out; continue; }
    }
    if (await holdJobForCredit(j)) { note(b, `${c.job} ${HELD_JOB}`); waiting = true; continue; }
    const err = j.result?.error ?? "no image in the result";
    const retries = c.retries ?? 0;
    if (retries < s.limits.job_retries && !isRefusal(err)) {
      note(b, `Job ${c.job} failed (${err}); retrying (${retries + 1}/${s.limits.job_retries}).`);
      const n = await retag(c);
      list[i] = { ...n, retries: retries + 1 };
      waiting = true;
    } else {
      c.error = err;
      note(b, `Job ${c.job} failed: ${err}`);
    }
  }
  return waiting ? "waiting" : "settled";
}
const imageOut = (j: Job) => j.result?.outputs?.find((o) => /\.(png|jpe?g)$/i.test(o.path))?.path ?? null;
/** OpenAI moderation / safety refusals: retrying the same input does not help. */
export const isRefusal = (err: string) => /safety|moderation|content[_ ]policy|rejected by|not allowed|issue with your request/i.test(err);

// ---------------------------------------------------------------- portrait
function portraitBody(b: Build) {
  const a = b.analysis!;
  const hijab = b.kind === "girl_hijab";
  const likeness = [a.face, `${a.eyes} eyes`, ...a.details].join("; ");
  const prompt = fill(hijab ? PROMPTS.portrait_hijab : PROMPTS.portrait, {
    likeness,
    skin: b.measured.skin ?? "as in the photo",
    ...(hijab ? {} : { hair_rule: `Hair exactly as in the photo: ${a.hair}${b.measured.hair ? `, colour ${b.measured.hair}` : ""}.` }),
  });
  let p = prompt;
  if (b.photo_free) {
    // the image model refused the real photo: describe the child instead of showing it
    p = p.replace(/^Image 1 is a photo of a real child\. Image 2 is/, "Image 1 is").replace(/image 2/g, "image 1").replace(/from image 1/g, "described here").replace(/as in the photo/g, "as described");
  }
  if (b.fix) p = `${p} Also: ${b.fix}`;
  if (b.review_note) p = `${p} The art director says: ${b.review_note}`;
  return { size: "1024x1024", input_paths: b.photo_free ? [b.template!.full] : [b.photos[0], b.template!.full], prompt: p };
}

async function enqueuePortraits(b: Build, cfg: BuildSettings): Promise<boolean> {
  b.portraits = [];
  for (let k = 1; k <= cfg.candidates; k++) b.portraits.push(await enqueueGen(b, `portrait_r${b.round}`, portraitBody(b)));
  b.step = "review_portrait";
  return false;
}

async function reviewPortraits(b: Build, s: Settings): Promise<boolean> {
  if ((await settle(b, b.portraits, s, () => enqueueGen(b, `portrait_r${b.round}`, portraitBody(b)))) === "waiting") return false;
  const ok = b.portraits.filter((c) => c.path);
  if (!ok.length) {
    if (!b.photo_free && b.portraits.some((c) => c.error && isRefusal(c.error))) {
      b.photo_free = true;
      b.flags.push("The image model refused the photo; the portrait was made from the description only (lower likeness).");
      note(b, "The image model refused the photo. Making portraits from the likeness sheet only.");
      b.step = "portrait";
      return true;
    }
    return fail(b, "Every portrait job failed in n8n; this is a service problem, not the photo.", "service");
  }
  const j = await judge(b, s, ok.map((c) => c.path!), [
    ...b.photos.slice(0, 2).map((p, i) => ({ label: `Photo ${i + 1} of the real child:`, path: p })),
    { label: "Template character (the book's style and outfit):", path: b.template!.full },
  ], `These are head-and-shoulders portraits of the child from the photo, drawn as a character of the book.${b.kind === "girl_hijab" ? " The hijab must match the template exactly." : ""} Each candidate must be ONE portrait of ONE child. A candidate that shows the child more than once, other figures, extra poses or views (a sheet), or any text or captions scores 0 on likeness, style and quality, whatever the face looks like. Your fix is read by the image model for a single portrait: write it about the face and hair only, never about pages, poses or other views.`);
  ok.forEach((c, i) => { const r = j.candidates[i]; if (r) { c.scores = r.scores; c.problems = r.problems; } });
  const best = ok[j.bestIndex] ?? ok[0];
  const pass = passes(best.scores, s.build.min_score);
  if (pass || b.round >= s.build.rounds) {
    b.portrait = best.path!;
    b.portrait_scores = best.scores ?? null;
    if (!pass) b.flags.push(`Portrait below the bar after ${b.round} rounds (${fmtScores(best.scores)}); used the best one.`);
    note(b, `Portrait chosen (${fmtScores(best.scores)}).`);
    b.fix = "";
    b.body_tries = 0;
    b.step = "body";
    return true;
  }
  b.history.push(...(best.problems ?? []).slice(0, 4));
  b.fix = j.fix;
  b.round++;
  note(b, `Portraits below the bar (best ${fmtScores(best.scores)}). Round ${b.round}: ${j.fix}`);
  b.step = "portrait";
  return true;
}

// ---------------------------------------------------------------- body
async function templateSize(b: Build) {
  const { width, height } = sizeOf(await storage().download(b.template!.full));
  const r = width / height;
  return r < 0.85 ? "1024x1536" : r > 1.2 ? "1536x1024" : "1024x1024";
}
async function bodyBody(b: Build) {
  const hijab = b.kind === "girl_hijab";
  const a = b.analysis!;
  let prompt = fill(hijab ? PROMPTS.body_hijab : PROMPTS.body, {
    skin: b.measured.skin ?? "as in image 2",
    ...(hijab ? {} : { char_noun: b.kind === "boy" ? "boy" : "girl", hair: `${a.hair}${b.measured.hair ? `, colour ${b.measured.hair}` : ""}` }),
  });
  if (b.fix) prompt = `${prompt} Also: ${b.fix}`;
  return { size: await templateSize(b), input_paths: [b.template!.full, b.portrait!], prompt };
}

async function enqueueBodies(b: Build, cfg: BuildSettings): Promise<boolean> {
  b.bodies = [];
  const body = await bodyBody(b);
  for (let k = 1; k <= cfg.candidates; k++) b.bodies.push(await enqueueGen(b, `body_r${b.round}`, body));
  b.body_tries++;
  b.step = "review_body";
  return false;
}

async function reviewBodies(b: Build, s: Settings): Promise<boolean> {
  const body = await bodyBody(b);
  if ((await settle(b, b.bodies, s, () => enqueueGen(b, `body_r${b.round}`, body))) === "waiting") return false;
  const ok = b.bodies.filter((c) => c.path);
  if (!ok.length) return fail(b, "Every body job failed in n8n; this is a service problem.", "service");

  // lock the outfit: template pixels everywhere outside the head zone
  const t = b.template!;
  const template = decodeImage(await storage().download(t.full));
  const hair = b.kind === "girl_hijab" ? null : parseHex(b.measured.hair ?? "");
  for (const c of ok) {
    const res = headSwapLock({
      template, render: decodeImage(await storage().download(c.path!)), zone: t.zone, hair,
      templateHair: b.kind === "girl_hijab" ? null : parseHex(t.hair ?? ""),
      templateSkin: parseHex(t.skin ?? ""), newSkin: parseHex(b.measured.skin ?? ""),
    });
    c.stats = res.stats;
    c.locked_path = c.path!.replace(/\.(png|jpe?g)$/i, "_locked.png");
    c.mask_path = c.path!.replace(/\.(png|jpe?g)$/i, "_mask.png");
    await storage().upload(c.locked_path, encodePng(res.image), "image/png");
    await storage().upload(c.mask_path, encodePng(res.mask), "image/png");
    note(b, `${c.job}: ${describeHeadSwap(res.stats)}`);
  }
  const usable = ok.filter((c) => c.stats!.aligned && c.stats!.head_change > 2);
  for (const c of ok.filter((x) => !usable.includes(x))) {
    c.scores = { likeness: 0, style: 0, quality: 0 };
    c.problems = [c.stats!.aligned ? "The head was not changed." : "The model moved or resized the body, so the outfit could not be locked."];
  }
  if (usable.length) {
    const j = await judge(b, s, usable.map((c) => c.locked_path!), [
      { label: "Photo of the real child:", path: b.photos[0] },
      { label: "Chosen portrait of the child in the book's style:", path: b.portrait! },
      { label: "Template character (outfit must stay exactly like this):", path: t.full },
    ], `These are the full-body character with the child's head on the template. The outfit was pasted back from the template in code, so judge the head, hair, skin tone of the hands, the neck seam and how the head sits on the body. Lock notes:\n${usable.map((c, i) => `Candidate ${i + 1}: ${describeHeadSwap(c.stats!)}`).join("\n")}`);
    usable.forEach((c, i) => { const r = j.candidates[i]; if (r) { c.scores = r.scores; c.problems = r.problems; } });
    const best = usable[j.bestIndex] ?? usable[0];
    const pass = passes(best.scores, s.build.min_score);
    if (pass || b.body_tries >= s.build.rounds) {
      if (!pass) b.flags.push(`Full body below the bar after ${b.body_tries} tries (${fmtScores(best.scores)}); used the best one.`);
      return acceptBody(b, best);
    }
    b.fix = j.fix;
    note(b, `Full body below the bar (best ${fmtScores(best.scores)}). Try ${b.body_tries + 1}: ${j.fix}`);
    b.step = "body";
    return true;
  }
  if (b.body_tries < s.build.rounds) {
    b.fix = "Keep the body, pose, size and framing of image 1 exactly; change only the head.";
    note(b, "No candidate could be locked to the template; trying again.");
    b.step = "body";
    return true;
  }
  return fail(b, "The head swap could not be locked to the template outfit after every try.", "art");
}

async function acceptBody(b: Build, c: Candidate): Promise<boolean> {
  b.ref_full = `${ROOT}/${b.id}/ref_full.png`;
  b.ref_outfit = `${ROOT}/${b.id}/ref_outfit.png`;
  await storage().upload(b.ref_full, await storage().download(c.locked_path!), "image/png");
  await storage().upload(b.ref_outfit, await storage().download(b.template!.outfit), "image/png");
  b.body_scores = c.scores ?? null;
  note(b, `Full body chosen (${fmtScores(c.scores)}). Outfit reference copied from template "${b.template!.slug}".`);
  b.fix = "";
  b.step = "probe";
  return true;
}

// ---------------------------------------------------------------- probe pages
function pseudoCharacter(b: Build): Character {
  return {
    id: "build", slug: "build", display_name: b.name.toUpperCase(), pronoun: b.kind === "boy" ? "he" : "she",
    description: b.description, ref_full_path: b.ref_full!, ref_outfit_path: b.ref_outfit!, created_at: b.created_at,
  };
}
function probePages(cfg: BuildSettings) {
  const have = new Set(bookConfig().pages.map((p) => p.page));
  return cfg.probe_pages.filter((p) => have.has(p));
}
function probeBody(b: Build, page: number) {
  const pc = pageConfig(page);
  return { size: pc.map.size, input_paths: [pc.gen_input, b.ref_full!, b.ref_outfit!], prompt: generatePrompt(pc, pseudoCharacter(b), pc.pose) };
}

async function enqueueProbes(b: Build, cfg: BuildSettings): Promise<boolean> {
  const pages = probePages(cfg);
  b.probes = [];
  for (const p of pages) b.probes.push(await enqueueGen(b, `probe_p${String(p).padStart(2, "0")}`, probeBody(b, p), p));
  b.step = pages.length ? "review_probe" : "confirm";
  return !pages.length;
}

async function reviewProbes(b: Build, s: Settings): Promise<boolean> {
  if ((await settle(b, b.probes, s, (c) => enqueueGen(b, `probe_p${String(c.page).padStart(2, "0")}`, probeBody(b, c.page!), c.page))) === "waiting") return false;
  const ok = b.probes.filter((c) => c.path);
  if (!ok.length) { note(b, "Probe pages failed in n8n; skipping the probe."); b.step = "confirm"; return true; }
  const j = await judge(b, s, ok.map((c) => c.path!), [
    { label: "Photo of the real child:", path: b.photos[0] },
    { label: "The character (full body):", path: b.ref_full! },
  ], `These are test renders of book pages ${ok.map((c) => c.page).join(", ")} with the new character in other poses and angles (on white; the scene is added later). Judge whether the child still looks like the same child as the character and the photo at these angles. Ignore the white background.`);
  ok.forEach((c, i) => { const r = j.candidates[i]; if (r) { c.scores = r.scores; c.problems = r.problems; } });
  const weakest = ok.reduce((w, c) => ((c.scores?.likeness ?? 0) < (w.scores?.likeness ?? 0) ? c : w));
  const pass = ok.every((c) => (c.scores?.likeness ?? 0) >= s.build.min_score && (c.scores?.style ?? 0) >= s.build.min_score - 1);
  if (pass) { note(b, `Probe pages hold the likeness (${ok.map((c) => `p${c.page} ${fmtScores(c.scores)}`).join(", ")}).`); b.step = "confirm"; return true; }
  if (b.probe_rounds < 1 && b.round < s.build.rounds) {
    b.probe_rounds++;
    b.round++;
    b.history.push(...(weakest.problems ?? []).slice(0, 3));
    // face-only: the probe judge talks about pages and poses, and the portrait model drew those as a sheet (18 Dec)
    b.fix = `Make the child's identity features stronger and clearer, so the child is recognisable from any angle: hair shape and volume, face shape, ${b.analysis!.details.join(", ") || "eyes"}.`;
    note(b, `Likeness drops on page ${weakest.page} (${fmtScores(weakest.scores)}); rebuilding the portrait (round ${b.round}).`);
    b.step = "portrait";
    return true;
  }
  b.flags.push(`Likeness drops on probe page ${weakest.page} (${fmtScores(weakest.scores)}).`);
  note(b, "Probe pages are below the bar; continuing with the best character.");
  b.step = "confirm";
  return true;
}

// ---------------------------------------------------------------- studio review
export async function reviewAction(id: string, action: "confirm" | "retry", noteText?: string | null): Promise<Build> {
  const b = await getBuild(id);
  if (!b) throw new Error("build not found");
  if (b.status !== "awaiting_review" || b.step !== "confirm") throw new Error("This character is not waiting for approval.");
  const s = await getSettings();
  if (action === "confirm") {
    note(b, "The studio approved the character.");
    b.step = "store";
  } else {
    if (b.review_retries >= s.build.review_retries) throw new Error("No retries left for this character (Settings: review retries).");
    b.review_retries++;
    b.review_note = (noteText ?? "").trim().slice(0, 300) || null;
    b.round = 1; b.probe_rounds = 0; b.fix = "";
    note(b, `The studio asked for another try (${b.review_retries}/${s.build.review_retries})${b.review_note ? `: ${b.review_note}` : ""}.`);
    b.step = b.source === "template" ? "tpl_full" : "portrait";
  }
  b.status = "running";
  await save(b);
  void advanceBuild(b.id);
  return b;
}

/** Approved but still saving after a few minutes: the studio may restart the save. */
export const STUCK_SAVING_MS = 3 * 60_000;
export function isStuckSaving(b: Build): boolean {
  return b.status === "running" && (b.step === "store" || b.step === "review_store") && Date.now() - Date.parse(b.updated_at) > STUCK_SAVING_MS;
}

/** Studio action: start a failed build again from the step that failed (or from the photo check). */
export async function restartBuild(id: string): Promise<Build> {
  const b = await getBuild(id);
  if (!b) throw new Error("build not found");
  if (b.status === "running" && isStuckSaving(b)) {
    // approved, but the save never got going (e.g. a Supabase hang): queue the dd-store copy again
    const job = b.store_job ? await db().getJobByName(b.store_job) : null;
    b.step = job && job.status !== "error" ? "review_store" : "store";
    note(b, `Restarted the save (${b.step === "store" ? "the dd-store job is queued again" : `waiting for ${b.store_job}`}).`);
    await save(b);
    void advanceBuild(b.id);
    return b;
  }
  if (b.status === "running" || b.status === "done") throw new Error("Build is not stopped.");
  if (b.photos_deleted) throw new Error("The photos were deleted (retention); ask the buyer for a new photo.");
  b.status = "running";
  b.error = null;
  b.finished_at = null;
  if (b.step === "failed" && b.source === "template") b.step = "tpl_full";
  else if (b.step === "failed") b.step = b.ref_full ? "probe" : b.portrait ? "body" : b.template ? "portrait" : b.analysis?.usable ? "template" : "analyze";
  b.round = Math.min(b.round, 1); b.body_tries = 0; b.probe_rounds = 0;
  note(b, `Restarted at ${b.step}.`);
  await save(b);
  void advanceBuild(b.id);
  return b;
}

// ---------------------------------------------------------------- template from the book
/** Book page whose layer shows the original boy standing full length. */
export const TEMPLATE_SOURCE_PAGE = 6;
export const BOOK_BOY_DESCRIPTION = "the original boy of the book: a 7 year old boy with curly brown hair, a denim jacket, cargo trousers and blue shoes";

/**
 * The boy template is the book's own art, not a redraw: the page 6 layer (the Canva cut-out of the boy,
 * standing full length) is cropped onto a white 2:3 canvas as the full-body reference, and the outfit
 * reference is the same image with the head painted out in code. No image model is involved, so every
 * pixel of the outfit is the book's.
 */
async function enqueueTemplateFull(b: Build, s: Settings): Promise<boolean> {
  if (!bookConfig().pages.some((p) => p.page === TEMPLATE_SOURCE_PAGE)) return fail(b, `Page ${TEMPLATE_SOURCE_PAGE} is not in config/pages.json.`, "setup");
  b.description = BOOK_BOY_DESCRIPTION;
  const layer = decodeImage(await storage().download(pageConfig(TEMPLATE_SOURCE_PAGE).gen_input));
  const full = cropFigure(layer, 1024, 1536);
  b.ref_full = `${ROOT}/${b.id}/ref_full.png`;
  await storage().upload(b.ref_full, encodePng(full), "image/png");
  b.portrait = b.ref_full;

  const r = await callClaude({
    tool: "locate_head", runId: null, page: null, model: s.claude_model, refs: [],
    images: [{ label: "Template character (the book's boy), full body:", path: b.ref_full }],
    text: "Return the ellipse over the whole head, all the hair and the neck down to the collar.",
  });
  b.cost_usd += r.costUsd;
  const outfit = { width: full.width, height: full.height, data: new Uint8Array(full.data) };
  const zone = ellipseMask(full.width, full.height, r.output.zone);
  const soft = blur01(zone, full.width, full.height, 4);
  for (let i = 0, p = 0; i < soft.length; i++, p += 4) {
    const w = soft[i];
    if (w <= 0) continue;
    for (let k = 0; k < 3; k++) outfit.data[p + k] = Math.round(outfit.data[p + k] * (1 - w) + 255 * w);
  }
  b.ref_outfit = `${ROOT}/${b.id}/ref_outfit.png`;
  await storage().upload(b.ref_outfit, encodePng(outfit), "image/png");
  note(b, `Template made from the book's own boy (page ${TEMPLATE_SOURCE_PAGE} layer), cropped onto white; outfit reference = the same image with the head painted out. No image model used. Waiting for the studio to approve it.`);
  b.step = "confirm";
  return true;
}

/** Crop the non-white figure of a layer and centre it, with a margin, on a white W x H canvas. */
export function cropFigure(img: RGBA, W: number, H: number): RGBA {
  let x0 = img.width, y0 = img.height, x1 = -1, y1 = -1;
  for (let y = 0; y < img.height; y++)
    for (let x = 0; x < img.width; x++) {
      const p = (y * img.width + x) * 4, d = img.data;
      if (d[p + 3] > 16 && (d[p] < 245 || d[p + 1] < 245 || d[p + 2] < 245)) {
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
    }
  const out = { width: W, height: H, data: new Uint8Array(W * H * 4).fill(255) };
  if (x1 < 0) return out;
  const fw = x1 - x0 + 1, fh = y1 - y0 + 1;
  const k = Math.min((W * 0.86) / fw, (H * 0.92) / fh);
  const tw = Math.max(1, Math.round(fw * k)), th = Math.max(1, Math.round(fh * k));
  const src = { width: fw, height: fh, data: new Uint8Array(fw * fh * 4) };
  for (let y = 0; y < fh; y++) src.data.set(img.data.subarray(((y0 + y) * img.width + x0) * 4, ((y0 + y) * img.width + x1 + 1) * 4), y * fw * 4);
  const scaled = resize(src, tw, th);
  const ox = Math.round((W - tw) / 2), oy = Math.round((H - th) / 2);
  for (let y = 0; y < th; y++)
    for (let x = 0; x < tw; x++) {
      const sp = (y * tw + x) * 4, dp = ((oy + y) * W + ox + x) * 4, a = scaled.data[sp + 3] / 255;
      for (let c = 0; c < 3; c++) out.data[dp + c] = Math.round(scaled.data[sp + c] * a + 255 * (1 - a));
    }
  return out;
}

/** Studio action: build a missing outfit template (only the boy has no ready-made one) from the book. */
export async function createTemplateBuild(kind: TemplateKind): Promise<Build> {
  if (kind !== "boy") throw new Error("Only the boy template is made from the book; the girl templates are your Zainab characters.");
  const s = await getSettings();
  if (await db().getCharacterBySlug(s.build.templates.boy)) throw new Error(`The "${s.build.templates.boy}" template already exists.`);
  const b = await createBuild({ name: "Boy template", kind, photos: [], source: "template" });
  void advanceBuild(b.id);
  return b;
}

// ---------------------------------------------------------------- store + run
const slugify = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "child";

async function storeCharacter(b: Build): Promise<boolean> {
  const tplSlug = b.source === "template" ? (await getSettings()).build.templates[b.kind] : null;
  if (tplSlug && (await db().getCharacterBySlug(tplSlug))) return fail(b, `A character "${tplSlug}" already exists; template not saved.`, "setup");
  const slug = tplSlug ?? `${slugify(b.name)}-${b.id.slice(0, 6)}`;
  const full = `pipeline-assets/characters/${slug}/ref_full.png`;
  const outfit = `pipeline-assets/characters/${slug}/ref_outfit.png`;
  const existing = await db().getCharacterBySlug(slug);
  const c = existing ?? await db().insertCharacter({
    slug, display_name: tplSlug ? slug.toUpperCase() : b.name.toUpperCase(), pronoun: b.kind === "boy" ? "he" : "she", description: b.description,
    ref_full_path: full, ref_outfit_path: outfit,
  });
  const v = (await db().countJobsWithPrefix(`store_${slug}_v`)) + 1;
  const job_name = `store_${slug}_v${v}`;
  await db().insertJob({
    run_id: null, page: null, kind: "store", job_name,
    payload: { job_name, files: [{ from_path: b.ref_full!, to_path: full }, { from_path: b.ref_outfit!, to_path: outfit }] },
  });
  b.slug = slug; b.character_id = c.id; b.store_job = job_name;
  note(b, `Character ${c.display_name} (${slug}) created; copying its references (${job_name}).`);
  b.step = "review_store";
  return false;
}

async function finishStore(b: Build, s: Settings): Promise<boolean> {
  const c = await db().getCharacter(b.character_id!);
  if (!c) return fail(b, "The character row disappeared.", "service");
  const ready = (await storage().exists(c.ref_full_path)) && (await storage().exists(c.ref_outfit_path));
  if (!ready) {
    // the dispatcher retries an errored dd-store job once; give up only when the retry failed too
    const jobs = await db().listJobsByStatus(["error"]);
    const failed = jobs.filter((j) => j.kind === "store" && j.job_name.startsWith(`store_${b.slug}_v`));
    if (failed.length >= 2) return fail(b, `Copying the character references failed: ${failed.at(-1)?.result?.error ?? "unknown"}`, "service");
    return false;
  }
  if (b.source === "template") {
    await storage().remove([templateCache(c.slug)]).catch(() => undefined);
    note(b, `Template "${c.slug}" is ready. Restart any build that failed because it was missing.`);
  } else if (s.build.auto_start_run) {
    const { createRun, runAction } = await import("./services");
    const run = await createRun({ name: b.order_ref ? `Order ${b.order_ref} - ${c.display_name}` : `${c.display_name} (photo)`, character_id: c.id });
    b.run_id = run.id;
    await runAction(run.id, "start");
    note(b, `Book run started (${run.id.slice(0, 6)}).`);
  }
  b.status = "done";
  b.step = "done";
  b.finished_at = now();
  note(b, b.flags.length ? `Done, with flags: ${b.flags.join(" ")}` : "Done.");
  return false;
}

function fail(b: Build, reason: string, kind: "photo" | "setup" | "service" | "art"): false {
  b.status = "failed";
  b.step = "failed";
  b.error = reason;
  b.finished_at = now();
  note(b, `Failed (${kind}): ${reason}`);
  return false;
}

// ---------------------------------------------------------------- judging
async function judge(b: Build, s: Settings, candidates: string[], context: Array<{ label: string; path: string }>, text: string) {
  const r = await callClaude({
    tool: "judge_character", runId: null, page: null, model: s.claude_model, refs: [],
    images: [...context, ...candidates.map((p, i) => ({ label: `Candidate ${i + 1}:`, path: p }))],
    text: [
      `Character being built: ${KIND_LABEL[b.kind]}. ${b.description}`,
      b.measured.skin ? `Skin tone measured from the photo: ${b.measured.skin}.${b.measured.hair ? ` Hair colour measured: ${b.measured.hair}.` : ""}` : "",
      b.history.length ? `Earlier tries failed for these reasons (they must not come back):\n${b.history.slice(-8).map((h) => `- ${h}`).join("\n")}` : "",
      b.review_note ? `The art director asked: ${b.review_note}` : "",
      text,
      `Score all ${candidates.length} candidates. Pass bar: ${s.build.min_score}/10 on each score.`,
    ].filter(Boolean).join("\n\n"),
  });
  b.cost_usd += r.costUsd;
  const byIndex = new Map(r.output.candidates.map((c) => [c.index, c]));
  return {
    candidates: candidates.map((_, i) => {
      const c = byIndex.get(i + 1);
      return c ? { scores: { likeness: c.likeness, style: c.style, quality: c.quality }, problems: c.problems } : null;
    }),
    bestIndex: Math.min(candidates.length - 1, Math.max(0, r.output.best - 1)),
    fix: r.output.fix,
  };
}
const passes = (sc: Scores | undefined, min: number) => !!sc && sc.likeness >= min && sc.style >= min && sc.quality >= min;
const fmtScores = (sc?: Scores | null) => (sc ? `likeness ${sc.likeness}, style ${sc.style}, quality ${sc.quality}` : "no score");

// ---------------------------------------------------------------- privacy
/** Delete buyer photos of finished builds after settings.build.photo_retention_days. */
export async function purgeOldPhotos(): Promise<number> {
  const s = await getSettings();
  const cutoff = Date.now() - s.build.photo_retention_days * 86_400_000;
  let n = 0;
  for (const e of await listEntries()) {
    if (e.photos_deleted || !e.finished_at || Date.parse(e.finished_at) > cutoff) continue;
    const b = await getBuild(e.id);
    if (!b) continue;
    await storage().remove([...new Set([...b.photos, ...(b.photos_original ?? [])])]);
    b.photos_deleted = true;
    note(b, `Buyer photo${b.photos.length === 1 ? "" : "s"} deleted after ${s.build.photo_retention_days} days.`);
    await save(b);
    n++;
  }
  return n;
}

/** Every storage path a build shows in the dashboard (for signed URLs). */
export function buildPaths(b: Build): string[] {
  const p = [
    ...(b.photos_deleted ? [] : [...b.photos, ...(b.photos_original ?? [])]), b.template?.full, b.template?.outfit, b.portrait, b.ref_full, b.ref_outfit,
    ...b.portraits.map((c) => c.path), ...b.bodies.flatMap((c) => [c.path, c.locked_path, c.mask_path]), ...b.probes.map((c) => c.path),
  ];
  return [...new Set(p.filter((x): x is string => !!x))];
}
