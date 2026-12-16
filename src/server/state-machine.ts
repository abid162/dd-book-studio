/**
 * Deterministic per-page state machine (§6). advance(runId, page) performs transitions for one
 * page; Claude is only called at decision points, each as a short independent call.
 *
 * Waiting steps (wait for a job): generate, review_comp, qc, final, fallback.
 * Action steps (do work immediately): pending, composite.
 * Transient steps (Claude is reviewing): review_gen, review_final.
 */
import { bookConfig, pad, pageConfig } from "./config";
import { db } from "./db";
import { storage } from "./storage";
import { callClaude, type LabeledImage } from "./claude";
import { getSettings, type Settings } from "./settings";
import {
  compositeInstructions, coverPrompt, fallbackPrompt, finalPrompt, fixInstructions, generatePrompt, shortenForRetry, withNotes,
} from "./prompts";
import { COVER_PAGE, type Character, type Job, type JobKind, type PageRun, type Run } from "./types";

export const WAITING_STEPS = ["generate", "review_comp", "qc", "final", "fallback"] as const;
export const ACTION_STEPS = ["pending", "composite"] as const;
const STALE_REVIEW_MS = 10 * 60_000;

type Tag = "gen" | "cover" | "comp" | "compfix" | "qc" | "final" | "fallback";
const TAG_KIND: Record<Tag, JobKind> = { gen: "generate", cover: "generate", comp: "code", compfix: "code", qc: "qc", final: "generate", fallback: "generate" };

export const runShort = (runId: string) => runId.slice(0, 6);

export function parseTag(jobName: string): Tag | null {
  const m = /_p\d{2}_([a-z]+)_v\d+$/.exec(jobName);
  return (m?.[1] as Tag) ?? null;
}

// ---------------------------------------------------------------- context
interface Ctx {
  run: Run;
  character: Character;
  settings: Settings;
  page: number;
}

const log = (runId: string, page: number | null, message: string, role: "system" | "human" = "system") =>
  db().insertLog({ run_id: runId, page, role, message, input_tokens: null, output_tokens: null, cache_read_tokens: null, cost_usd: null });

function refs(c: Character): LabeledImage[] {
  return [
    { label: "Character reference A (full body):", path: c.ref_full_path },
    { label: "Character reference B (outfit):", path: c.ref_outfit_path },
  ];
}
function brandRefs(): LabeledImage[] {
  const names = ["Moo medal 1", "Moo medal 2", "Baa medal 1", "Baa medal 2", "Bear hat logo", "Bear vest logo"];
  return bookConfig().brand_refs.map((p, i) => ({ label: `Brand reference: ${names[i]}:`, path: p }));
}
function characterText(c: Character) {
  return `New character: ${c.display_name} (${c.pronoun}). Confirmed look: ${c.description}`;
}

// ---------------------------------------------------------------- jobs
export async function enqueue(
  ctx: Pick<Ctx, "run" | "page">,
  tag: Tag,
  body: Record<string, unknown>,
  meta: Record<string, unknown> = {},
): Promise<Job> {
  const NN = pad(ctx.page);
  const prefix = `${runShort(ctx.run.id)}_p${NN}_${tag}_v`;
  const v = (await db().countJobsWithPrefix(prefix)) + 1;
  const job_name = `${prefix}${v}`;
  const output_prefix = `pipeline-runs/runs/${ctx.run.id}/page-${NN}/${tag}_${v}`;
  const payload = { job_name, run_id: ctx.run.id, page: ctx.page, ...body, output_prefix, ...(Object.keys(meta).length ? { _meta: meta } : {}) };
  const job = await db().insertJob({ run_id: ctx.run.id, page: ctx.page, kind: TAG_KIND[tag], job_name, payload });
  const text = (body.prompt ?? body.instructions ?? "") as string;
  await log(ctx.run.id, ctx.page, `Queued ${job_name} (${TAG_KIND[tag]}, ${((body.input_paths as string[]) ?? []).length} inputs)${text ? `:\n${text}` : ""}`);
  return job;
}

/** Strip internal metadata before sending to n8n. */
export function publicPayload(job: Job) {
  const { _meta, ...rest } = job.payload as Record<string, unknown>;
  void _meta;
  return rest;
}
const meta = (job: Job) => ((job.payload as Record<string, unknown>)._meta ?? {}) as Record<string, unknown>;

