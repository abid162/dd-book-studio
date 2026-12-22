/** Business operations used by the HTTP functions. */
import { z } from "zod";
import { db } from "./db";
import { SlugSchema } from "./env";
import { storage } from "./storage";
import { bookConfig } from "./config";
import { getSettings } from "./settings";
import { isPng } from "./image";
import { triggerAdvance } from "./trigger";
import { ensureFrontMask } from "./layers";
import { enqueueFallback, jobMeta, latestJob, logEvent, maskPathFor, maybeFinishRun, parseTag, publicPayload, enqueueFinal, enqueue } from "./state-machine";
import { CHILD_PAGES, COVER_PAGE, DEFAULT_RUN_PAGES, type Character, type Job, type PageRun } from "./types";
import { MODELS } from "../lib/pricing";

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

// ---------------------------------------------------------------- characters
export const FORBIDDEN_SLUGS = ["girl", "brand"];

export async function listCharacters() {
  const chars = await db().listCharacters();
  const store = await db().listJobsByStatus(["queued", "sent", "running", "done", "error"]);
  return chars.map((c) => {
    const job = [...store].reverse().find((j) => j.kind === "store" && j.job_name.startsWith(`store_${c.slug}_v`));
    return { ...c, refs_status: job?.status ?? "unknown" };
  });
}

export async function characterUploadUrls(slugRaw: unknown) {
  const slug = SlugSchema.parse(slugRaw);
  const base = `pipeline-runs/uploads/${slug}-${Date.now()}`;
  return {
    full: await storage().signedUploadUrl(`${base}/ref_full.png`),
    outfit: await storage().signedUploadUrl(`${base}/ref_outfit.png`),
  };
}

export const NewCharacterSchema = z.object({
  display_name: z.string().trim().min(1).max(40),
  slug: SlugSchema,
  pronoun: z.enum(["she", "he"]),
  description: z.string().trim().min(10).max(2000),
  upload_full_path: z.string().startsWith("pipeline-runs/uploads/"),
  upload_outfit_path: z.string().startsWith("pipeline-runs/uploads/"),
});

export async function createCharacter(input: unknown) {
  const d = NewCharacterSchema.parse(input);
  if (FORBIDDEN_SLUGS.includes(d.slug)) throw new HttpError(400, `The slug "${d.slug}" is reserved.`);
  if (await db().getCharacterBySlug(d.slug)) throw new HttpError(409, `A character with slug "${d.slug}" already exists.`);
  const full = `pipeline-assets/characters/${d.slug}/ref_full.png`;
  const outfit = `pipeline-assets/characters/${d.slug}/ref_outfit.png`;
  if (await storage().exists(full)) throw new HttpError(409, `pipeline-assets/characters/${d.slug}/ already exists; never overwritten.`);
  for (const p of [d.upload_full_path, d.upload_outfit_path]) {
    if (!(await storage().exists(p))) throw new HttpError(400, `Upload missing: ${p}`);
    const bytes = await storage().download(p);
    if (!isPng(bytes)) throw new HttpError(400, "Reference images must be PNG files.");
  }
  const c = await db().insertCharacter({
    slug: d.slug, display_name: d.display_name.toUpperCase(), pronoun: d.pronoun, description: d.description,
    ref_full_path: full, ref_outfit_path: outfit,
  });
  const v = (await db().countJobsWithPrefix(`store_${d.slug}_v`)) + 1;
  const job_name = `store_${d.slug}_v${v}`;
  await db().insertJob({
    run_id: null, page: null, kind: "store", job_name,
    payload: { job_name, files: [{ from_path: d.upload_full_path, to_path: full }, { from_path: d.upload_outfit_path, to_path: outfit }] },
  });
  return c;
}

// ---------------------------------------------------------------- runs
export const NewRunSchema = z.object({
  name: z.string().trim().min(1).max(120),
  character_id: z.string().min(1),
  claude_model: z.string().optional(),
  pages: z.array(z.number().int()).min(1).optional(),
});

