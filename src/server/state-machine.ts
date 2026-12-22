/**
 * Deterministic per-page state machine (§6). advance(runId, page) performs transitions for one
 * page; Claude is only called at decision points, each as a short independent call.
 *
 * No step waits for a person: when a stage runs out of tries, the page restarts with a fresh
 * prompt that remembers what failed (limits.page_cycles), and after that carries on with its
 * latest result. Only repeated n8n job errors stop a page (needs_human). When the AI credit runs out,
 * pages keep their step and wait for the top-up (credit.ts).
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
  compositeInstructions, coverPrompt, fallbackPrompt, finalPrompt, fixInstructions, generatePrompt, isRequestRefused, NEUTRAL_NOTES_RULE, shortenForRetry, toAscii, withNotes,
} from "./prompts";
import { decodeImage, encodePng } from "./image";
import { describeLock, lockBackground, type LockStats } from "./lock";
import { boxesInGenInput, boxMask, mergeBoxes, pageTextBoxes, textAreaClause } from "./textBoxes";
import { ensureFrontMask, ensurePageLayers } from "./layers";
import { CreditError, holdJobForCredit } from "./credit";
import { COVER_PAGE, type Character, type Job, type JobKind, type PageRun, type Run } from "./types";

export const WAITING_STEPS = ["generate", "review_comp", "qc", "final", "fallback"] as const;
export const ACTION_STEPS = ["pending", "composite"] as const;
const STALE_REVIEW_MS = 10 * 60_000;
/** Times per page a refused dd-code job is swapped for the plain template. */
const REFUSAL_LIMIT = 3;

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
  // carry the page's memory (cycle, earlier failures, must-keep checklist) from job to job
  if (!meta.mem) {
    const prev = await latestJob(ctx.run.id, ctx.page);
    const prevMem = prev ? (((prev.payload as Record<string, unknown>)._meta ?? {}) as Record<string, unknown>).mem : undefined;
    if (prevMem) meta = { ...meta, mem: prevMem };
  }
  // n8n's dd-code request fails with a 400 on non-ASCII text
  if (TAG_KIND[tag] === "code" && typeof body.instructions === "string") body = { ...body, instructions: toAscii(body.instructions) };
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

// ---------------------------------------------------------------- page memory
/** What a page has learned so far; carried in every job's _meta.mem so retries don't repeat mistakes. */
export interface PageMemory { cycle: number; history: string[]; must_keep: string[] }
const FRESH: PageMemory = { cycle: 1, history: [], must_keep: [] };