function outputs(job: Job) {
  return job.result?.outputs ?? [];
}
function imageOut(job: Job, suffix?: RegExp) {
  const outs = outputs(job);
  return (suffix ? outs.find((o) => suffix.test(o.path)) : undefined)?.path ?? outs.find((o) => /\.(png|jpe?g)$/i.test(o.path))?.path ?? null;
}

async function latestJob(runId: string, page: number): Promise<Job | null> {
  const jobs = await db().listJobsForPage(runId, page);
  return jobs.length ? jobs[jobs.length - 1] : null;
}

// ---------------------------------------------------------------- transitions
async function setStep(pr: PageRun, patch: Partial<PageRun>) {
  const r = await db().updatePageRun(pr.id, patch);
  if (!r) throw new Error("page_run update failed");
  return r;
}

async function needsHuman(ctx: Ctx, pr: PageRun, reason: string) {
  await log(ctx.run.id, ctx.page, `Needs human: ${reason}`);
  return setStep(pr, { step: "needs_human" });
}

/** Retry an errored job once with a new name (_v<n+1>); dd-code retries drop the self-check paragraph. */
async function handleJobError(ctx: Ctx, pr: PageRun, job: Job) {
  const m = meta(job);
  const err = job.result?.error ?? "unknown error";
  if (m.retry_of) {
    await needsHuman(ctx, pr, `job ${job.job_name} failed again (${err})`);
    return false;
  }
  const tag = parseTag(job.job_name)!;
  const body = publicPayload(job);
  delete body.job_name; delete body.output_prefix; delete body.run_id; delete body.page;
  if (job.kind === "code" && typeof body.instructions === "string") body.instructions = shortenForRetry(body.instructions);
  await log(ctx.run.id, ctx.page, `Job ${job.job_name} failed (${err}); retrying once.`);
  await enqueue(ctx, tag, body, { ...m, retry_of: job.job_name });
  await setStep(pr, {});
  return false;
}

export async function advance(runId: string, page: number): Promise<void> {
  const run = await db().getRun(runId);
  if (!run || run.status !== "running") return;
  if (!run.character_id) throw new Error("run has no character");
  const character = await db().getCharacter(run.character_id);
  if (!character) throw new Error("character not found");
  const ctx: Ctx = { run, character, settings: await getSettings(), page };

  try {
    for (let i = 0; i < 6; i++) {
      const pr = await db().getPageRun(runId, page);
      if (!pr) return;
      // claim the row (optimistic lock); if someone else changed it meanwhile, stop.
      const claimed = await db().updatePageRun(pr.id, {}, pr.updated_at);
      if (!claimed) return;
      const more = await step(ctx, claimed);
      if (!more) break;
    }
  } catch (err) {
    const pr = await db().getPageRun(runId, page);
    await log(runId, page, `Error in step ${pr?.step}: ${(err as Error).message}`);
    if (pr && !["done", "needs_human"].includes(pr.step)) await db().updatePageRun(pr.id, { step: "needs_human" });
  } finally {
    await db().updateRun(runId, { cost_usd: await db().sumCost(runId) });
    await maybeFinishRun(runId);
  }
}

export async function maybeFinishRun(runId: string) {
  const run = await db().getRun(runId);
  if (!run || run.status !== "running") return;
  const prs = await db().listPageRuns(runId);
  if (prs.length && prs.every((p) => p.step === "done")) {
    await db().updateRun(runId, { status: "done" });
    await log(runId, null, "All pages done. Run complete.");
  }
}