export async function createRun(input: unknown) {
  const d = NewRunSchema.parse(input);
  const c = await db().getCharacter(d.character_id);
  if (!c) throw new HttpError(400, "Unknown character");
  const settings = await getSettings();
  const model = d.claude_model || settings.claude_model;
  if (!MODELS.includes(model) && !settings.prices[model]) throw new HttpError(400, `Unknown model ${model}`);
  const allowed = new Set(DEFAULT_RUN_PAGES);
  const pages = [...new Set(d.pages ?? DEFAULT_RUN_PAGES)].sort((a, b) => a - b);
  const bad = pages.filter((p) => !allowed.has(p));
  if (bad.length) throw new HttpError(400, `Pages ${bad.join(", ")} cannot be processed (unchanged or out of range).`);
  const configured = new Set([COVER_PAGE, ...bookConfig().pages.map((p) => p.page)]);
  const missing = pages.filter((p) => !configured.has(p));
  if (missing.length) throw new HttpError(400, `Pages ${missing.join(", ")} are not in config/pages.json yet.`);
  const run = await db().insertRun({ name: d.name, book: bookConfig().book, character_id: c.id, claude_model: model, pages });
  await db().insertPageRuns(pages.map((page) => ({ run_id: run.id, page })));
  return run;
}

async function refsReady(c: Character) {
  return (await storage().exists(c.ref_full_path)) && (await storage().exists(c.ref_outfit_path));
}

export async function runAction(runId: string, action: "start" | "pause" | "resume") {
  const run = await db().getRun(runId);
  if (!run) throw new HttpError(404, "Run not found");
  if (action === "pause") {
    if (run.status !== "running") throw new HttpError(400, "Run is not running");
    await db().updateRun(runId, { status: "paused" });
    await logEvent(runId, null, "Run paused.", "human");
    return;
  }
  if (action === "start" && run.status !== "draft") throw new HttpError(400, "Run already started");
  if (action === "resume" && !["paused", "failed", "done"].includes(run.status)) throw new HttpError(400, "Run is not paused");
  const c = await db().getCharacter(run.character_id!);
  if (!c || !(await refsReady(c))) throw new HttpError(400, "The character's reference images are not in pipeline-assets yet (dd-store job not done).");
  await db().updateRun(runId, { status: "running" });
  await logEvent(runId, null, action === "start" ? "Run started." : "Run resumed.", "human");
  const prs = await db().listPageRuns(runId);
  await Promise.all(prs.filter((p) => p.step !== "done" && p.step !== "needs_human").map((p) => triggerAdvance(runId, p.page)));
}

export async function listRuns() {
  const runs = await db().listRuns();
  const chars = new Map((await db().listCharacters()).map((c) => [c.id, c]));
  return Promise.all(
    runs.map(async (r) => {
      const prs = await db().listPageRuns(r.id);
      return {
        ...r,
        character: chars.get(r.character_id ?? "")?.display_name ?? null,
        approved: prs.filter((p) => p.final_approved).length,
        done: prs.filter((p) => p.step === "done").length,
        needs_human: prs.filter((p) => p.step === "needs_human").length,
        total: prs.length,
        cost_usd: await db().sumCost(r.id),
      };
    }),
  );
}

export async function runDetail(runId: string) {
  const run = await db().getRun(runId);
  if (!run) throw new HttpError(404, "Run not found");
  const character = run.character_id ? await db().getCharacter(run.character_id) : null;
  const prs = await db().listPageRuns(runId);
  const jobs = await db().listJobsByRun(runId);
  const logs = await db().listLogs(runId, undefined, 5000);
  const cfg = bookConfig();

  const paths = new Set<string>();
  const originalOf = (page: number) => (page === COVER_PAGE ? cfg.cover.image : cfg.pages.find((p) => p.page === page)?.original ?? null);
  for (const p of prs) {
    for (const x of [p.current_gen_path, p.current_comp_path, p.current_final_path, originalOf(p.page)]) if (x) paths.add(x);
  }
  let urls: Record<string, string> = {};
  try { urls = await storage().signedUrls([...paths]); } catch (err) { console.warn("signedUrls", (err as Error).message); }
  const url = (p: string | null) => (p ? urls[p] ?? null : null);

  const pages = prs.map((p) => {
    const pageJobs = jobs.filter((j) => j.page === p.page);
    const qcJob = [...pageJobs].reverse().find((j) => j.kind === "qc" && j.status === "done");
    const pageLogs = logs.filter((l) => l.page === p.page);
    const lastClaude = pageLogs.find((l) => l.role === "claude");
    return {
      ...p,
      original_path: originalOf(p.page),
      urls: { original: url(originalOf(p.page)), gen: url(p.current_gen_path), comp: url(p.current_comp_path), final: url(p.current_final_path) },
      qc_report: qcJob?.result?.text ?? null,
      last_verdict: lastClaude ? { message: lastClaude.message, at: lastClaude.created_at } : null,
      cost_usd: pageLogs.reduce((s, l) => s + Number(l.cost_usd ?? 0), 0),
      jobs: pageJobs.length,
      latest_job: pageJobs.length ? summarizeJob(pageJobs[pageJobs.length - 1]) : null,
    };
  });
  return {
    run: { ...run, cost_usd: logs.reduce((s, l) => s + Number(l.cost_usd ?? 0), 0) },
    character,
    pages,
    active_jobs: jobs.filter((j) => ["queued", "sent", "running"].includes(j.status)).map(summarizeJob),
    unchanged_pages: cfg.unchanged_pages,
  };
}