function memOf(job: Job | null): PageMemory {
  const m = job ? (meta(job).mem as Partial<PageMemory> | undefined) : undefined;
  return { cycle: m?.cycle ?? 1, history: m?.history ?? [], must_keep: m?.must_keep ?? [] };
}
function remember(mem: PageMemory, entry: string): PageMemory {
  return { ...mem, history: [...mem.history, entry.replace(/\s+/g, " ").trim()].slice(-12) };
}
function memoryText(mem: PageMemory) {
  return [
    mem.must_keep.length ? `MUST-KEEP CHECKLIST (from the original page; each must be present, whole and inside the frame):\n${mem.must_keep.map((m) => `- ${m}`).join("\n")}` : "",
    mem.history.length ? `EARLIER ATTEMPTS ON THIS PAGE FAILED FOR THESE REASONS (do not repeat them):\n${mem.history.map((m) => `- ${m}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
}

async function needsHuman(ctx: Ctx, pr: PageRun, reason: string) {
  await log(ctx.run.id, ctx.page, `Needs human: ${reason}`);
  return setStep(pr, { step: "needs_human" });
}

/** Re-send an errored job with a new name (_v<n+1>), up to limits.job_retries times; dd-code retries drop the self-check paragraph. */
async function handleJobError(ctx: Ctx, pr: PageRun, job: Job) {
  const m = meta(job);
  const err = job.result?.error ?? "unknown error";
  if (await holdJobForCredit(job)) {
    await log(ctx.run.id, ctx.page, `Job ${job.job_name} stopped because the credit ran out (${err}). It is back in the queue and goes out again once there is credit; no try was used.`);
    return false;
  }
  // OpenAI refused the coder request (bare 400): Claude's notes or fix list tripped its filter. Re-composite
  // from the plain template (no notes, no fix list), which OpenAI accepts. Checked before the retry limit so a
  // refusal never ends in needs_human; bounded by REFUSAL_LIMIT per page, and never repeats a plain job.
  const refusals = Number(m.refusals ?? 0);
  if (job.kind === "code" && isRequestRefused(err) && ctx.page !== COVER_PAGE && pr.current_gen_path && !m.plain_template && refusals < REFUSAL_LIMIT) {
    const pc = pageConfig(ctx.page);
    const files = { original: pc.original, plate: pc.plate, child: pc.child, gen_input: pc.gen_input, gen: pr.current_gen_path };
    await log(ctx.run.id, ctx.page, `Job ${job.job_name} was refused by OpenAI (generic 400, likely its filter on the notes); re-compositing from the template without notes (${refusals + 1}/${REFUSAL_LIMIT}).`);
    await enqueue(ctx, "comp", {
      input_paths: [files.original, files.plate, files.child, files.gen_input, files.gen],
      instructions: compositeInstructions(pc, ctx.character, files, ""), model: "gpt-6.2-astra", effort: "high",
    }, { mem: m.mem, retry_of: job.job_name, refusals: refusals + 1, plain_template: true });
    await setStep(pr, { step: "review_comp" });
    return false;
  }
  const retries = Number(m.retries ?? (m.retry_of ? 1 : 0));
  if (retries >= ctx.settings.limits.job_retries) {
    await needsHuman(ctx, pr, `job ${job.job_name} failed ${retries + 1} times in n8n (${err}); this is a connection or service problem, not an art problem`);
    return false;
  }
  const tag = parseTag(job.job_name)!;
  const body = publicPayload(job);
  delete body.job_name; delete body.output_prefix; delete body.run_id; delete body.page;
  if (job.kind === "code" && typeof body.instructions === "string") body.instructions = shortenForRetry(body.instructions);
  await log(ctx.run.id, ctx.page, `Job ${job.job_name} failed (${err}); retrying (${retries + 1}/${ctx.settings.limits.job_retries}).`);
  await enqueue(ctx, tag, body, { ...m, retry_of: job.job_name, retries: retries + 1 });
  await setStep(pr, {});
  return false;
}

const advancing = new Set<string>();
/** Is this process working on the page right now? */
export const isAdvancing = (runId: string, page: number) => advancing.has(`${runId}:${page}`);

export async function advance(runId: string, page: number): Promise<void> {
  const key = `${runId}:${page}`;
  const outer = !advancing.has(key);
  advancing.add(key);
  try { await advancePage(runId, page); } finally { if (outer) advancing.delete(key); }
}

async function advancePage(runId: string, page: number): Promise<void> {
  const run = await db().getRun(runId);
  if (!run || run.status !== "running") return;
  if (!run.character_id) throw new Error("run has no character");
  const character = await db().getCharacter(run.character_id);
  if (!character) throw new Error("character not found");
  const ctx: Ctx = { run, character, settings: await getSettings(), page };

  let from: PageRun["step"] | null = null;
  try {
    for (let i = 0; i < 6; i++) {
      const pr = await db().getPageRun(runId, page);
      if (!pr) return;
      // claim the row (optimistic lock); if someone else changed it meanwhile, stop.
      const claimed = await db().updatePageRun(pr.id, {}, pr.updated_at);
      if (!claimed) return;
      from = claimed.step;
      const more = await step(ctx, claimed);
      if (!more) break;
    }
  } catch (err) {
    const pr = await db().getPageRun(runId, page);
    if (err instanceof CreditError) {
      // nothing was queued yet: go back to the step the page came from, so it runs again after the top-up
      if (pr && from && (pr.step === "review_gen" || pr.step === "review_final")) await db().updatePageRun(pr.id, { step: from });
      await log(runId, page, `${err.message}. The page stays at ${from} and carries on by itself.`);
      return;
    }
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

/**
 * Start (or restart) a page: Claude looks at the full original page and the old layer, writes the
 * pose detail and a must-keep checklist, and the generate job is queued.
 */
async function startGenerate(ctx: Ctx, pr: PageRun, mem: PageMemory) {
  const { run, character: c } = ctx;
  if (ctx.page === COVER_PAGE) {
    const cover = bookConfig().cover;
    const lessons = mem.history.length ? ` Avoid these earlier problems: ${mem.history.join("; ")}.` : "";
    const prompt = coverPrompt(c, cover.pose, pr.notes) + lessons;
    await enqueue(ctx, "cover", { size: "1024x1024", input_paths: [cover.image, c.ref_full_path, c.ref_outfit_path, ...bookConfig().brand_refs], prompt }, { mem });
    await setStep(pr, { step: "generate", attempt: 1, notes: null });
    return;
  }
  const pc = pageConfig(ctx.page);
  const textClause = textAreaClause(boxesInGenInput(ctx.page, await pageTextBoxes(ctx.page)));
  const { output } = await callClaude({
    tool: "write_generate_prompt", runId: run.id, page: ctx.page, model: run.claude_model,
    refs: refs(c),
    images: [
      { label: "Image A (the ORIGINAL full page, for scene, light, scale and every object the boy holds or touches):", path: pc.original },
      { label: "Image 1 (gen_input: the original boy's layer on white; this is what the image model receives):", path: pc.gen_input },
    ],
    text: [
      `Page ${ctx.page}. Write the pose detail for the generate prompt. Look at the original page closely and name every object the boy holds or touches, and where it sits in the frame (for example a balloon above his hand, fully inside the frame).`,
      `Pose: ${pc.pose}`,
      `Scene: ${pc.scene}`,
      `Original: ${pc.orig_desc}`,
      characterText(c),
      pr.notes ? `Human notes: ${pr.notes}` : "",
      textClause ? `Story text (live text printed over the art, not visible in these images):${textClause} Say this in the pose detail too, e.g. a hair bun or raised hand must stay below that line.` : "",
      mem.cycle > 1 ? `This is restart ${mem.cycle} of this page. Write a prompt that avoids every earlier failure below.` : "",
      memoryText(mem),
    ].filter(Boolean).join("\n"),
  });
  const mustKeep = output.must_keep.length ? output.must_keep : mem.must_keep;
  const memNext: PageMemory = { ...mem, must_keep: mustKeep };
  const keepClause = mustKeep.length ? ` Keep all of these exactly as in image 1, whole and inside the frame: ${mustKeep.join("; ")}.` : "";
  const prompt = generatePrompt(pc, c, output.prompt, pr.notes) + keepClause + textClause;
  await enqueue(ctx, "gen", { size: pc.map.size, input_paths: [pc.gen_input, c.ref_full_path, c.ref_outfit_path], prompt }, { mem: memNext });
  await setStep(pr, { step: "generate", attempt: 1, notes: null });
}

/**
 * Limits for this stage are used up. Restart the page from a fresh generate prompt that knows what
 * failed, or, once page_cycles are used up, carry on with what we have so the page still finishes.
 * Returns true when a restart was queued.
 */
async function restartPage(ctx: Ctx, pr: PageRun, mem: PageMemory, reason: string): Promise<boolean> {
  const cycles = ctx.settings.limits.page_cycles;
  if (mem.cycle >= cycles) return false;
  const next = remember({ ...mem, cycle: mem.cycle + 1 }, reason);
  await log(ctx.run.id, ctx.page, `Restarting page (round ${next.cycle} of ${cycles}): ${reason}`);
  await startGenerate(ctx, { ...pr, notes: pr.notes }, next);
  return true;
}

async function step(ctx: Ctx, pr: PageRun): Promise<boolean> {
  const { run, character: c, settings } = ctx;
  const isCover = ctx.page === COVER_PAGE;

  switch (pr.step) {
    // ------------------------------------------------ pending: write generate prompt
    case "pending": {
      // a reset page (no generated image yet) starts with a clean memory; a human retry keeps it
      const mem = pr.current_gen_path ? memOf(await latestJob(run.id, ctx.page)) : FRESH;
      if (!isCover && pageConfig(ctx.page).layers === "open") {
        const t = Date.now();
        const meta = await ensurePageLayers(ctx.page);
        if (meta && Date.parse(meta.made_at) >= t) await log(run.id, ctx.page, `Made this page's layers with the open-source split (BiRefNet characters, LaMa background) in ${meta.seconds} s.`);
      }
      await startGenerate(ctx, pr, mem);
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
      const mem = memOf(job);

      // deterministic check first: the new character must stay out of the story text
      const textHit = isCover ? null : await textOverlapInGen(ctx.page, gen);
      if (textHit) await log(run.id, ctx.page, `Generated layer rejected without review: ${textHit}`);
      const review = textHit
        ? { output: { verdict: "reject" as const, problems: [textHit], revised_prompt_or_fix: undefined as string | undefined } }
        : isCover
        ? await callClaude({
            tool: "review_image", runId: run.id, page: ctx.page, model: run.claude_model, refs: refs(c),
            images: [{ label: "Original cover:", path: bookConfig().cover.image }, { label: "Generated cover:", path: gen }],
            text: `Review the generated cover. The child must be the new character in the same pose (${bookConfig().cover.pose}). The title's middle word must read exactly "${c.display_name.toUpperCase()}": check it letter by letter. "The Well" and "Built" unchanged, no other text. Every object and character on the original cover must still be there.\n${characterText(c)}\n${memoryText(mem)}\nCurrent prompt:\n${prevPrompt}\nIf you reject, put a complete revised prompt in revised_prompt_or_fix.`,
          })
        : await callClaude({
            tool: "review_image", runId: run.id, page: ctx.page, model: run.claude_model, refs: refs(c),
            images: [
              { label: "Image A (the ORIGINAL full page):", path: pageConfig(ctx.page).original },
              { label: "Image 1 (gen_input: the original layer):", path: pageConfig(ctx.page).gen_input },
              { label: "Generated replacement:", path: gen },
            ],
            text: [
              `Review the generated layer for page ${ctx.page}. Compare it with the original page and image 1, object by object.`,
              "Reject if anything the boy holds or touches in the original (or any other element of the layer) is missing, cut off by the frame edge, or changed. Also check: same pose, gaze, crop, size and camera as image 1; outfit exactly as the references; plain white background, nothing else.",
              `Expected pose: ${pageConfig(ctx.page).pose}`,
              characterText(c),
              memoryText(mem),
              `Current prompt:\n${prevPrompt}`,
              "If you reject, put a complete revised prompt in revised_prompt_or_fix that names each missing element explicitly.",
            ].filter(Boolean).join("\n"),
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
      const memNext = remember(mem, `generated layer rejected: ${o.problems.join("; ")}`);
      if (pr.attempt < settings.limits.generate_tries) {
        const revised = o.revised_prompt_or_fix?.trim() || `${prevPrompt} Fix: ${o.problems.join("; ")}.`;
        const keepClause = !isCover && mem.must_keep.length && !revised.includes(mem.must_keep[0]) ? ` Keep all of these exactly as in image 1, whole and inside the frame: ${mem.must_keep.join("; ")}.` : "";
        await enqueue(ctx, isCover ? "cover" : "gen", { ...stripRouting(publicPayload(job)), prompt: withNotes(revised + keepClause, pr.notes) }, { mem: memNext });
        await setStep(pr, { step: "generate", attempt: pr.attempt + 1, notes: null });
        return false;
      }
      if (await restartPage(ctx, pr, mem, `generated layer rejected ${pr.attempt} times: ${o.problems.join("; ")}`)) return false;
      // out of restarts: keep going with the latest layer so the page still finishes
      await log(run.id, ctx.page, `Out of restarts; continuing with the latest generated layer. Known issues: ${o.problems.join("; ")}`);
      if (isCover) {
        await setStep(pr, { step: "done", final_approved: true, current_final_path: gen });
        return false;
      }
      await setStep(pr, { step: "composite", attempt: 0 });
      return true;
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
      const mem = memOf(await latestJob(run.id, ctx.page));
      const files = { original: pc.original, plate: pc.plate, child: pc.child, gen_input: pc.gen_input, gen: pr.current_gen_path };
      const { output } = await callClaude({
        tool: "write_code_notes", runId: run.id, page: ctx.page, model: run.claude_model, refs: [],
        images: [{ label: "Original page:", path: pc.original }, { label: "Accepted generated layer:", path: pr.current_gen_path }],
        text: [
          `Page ${ctx.page} compositing. The template already covers cut-out, alignment, clean plate, front objects (${pc.front_note}), leftovers and contact shadows. Add only page-specific notes the engineer needs (or an empty string). Name any must-keep element the engineer has to protect or restore. ${NEUTRAL_NOTES_RULE}`,
          `Scene: ${pc.scene}`,
          `Original: ${pc.orig_desc}`,
          pr.notes ? `Human notes: ${pr.notes}` : "",
          memoryText(mem),
        ].filter(Boolean).join("\n"),
      });
      const extra = [output.extra_notes.trim(), pr.notes?.trim() ? `- Also: ${pr.notes.trim()}` : ""].filter(Boolean).join("\n");
      const instructions = compositeInstructions(pc, c, files, extra);
      await enqueue(ctx, "comp", {
        input_paths: [files.original, files.plate, files.child, files.gen_input, files.gen],
        instructions, model: "gpt-6.2-astra", effort: "high",
      }, { mem });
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
      const mem = memOf(job);
      const { output: o } = await callClaude({
        tool: "review_image", runId: run.id, page: ctx.page, model: run.claude_model, refs: refs(c),
        images: [
          { label: "Original page:", path: pc.original },
          { label: "Generated layer that was composited:", path: pr.current_gen_path ?? pc.gen_input },
          { label: "New composite:", path: comp },
        ],
        text: [
          `Review the composite for page ${ctx.page} against the original page, object by object. Anything from the original that is missing (for example a held balloon) is a reject.`,
          `Also check: alignment and position vs the original boy, scale, white fringe, leftovers of the boy (curly brown hair, denim jacket, cargo trousers, blue shoes), objects that must stay in front (${pc.front_note}), contact shadows.`,
          memoryText(mem),
          `Engineer's report: ${job.result?.text ?? "(none)"}`,
          "If you reject: when the fault is in the generated layer itself (an element missing or wrong in it), set send_back_to to 'generate' and put a complete revised generate prompt in revised_prompt_or_fix. Otherwise set send_back_to to 'composite' and put precise fix instructions for the engineer in revised_prompt_or_fix (the engineer can copy missing pixels from the original page). For fix instructions: " + NEUTRAL_NOTES_RULE,
        ].filter(Boolean).join("\n"),
      });
      if (o.verdict === "accept") {
        await enqueue(ctx, "qc", { input_paths: [comp] }, { mem });
        await setStep(pr, { step: "qc", attempt: 1 });
        return false;
      }
      const problems = o.problems.join("; ");
      const memNext = remember(mem, `composite rejected: ${problems}`);
      const fixesUsed = pr.attempt - 1;
      if (o.send_back_to === "generate" && await restartPage(ctx, pr, mem, `the generated layer itself is wrong: ${problems}`)) return false;
      if (fixesUsed < settings.limits.comp_fixes) {
        const fix = o.revised_prompt_or_fix?.trim() || problems;
        const files = { original: pc.original, plate: pc.plate, child: pc.child, gen_input: pc.gen_input, gen: pr.current_gen_path!, composite: comp };
        const earlier = mem.history.length ? ` Earlier attempts failed for: ${mem.history.join("; ")}. Do not repeat these.` : "";
        await enqueue(ctx, "compfix", {
          input_paths: [files.original, files.plate, files.child, files.gen, files.composite],
          instructions: fixInstructions(pc, c, files, withNotes(fix + earlier, pr.notes)), model: "gpt-6.2-astra", effort: "high",
        }, { mem: memNext });
        await setStep(pr, { attempt: pr.attempt + 1, notes: null });
        return false;
      }
      if (await restartPage(ctx, pr, mem, `composite rejected after ${fixesUsed} fixes: ${problems}`)) return false;
      await log(run.id, ctx.page, `Out of restarts; continuing with the latest composite. Known issues: ${problems}`);
      await enqueue(ctx, "qc", { input_paths: [comp] }, { mem: memNext });
      await setStep(pr, { step: "qc", attempt: 1 });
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
      const pc = pageConfig(ctx.page);
      const mem = memOf(job);
      const { output } = await callClaude({
        tool: "qc_to_fixes", runId: run.id, page: ctx.page, model: run.claude_model, refs: [],
        images: [
          { label: "Original page:", path: pc.original },
          ...(pr.current_comp_path ? [{ label: "Composite the QC report is about:", path: pr.current_comp_path }] : []),
        ],
        text: [
          `Convert this QC report for page ${ctx.page} into plain fix sentences for the final render. Ignore pure resolution/print-size notes. Rewrite hair/clothing details to match the new character.`,
          "Look at both images yourself too: add a fix sentence for anything from the original page that is missing or wrong in the composite, even if the QC report did not mention it.",
          characterText(c),
          memoryText(mem),
          `QC REPORT:\n${report}`,
        ].filter(Boolean).join("\n"),
      });
      await enqueueFinal(ctx, pr, output.fixes, [], { final_reruns: 0, fallbacks: 0 }, mem);
      await setStep(pr, { step: "final", attempt: 1, notes: null });
      return false;
    }

    // ------------------------------------------------ final / fallback: review the final
    case "final":
    case "fallback": {
      const job = await latestJob(run.id, ctx.page);
      if (!job || !["done", "error"].includes(job.status)) return false;
      if (job.status === "error") return handleJobError(ctx, pr, job);
      const rendered = imageOut(job);
      if (!rendered) return handleJobError(ctx, pr, { ...job, result: { outputs: [], error: "no image output" } });
      const m = meta(job) as { qc_fixes?: string[]; extra_fixes?: string[]; final_reruns?: number; fallbacks?: number };
      const counters = { final_reruns: m.final_reruns ?? 0, fallbacks: m.fallbacks ?? 0 };
      const mem = memOf(job);
      // The render redraws the whole page; put every pixel outside the swapped area back from the
      // original so clouds, trees and zoom never change behind the text.
      let fin = rendered;
      if (!isCover && pr.current_comp_path) {
        const locked = await lockFinal(ctx.page, pr.current_comp_path, rendered);
        fin = locked.path;
        await log(run.id, ctx.page, describeLock(locked.stats));
        if (!locked.stats.aligned && counters.final_reruns < settings.limits.final_reruns) {
          const extra = [...(m.extra_fixes ?? []), DRIFT_FIX];
          await enqueueFinal(ctx, { ...pr, current_final_path: fin }, m.qc_fixes ?? [], extra, { ...counters, final_reruns: counters.final_reruns + 1 }, remember(mem, "final render redrew the background (zoom/shift/new objects)"));
          await setStep(pr, { step: "final", attempt: pr.attempt + 1, notes: null, current_final_path: fin });
          return false;
        }
      }
      pr = await setStep(pr, { step: "review_final", current_final_path: fin });
      const pc = pageConfig(ctx.page);
      const { output: o } = await callClaude({
        tool: "review_final", runId: run.id, page: ctx.page, model: run.claude_model,
        refs: [...refs(c), ...brandRefs()],
        images: [
          { label: "ORIGINAL page:", path: pc.original },
          { label: "Composite (before the final pass):", path: pr.current_comp_path ?? pc.original },
          { label: "Final render:", path: fin },
        ],
        text: [
          `Review the final render of page ${ctx.page} against the original page, object by object. Anything from the original that is missing or changed (other than the swapped child) is a defect: name it in fix_sentence.`,
          isCover ? "" : "Everything outside the swapped character has already been copied back from the original page in code, so the background, clouds and text area are pixel-identical to the original; judge the character, its edges and how it sits in the scene.",
          `Check: outfit matches the references; medals spelled exactly "Moo"/"Baa" (only on characters present); bear logos present on hat and vest if the bear is present; nothing moved vs the composite; the ${c.pronoun === "she" ? "girl" : "boy"} does not look pasted on. If the character reads too small, say "reads too small" in reason.`,
          `Scene: ${pc.scene}`,
          characterText(c),
          memoryText(mem),
        ].filter(Boolean).join("\n"),
      });
      if (o.verdict === "accept") {
        await setStep(pr, { step: "done", final_approved: true });
        await log(run.id, ctx.page, `Final accepted: ${o.reason}`);
        return false;
      }
      const memNext = remember(mem, `final rejected (${o.verdict}): ${o.fix_sentence?.trim() || o.reason}`);
      if (o.verdict === "pasted_on" && counters.fallbacks < settings.limits.fallbacks) {
        await enqueueFallback(ctx, pr, /too small/i.test(o.reason), { ...m, ...counters, fallbacks: counters.fallbacks + 1, mem: memNext });
        await setStep(pr, { step: "fallback", notes: null });
        return false;
      }
      if (o.verdict === "defect" && counters.final_reruns < settings.limits.final_reruns) {
        const extra = [...(m.extra_fixes ?? []), o.fix_sentence?.trim() || o.reason];
        await enqueueFinal(ctx, pr, m.qc_fixes ?? [], extra, { ...counters, final_reruns: counters.final_reruns + 1 }, memNext);
        await setStep(pr, { step: "final", attempt: pr.attempt + 1, notes: null });
        return false;
      }
      if (await restartPage(ctx, pr, mem, `final still rejected after ${counters.final_reruns} re-runs and ${counters.fallbacks} fallbacks: ${o.fix_sentence?.trim() || o.reason}`)) return false;
      // out of restarts: the page finishes with its latest final so the book can still be assembled
      await setStep(pr, { step: "done", final_approved: true });
      await log(run.id, ctx.page, `Out of restarts; finished with the latest final. Known issue: ${o.reason}`);
      return false;
    }

    case "done":
    case "needs_human":
      return false;
  }
}

const DRIFT_FIX = "Keep the framing exactly as in image 1: same zoom, same position of every object, no new clouds, trees or objects, especially in the empty sky areas.";

/**
 * Background lock: rebuild the page from the original + composite + the aligned render (see lock.ts).
 * Writes <render>_locked.png and <render>_locked_masks.png next to the render.
 */
export async function lockFinal(page: number, compPath: string, renderPath: string): Promise<{ path: string; stats: LockStats }> {
  const pc = pageConfig(page);
  const st = storage();
  const load = async (p: string) => decodeImage(await st.download(p));
  const [original, plate, oldChild, comp, final] = await Promise.all([load(pc.original), load(pc.plate), load(pc.child), load(compPath), load(renderPath)]);
  const boxes = await pageTextBoxes(page);
  const textMask = boxes.length ? boxMask(boxes, original.width, original.height, pc.map.page_w, pc.map.page_h) : undefined;
  const res = lockBackground({ original, plate, oldChild, comp, final, textMask });
  const base = renderPath.replace(/\.(png|jpe?g|webp)$/i, "");
  const path = `${base}_locked.png`;
  await st.upload(path, encodePng(res.image), "image/png");
  await st.upload(maskPathFor(path)!, encodePng(res.masks), "image/png");
  if (pc.layers === "open") {
    // the PDF's front copy gets a cut-out of the finished page's characters (best effort: assembly retries)
    try { await ensureFrontMask(page, path); } catch (e) { console.error(`front mask for page ${page}: ${(e as Error).message}`); }
  }
  return { path, stats: res.stats };
}

/**
 * Does the generated layer reach into the story text? Checks non-white pixels of the generated
 * layer inside the text boxes (mapped into gen_input space). Returns a problem sentence or null.
 */
export async function textOverlapInGen(page: number, genPath: string): Promise<string | null> {
  const boxes = boxesInGenInput(page, await pageTextBoxes(page));
  if (!boxes.length) return null;
  const [gw, gh] = pageConfig(page).map.size.split("x").map(Number);
  const img = decodeImage(await storage().download(genPath));
  const sx = img.width / gw, sy = img.height / gh;
  let hit = 0, area = 0;
  for (const b of mergeBoxes(boxes)) {
    for (let y = Math.floor(b.y0 * sy); y < Math.min(img.height, Math.ceil(b.y1 * sy)); y++)
      for (let x = Math.floor(b.x0 * sx); x < Math.min(img.width, Math.ceil(b.x1 * sx)); x++) {
        const p = (y * img.width + x) * 4;
        area++;
        if (img.data[p + 3] > 128 && Math.min(img.data[p], img.data[p + 1], img.data[p + 2]) < 215) hit++;
      }
  }
  if (hit < Math.max(120, area * 0.004)) return null;
  return `the character reaches into the story text area (${hit} px inside it); the text is printed there, so hair, bun, hands and held objects must stay out of it.${textAreaClause(boxes)}`;
}

/** The mask image that belongs to a locked final (null for finals that were not locked). */
export function maskPathFor(finalPath: string): string | null {
  return /_locked\.png$/i.test(finalPath) ? finalPath.replace(/_locked\.png$/i, "_locked_masks.png") : null;
}

function stripRouting(body: Record<string, unknown>) {
  const { job_name, output_prefix, run_id, page, ...rest } = body;
  void job_name; void output_prefix; void run_id; void page;
  return rest;
}

/** Final pass: inputs [composite, ref_full, ref_outfit, ...6 brand refs] at 2048x1024. */
export async function enqueueFinal(
  ctx: Pick<Ctx, "run" | "page" | "character">, pr: PageRun, qcFixes: string[], extraFixes: string[],
  counters: { final_reruns: number; fallbacks: number }, mem?: PageMemory,
) {
  const pc = pageConfig(ctx.page);
  const c = ctx.character;
  const comp = pr.current_comp_path ?? pc.original;
  const prompt = finalPrompt(pc, c, [...qcFixes, ...extraFixes], pr.notes);
  return enqueue(
    ctx, "final",
    { size: "2048x1024", input_paths: [comp, c.ref_full_path, c.ref_outfit_path, ...bookConfig().brand_refs], prompt },
    { qc_fixes: qcFixes, extra_fixes: extraFixes, ...counters, ...(mem ? { mem } : {}) },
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