async function step(ctx: Ctx, pr: PageRun): Promise<boolean> {
  const { run, character: c, settings } = ctx;
  const isCover = ctx.page === COVER_PAGE;

  switch (pr.step) {
    // ------------------------------------------------ pending: write generate prompt
    case "pending": {
      if (isCover) {
        const cover = bookConfig().cover;
        const prompt = coverPrompt(c, cover.pose, pr.notes);
        await enqueue(ctx, "cover", { size: "1024x1024", input_paths: [cover.image, c.ref_full_path, c.ref_outfit_path, ...bookConfig().brand_refs], prompt });
        await setStep(pr, { step: "generate", attempt: 1, notes: null });
        return false;
      }
      const pc = pageConfig(ctx.page);
      const { output } = await callClaude({
        tool: "write_generate_prompt", runId: run.id, page: ctx.page, model: run.claude_model,
        refs: refs(c),
        images: [{ label: "Image 1 (gen_input: the original boy's layer on white):", path: pc.gen_input }],
        text: [
          `Page ${ctx.page}. Write the pose detail for the generate prompt.`,
          `Pose: ${pc.pose}`,
          `Scene: ${pc.scene}`,
          `Original: ${pc.orig_desc}`,
          characterText(c),
          pr.notes ? `Human notes: ${pr.notes}` : "",
        ].filter(Boolean).join("\n"),
      });
      const prompt = generatePrompt(pc, c, output.prompt, pr.notes);
      await enqueue(ctx, "gen", { size: pc.map.size, input_paths: [pc.gen_input, c.ref_full_path, c.ref_outfit_path], prompt });
      await setStep(pr, { step: "generate", attempt: 1, notes: null });
      return false;
    }

    // ------------------------------------------------ generate: review generated image
    case "generate": {
      const job = await latestJob(run.id, ctx.page);
      if (!job || !["done", "error"].includes(job.status)) return false;
      if (job.status === "error") return handleJobError(ctx, pr, job);
      const gen = imageOut(job);
      if (!gen) return handleJobError(ctx, pr, { ...job, result: { outputs: [], error: "no image output" } });
      pr = await setStep(pr, { step: "review_gen", current_gen_path: gen });
      const prevPrompt = String(publicPayload(job).prompt ?? "");

      const review = isCover
        ? await callClaude({
            tool: "review_image", runId: run.id, page: ctx.page, model: run.claude_model, refs: refs(c),
            images: [{ label: "Original cover:", path: bookConfig().cover.image }, { label: "Generated cover:", path: gen }],
            text: `Review the generated cover. The child must be the new character in the same pose (${bookConfig().cover.pose}). The title's middle word must read exactly "${c.display_name.toUpperCase()}": check it letter by letter. "The Well" and "Built" unchanged, no other text.\n${characterText(c)}\nCurrent prompt:\n${prevPrompt}\nIf you reject, put a complete revised prompt in revised_prompt_or_fix.`,
          })
        : await callClaude({
            tool: "review_image", runId: run.id, page: ctx.page, model: run.claude_model, refs: refs(c),
            images: [
              { label: "Image 1 (gen_input: the original layer):", path: pageConfig(ctx.page).gen_input },
              { label: "Generated replacement:", path: gen },
            ],
            text: `Review the generated layer for page ${ctx.page}. Same pose, gaze, crop, size and camera as image 1? Outfit exactly as the references? Plain white background, nothing else?\nExpected pose: ${pageConfig(ctx.page).pose}\n${characterText(c)}\nCurrent prompt:\n${prevPrompt}\nIf you reject, put a complete revised prompt in revised_prompt_or_fix.`,
          });

      const o = review.output;
      if (o.verdict === "accept") {
        if (isCover) {
          await setStep(pr, { step: "done", final_approved: true, current_final_path: gen });
          await log(run.id, ctx.page, "Cover accepted.");
          return false;
        }
        await setStep(pr, { step: "composite", attempt: 0 });
        return true;
      }
      if (pr.attempt < settings.limits.generate_tries) {
        const revised = o.revised_prompt_or_fix?.trim() || `${prevPrompt} Fix: ${o.problems.join("; ")}.`;
        await enqueue(ctx, isCover ? "cover" : "gen", { ...stripRouting(publicPayload(job)), prompt: withNotes(revised, pr.notes) });
        await setStep(pr, { step: "generate", attempt: pr.attempt + 1, notes: null });
        return false;
      }
      await needsHuman(ctx, pr, `generation rejected ${pr.attempt} times: ${o.problems.join("; ")}`);
      return false;
    }

    case "review_gen":
    case "review_final": {
      if (Date.now() - Date.parse(pr.updated_at) > STALE_REVIEW_MS) {
        await setStep(pr, { step: pr.step === "review_gen" ? "generate" : "final" });
        return true;
      }
      return false;
    }

    // ------------------------------------------------ composite: write code instructions
    case "composite": {
      const pc = pageConfig(ctx.page);
      if (!pr.current_gen_path) return !!(await needsHuman(ctx, pr, "no generated image to composite")) && false;
      const files = { original: pc.original, plate: pc.plate, child: pc.child, gen_input: pc.gen_input, gen: pr.current_gen_path };
      const { output } = await callClaude({
        tool: "write_code_notes", runId: run.id, page: ctx.page, model: run.claude_model, refs: [],
        images: [{ label: "Original page:", path: pc.original }, { label: "Accepted generated layer:", path: pr.current_gen_path }],
        text: `Page ${ctx.page} compositing. The template already covers cut-out, alignment, clean plate, front objects (${pc.front_note}), leftovers and contact shadows. Add only page-specific notes the engineer needs (or an empty string).\nScene: ${pc.scene}\nOriginal: ${pc.orig_desc}${pr.notes ? `\nHuman notes: ${pr.notes}` : ""}`,
      });
      const extra = [output.extra_notes.trim(), pr.notes?.trim() ? `- Also: ${pr.notes.trim()}` : ""].filter(Boolean).join("\n");
      const instructions = compositeInstructions(pc, c, files, extra);
      await enqueue(ctx, "comp", {
        input_paths: [files.original, files.plate, files.child, files.gen_input, files.gen],
        instructions, model: "gpt-6.2-astra", effort: "high",
      });
      await setStep(pr, { step: "review_comp", attempt: 1, notes: null });
      return false;
    }

    // ------------------------------------------------ review_comp: review composite
    case "review_comp": {
      const job = await latestJob(run.id, ctx.page);
      if (!job || !["done", "error"].includes(job.status)) return false;
      if (job.status === "error") return handleJobError(ctx, pr, job);
      const comp = imageOut(job, /composite\.png$/i);
      if (!comp) return handleJobError(ctx, pr, { ...job, result: { outputs: [], error: "no composite output" } });
      pr = await setStep(pr, { current_comp_path: comp });
      const pc = pageConfig(ctx.page);
      const { output: o } = await callClaude({
        tool: "review_image", runId: run.id, page: ctx.page, model: run.claude_model, refs: refs(c),
        images: [{ label: "Original page:", path: pc.original }, { label: "New composite:", path: comp }],
        text: `Review the composite for page ${ctx.page}: alignment and position vs the original boy, scale, white fringe, leftovers of the boy (curly brown hair, denim jacket, cargo trousers, blue shoes), objects that must stay in front (${pc.front_note}), contact shadows.\nEngineer's report: ${job.result?.text ?? "(none)"}\nIf you reject, put precise fix instructions for the engineer in revised_prompt_or_fix.`,
      });
      if (o.verdict === "accept") {
        await enqueue(ctx, "qc", { input_paths: [comp] });
        await setStep(pr, { step: "qc", attempt: 1 });
        return false;
      }
      const fixesUsed = pr.attempt - 1;
      if (fixesUsed < settings.limits.comp_fixes) {
        const fix = o.revised_prompt_or_fix?.trim() || o.problems.join("; ");
        const files = { original: pc.original, plate: pc.plate, child: pc.child, gen_input: pc.gen_input, gen: pr.current_gen_path!, composite: comp };
        await enqueue(ctx, "compfix", {
          input_paths: [files.original, files.plate, files.child, files.gen, files.composite],
          instructions: fixInstructions(pc, c, files, withNotes(fix, pr.notes)), model: "gpt-6.2-astra", effort: "high",
        });
        await setStep(pr, { attempt: pr.attempt + 1, notes: null });
        return false;
      }
      await needsHuman(ctx, pr, `composite rejected after ${fixesUsed} fixes: ${o.problems.join("; ")}`);
      return false;
    }

    // ------------------------------------------------ qc: QC report -> fixes -> final
    case "qc": {
      const job = await latestJob(run.id, ctx.page);
      if (!job || !["done", "error"].includes(job.status)) return false;
      if (job.status === "error") return handleJobError(ctx, pr, job);
      const txtPath = outputs(job).find((o) => /\.txt$/i.test(o.path))?.path ?? null;
      let report = job.result?.text ?? "";
      if (!report && txtPath) report = new TextDecoder().decode(await storage().download(txtPath));
      pr = await setStep(pr, { current_qc_path: txtPath });
      const { output } = await callClaude({
        tool: "qc_to_fixes", runId: run.id, page: ctx.page, model: run.claude_model, refs: [], images: [],
        text: `Convert this QC report for page ${ctx.page} into plain fix sentences for the final render. Ignore pure resolution/print-size notes. Rewrite hair/clothing details to match the new character.\n${characterText(c)}\n\nQC REPORT:\n${report}`,
      });
      await enqueueFinal(ctx, pr, output.fixes, [], { final_reruns: 0, fallbacks: 0 });
      await setStep(pr, { step: "final", attempt: 1, notes: null });
      return false;
    }

    // ------------------------------------------------ final / fallback: review the final
    case "final":
    case "fallback": {
      const job = await latestJob(run.id, ctx.page);
      if (!job || !["done", "error"].includes(job.status)) return false;
      if (job.status === "error") return handleJobError(ctx, pr, job);
      const fin = imageOut(job);
      if (!fin) return handleJobError(ctx, pr, { ...job, result: { outputs: [], error: "no image output" } });
      const m = meta(job) as { qc_fixes?: string[]; extra_fixes?: string[]; final_reruns?: number; fallbacks?: number };
      const counters = { final_reruns: m.final_reruns ?? 0, fallbacks: m.fallbacks ?? 0 };
      pr = await setStep(pr, { step: "review_final", current_final_path: fin });
      const pc = pageConfig(ctx.page);
      const { output: o } = await callClaude({
        tool: "review_final", runId: run.id, page: ctx.page, model: run.claude_model,
        refs: [...refs(c), ...brandRefs()],
        images: [{ label: "Composite (before the final pass):", path: pr.current_comp_path ?? pc.original }, { label: "Final render:", path: fin }],
        text: `Review the final render of page ${ctx.page}. Check: outfit matches the references; medals spelled exactly "Moo"/"Baa" (only on characters present); bear logos present on hat and vest if the bear is present; nothing moved vs the composite; the ${c.pronoun === "she" ? "girl" : "boy"} does not look pasted on. If the character reads too small, say "reads too small" in reason.\nScene: ${pc.scene}\n${characterText(c)}`,
      });
      if (o.verdict === "accept") {
        await setStep(pr, { step: "done", final_approved: true });
        await log(run.id, ctx.page, `Final accepted: ${o.reason}`);
        return false;
      }
      if (o.verdict === "pasted_on") {
        if (counters.fallbacks < settings.limits.fallbacks) {
          await enqueueFallback(ctx, pr, /too small/i.test(o.reason), { ...m, ...counters, fallbacks: counters.fallbacks + 1 });
          await setStep(pr, { step: "fallback", notes: null });
          return false;
        }
        await needsHuman(ctx, pr, `still looks pasted on after ${counters.fallbacks} fallbacks`);
        return false;
      }
      if (counters.final_reruns < settings.limits.final_reruns) {
        const extra = [...(m.extra_fixes ?? []), o.fix_sentence?.trim() || o.reason];
        await enqueueFinal(ctx, pr, m.qc_fixes ?? [], extra, { ...counters, final_reruns: counters.final_reruns + 1 });
        await setStep(pr, { step: "final", attempt: pr.attempt + 1, notes: null });
        return false;
      }
      await needsHuman(ctx, pr, `final still has a defect after ${counters.final_reruns} re-runs: ${o.reason}`);
      return false;
    }

    case "done":
    case "needs_human":
      return false;
  }
}