function summarizeJob(j: Job) {
  return { id: j.id, job_name: j.job_name, kind: j.kind, page: j.page, status: j.status, created_at: j.created_at, sent_at: j.sent_at, finished_at: j.finished_at, error: j.result?.error ?? null };
}

export async function runLogs(runId: string, page?: number) {
  return db().listLogs(runId, page, 2000);
}

/** Approved finals for PDF assembly: page -> signed URL (plus the source PDF). */
export async function assemblyManifest(runId: string) {
  const run = await db().getRun(runId);
  if (!run) throw new HttpError(404, "Run not found");
  const character = run.character_id ? await db().getCharacter(run.character_id) : null;
  const prs = (await db().listPageRuns(runId)).filter((p) => p.final_approved && p.current_final_path);
  const cfg = bookConfig();
  const masks = await finalMasks(prs);
  const maskPaths = [...masks.values()].map((m) => m.path);
  const urls = await storage().signedUrls([cfg.source_pdf, ...prs.map((p) => p.current_final_path!), ...maskPaths]);
  const upload = await storage().signedUploadUrl(`pipeline-runs/runs/${runId}/book.pdf`);
  return {
    source_pdf_url: urls[cfg.source_pdf],
    finals: prs.map((p) => {
      const m = masks.get(p.page);
      return { page: p.page, url: urls[p.current_final_path!], ...(m && urls[m.path] ? { mask_url: urls[m.path] } : {}), ...(m?.layered ? { layered: true } : {}) };
    }),
    upload,
    file_name: `The Well ${titleCase(character?.display_name ?? "Child")} Built - ${run.name}.pdf`,
  };
}
/**
 * The mask image assembly uses for each final. Pages with open-source layers get the BiRefNet
 * cut-out of their finished characters (made now if missing); the rest use the background lock's.
 */
export async function finalMasks(prs: Array<{ page: number; current_final_path: string | null }>) {
  const out = new Map<number, { path: string; layered: boolean }>();
  for (const p of prs) {
    if (!p.current_final_path) continue;
    let front: string | null = null;
    try { front = await ensureFrontMask(p.page, p.current_final_path); } catch (e) { console.error(`front mask for page ${p.page}: ${(e as Error).message}`); }
    if (front) { out.set(p.page, { path: front, layered: true }); continue; }
    const mp = maskPathFor(p.current_final_path);
    if (mp) out.set(p.page, { path: mp, layered: false });
  }
  return out;
}

const titleCase = (s: string) => s.toLowerCase().replace(/(^|\s|-)\S/g, (m) => m.toUpperCase());

// ---------------------------------------------------------------- human page actions
export const PageActionSchema = z.object({
  run_id: z.string().min(1),
  page: z.number().int(),
  action: z.enum(["approve", "retry", "fallback", "mark-done", "reset"]),
  notes: z.string().max(2000).optional(),
});