function stripRouting(body: Record<string, unknown>) {
  const { job_name, output_prefix, run_id, page, ...rest } = body;
  void job_name; void output_prefix; void run_id; void page;
  return rest;
}

/** Final pass: inputs [composite, ref_full, ref_outfit, ...6 brand refs] at 2048x1024. */
export async function enqueueFinal(
  ctx: Pick<Ctx, "run" | "page" | "character">, pr: PageRun, qcFixes: string[], extraFixes: string[],
  counters: { final_reruns: number; fallbacks: number },
) {
  const pc = pageConfig(ctx.page);
  const c = ctx.character;
  const comp = pr.current_comp_path ?? pc.original;
  const prompt = finalPrompt(pc, c, [...qcFixes, ...extraFixes], pr.notes);
  return enqueue(
    ctx, "final",
    { size: "2048x1024", input_paths: [comp, c.ref_full_path, c.ref_outfit_path, ...bookConfig().brand_refs], prompt },
    { qc_fixes: qcFixes, extra_fixes: extraFixes, ...counters },
  );
}

/** Fallback pass on the current final: inputs [final, ref_full, ref_outfit]. */
export async function enqueueFallback(
  ctx: Pick<Ctx, "run" | "page" | "character">, pr: PageRun, readsTooSmall: boolean, metaIn: Record<string, unknown>,
) {
  if (!pr.current_final_path) throw new Error("no final image to run the fallback on");
  const c = ctx.character;
  return enqueue(
    ctx, "fallback",
    { size: "2048x1024", input_paths: [pr.current_final_path, c.ref_full_path, c.ref_outfit_path], prompt: fallbackPrompt(c, readsTooSmall, pr.notes) },
    metaIn,
  );
}

export { log as logEvent, latestJob, meta as jobMeta };