export async function pageAction(input: unknown) {
  const d = PageActionSchema.parse(input);
  const run = await db().getRun(d.run_id);
  if (!run) throw new HttpError(404, "Run not found");
  const character = await db().getCharacter(run.character_id!);
  if (!character) throw new HttpError(400, "Character missing");
  const pr = await db().getPageRun(d.run_id, d.page);
  if (!pr) throw new HttpError(404, "Page not in run");
  const notes = d.notes?.trim() || null;
  const ctx = { run, page: d.page, character };
  await logEvent(run.id, d.page, `Human: ${d.action}${notes ? ` (notes: ${notes})` : ""}`, "human");

  const job = await latestJob(run.id, d.page);
  const tag = job ? parseTag(job.job_name) : null;
  let next: PageRun | null = pr;

  switch (d.action) {
    case "reset": {
      await db().cancelQueuedJobs(run.id, d.page, "cancelled: page reset");
      next = await db().updatePageRun(pr.id, {
        step: "pending", attempt: 0, current_gen_path: null, current_comp_path: null, current_qc_path: null, current_final_path: null, final_approved: false, notes,
      });
      break;
    }
    case "mark-done": {
      next = await db().updatePageRun(pr.id, { step: "done", final_approved: !!pr.current_final_path, notes: null });
      break;
    }
    case "fallback": {
      if (!pr.current_final_path) throw new HttpError(400, "No final image yet to run the fallback on.");
      await db().cancelQueuedJobs(run.id, d.page, "cancelled: replaced by human action");
      const m = job ? jobMeta(job) : {};
      await enqueueFallback(ctx, { ...pr, notes }, false, { ...m, fallbacks: Number(m.fallbacks ?? 0) + 1 });
      next = await db().updatePageRun(pr.id, { step: "fallback", notes: null });
      break;
    }
    case "approve": {
      // accept the newest successfully finished output, then continue the pipeline
      const job = [...(await db().listJobsForPage(run.id, d.page))].reverse().find((j) => j.status === "done");
      const tag = job ? parseTag(job.job_name) : null;
      if (!job) {
        if (pr.current_final_path) next = await db().updatePageRun(pr.id, { step: "done", final_approved: true });
        else throw new HttpError(400, "Nothing finished to approve yet.");
        break;
      }
      const img = job.result?.outputs.find((o) => /composite\.png$/i.test(o.path))?.path ?? job.result?.outputs.find((o) => /\.(png|jpe?g)$/i.test(o.path))?.path ?? null;
      if (tag === "gen") next = await db().updatePageRun(pr.id, { step: "composite", attempt: 0, current_gen_path: img, notes });
      else if (tag === "cover" || tag === "final" || tag === "fallback")
        next = await db().updatePageRun(pr.id, { step: "done", final_approved: true, current_final_path: img });
      else if (tag === "comp" || tag === "compfix") {
        const fresh = await db().updatePageRun(pr.id, { current_comp_path: img, notes });
        await enqueue(ctx, "qc", { input_paths: [img] });
        next = await db().updatePageRun(fresh!.id, { step: "qc", attempt: 1 });
      } else if (tag === "qc") {
        // skip Claude's QC conversion: run the final with no extra fixes
        await enqueueFinal(ctx, { ...pr, notes }, [], [], { final_reruns: 0, fallbacks: 0 });
        next = await db().updatePageRun(pr.id, { step: "final", attempt: 1, notes: null });
      }
      break;
    }
    case "retry": {
      await db().cancelQueuedJobs(run.id, d.page, "cancelled: replaced by human retry");
      if (!tag || tag === "gen" || tag === "cover") {
        next = await db().updatePageRun(pr.id, { step: "pending", attempt: 0, notes });
      } else if (tag === "comp" || tag === "compfix") {
        next = await db().updatePageRun(pr.id, { step: "composite", attempt: 0, notes });
      } else if (tag === "qc") {
        await enqueue(ctx, "qc", { input_paths: [pr.current_comp_path] });
        next = await db().updatePageRun(pr.id, { step: "qc", attempt: 1, notes });
      } else {
        const m = jobMeta(job!) as { qc_fixes?: string[]; extra_fixes?: string[] };
        await enqueueFinal(ctx, { ...pr, notes }, m.qc_fixes ?? [], m.extra_fixes ?? [], { final_reruns: 0, fallbacks: 0 });
        next = await db().updatePageRun(pr.id, { step: "final", attempt: 1, notes: null });
      }
      break;
    }
  }
  if (run.status === "running" && next && ["pending", "composite"].includes(next.step)) await triggerAdvance(run.id, d.page);
  await maybeFinishRun(run.id);
  return db().getPageRun(d.run_id, d.page);
}

export { publicPayload, CHILD_PAGES };
