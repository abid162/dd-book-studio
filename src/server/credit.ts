/**
 * Credit hold: when the AI credit runs out, work waits instead of failing.
 *
 * All books share one balance, so on 18 Dec an empty balance sent 20 pages to needs_human one by one.
 * Now the first credit error opens one hold for the whole studio:
 *  - a Claude call that fails for credit throws CreditError; the page or build stays on its step,
 *  - an n8n job that fails for credit goes back to "queued" under the same name, so no try is used,
 *  - the dispatcher sends nothing except dd-store copies (no AI) and does not start Claude reviews.
 * Every few minutes checkCredit() tests whether credit is back and then releases everything by itself:
 *  - Claude: a tiny request that reserves as many tokens as a real one,
 *  - n8n (its key is separate): one held job is sent on its own as a trial.
 *
 * The state is one small JSON file in storage, so a restart keeps the hold. This process is the only writer.
 */
import { db } from "./db";
import { storage } from "./storage";
import { probeClaude } from "./claude";
import type { Job, JobKind } from "./types";

/** What ran out: Claude in the studio, dd-generate / dd-qc in n8n, or dd-code in n8n. */
export type CreditNeed = "claude" | "images" | "coder";
export interface CreditHold {
  since: string;
  needs: CreditNeed[];
  /** The provider's own message, shortened. */
  reason: string;
  checks: number;
  last_check_at: string | null;
  next_check_at: string;
  /** Held job sent on its own to test n8n's credit. */
  trial: string | null;
  /** Jobs already used as a trial, so one bad job cannot keep the hold open. */
  tried: string[];
}
interface CreditState {
  hold: CreditHold | null;
  claude_released_at: string | null;
  /** When the last hold ended completely. */
  released_at: string | null;
}

export const CREDIT_PATH = "pipeline-runs/credit.json";
const CHECK_AFTER_MIN = [1, 3, 5, 10];
/** A job that only ever says "Forbidden" (which can also be a content block) stops waiting after this many tries. */
const MAX_FORBIDDEN_WAITS = 24;
const FORBIDDEN_WINDOW_MS = 30 * 60_000;

export class CreditError extends Error {
  constructor(reason: string) { super(`Waiting for credit: ${reason}`); this.name = "CreditError"; }
}

// ---------------------------------------------------------------- recognising credit errors
const CREDIT_RE = /payment required|requires more credits|can only afford|insufficient[_ ](?:credits?|quota|funds|balance)|exceeded your current quota|credit balance is too low|(?:key|budget) limit exceeded|billing[_ ]hard[_ ]limit/i;
export const isCreditMessage = (text: string) => CREDIT_RE.test(text);
/** n8n's wording for any 403. OpenRouter answers 403 for a spent key limit, but also for a content block. */
const isForbidden = (text: string) => /\bforbidden\b/i.test(text);

export function isClaudeCreditError(err: unknown): boolean {
  const e = err as { status?: number; message?: string };
  return e?.status === 402 || (typeof e?.status === "number" && isCreditMessage(e.message ?? ""));
}

const NEED_OF: Partial<Record<JobKind, CreditNeed>> = { generate: "images", qc: "images", code: "coder" };
const workOf = (j: Job) => (j.run_id ? `${j.run_id}:${j.page}` : j.job_name.replace(/_v\d+$/, ""));

/** One "Forbidden" may be a content block. Two pieces of work in a row, with no success in between, is the account. */
async function othersForbiddenToo(job: Job): Promise<boolean> {
  const recent = (await db().listJobsFinishedSince(new Date(Date.now() - FORBIDDEN_WINDOW_MS).toISOString()))
    .filter((j) => NEED_OF[j.kind] === "images" && workOf(j) !== workOf(job));
  const lastOk = recent.reduce((t, j) => (j.status === "done" ? Math.max(t, Date.parse(j.finished_at!)) : t), 0);
  return recent.some((j) => {
    const err = j.result?.error ?? "";
    return j.status === "error" && (isForbidden(err) || isCreditMessage(err)) && Date.parse(j.finished_at!) > lastOk;
  });
}

// ---------------------------------------------------------------- state
let state: Promise<CreditState> | null = null;
let writes: Promise<unknown> = Promise.resolve();

async function read(): Promise<CreditState> {
  try {
    if (await storage().exists(CREDIT_PATH)) return JSON.parse(new TextDecoder().decode(await storage().download(CREDIT_PATH)));
  } catch (err) { console.warn("credit: could not read the saved hold:", (err as Error).message); }
  return { hold: null, claude_released_at: null, released_at: null };
}
const load = () => (state ??= read());

/** Memory is what counts while the process runs; the file is only for restarts, so a failed write is not fatal. */
async function persist(s: CreditState) {
  const bytes = new TextEncoder().encode(JSON.stringify(s, null, 2));
  const w = writes.then(() => storage().upload(CREDIT_PATH, bytes, "application/json"))
    .catch((err) => console.error("credit: could not save the hold:", (err as Error).message));
  writes = w;
  await w;
}

export async function creditHold(): Promise<CreditHold | null> { return (await load()).hold; }
export async function claudeReleasedAt(): Promise<number> { return Date.parse((await load()).claude_released_at ?? "") || 0; }
export const blocksClaude = (h: CreditHold | null) => !!h?.needs.includes("claude");
/** dd-store copies need no AI, so they always go out. */
export const maySend = (j: Job, h: CreditHold | null) => !h || j.kind === "store" || j.job_name === h.trial;

const minutesFromNow = (m: number) => new Date(Date.now() + m * 60_000).toISOString();
function scheduleNext(h: CreditHold) {
  h.checks++;
  h.last_check_at = new Date().toISOString();
  h.next_check_at = minutesFromNow(CHECK_AFTER_MIN[Math.min(h.checks, CHECK_AFTER_MIN.length - 1)]);
}

/** Tell every running book, so its log shows why it stopped and when it went on. */
async function announce(message: string) {
  console.log(new Date().toISOString(), "credit:", message);
  try {
    for (const r of await db().listRuns())
      if (r.status === "running") await db().insertLog({ run_id: r.id, page: null, role: "system", message, input_tokens: null, output_tokens: null, cache_read_tokens: null, cost_usd: null });
  } catch (err) { console.error("credit: could not log:", (err as Error).message); }
}

export async function openHold(need: CreditNeed, rawReason: string): Promise<void> {
  const s = await load();
  const reason = rawReason.replace(/\s+/g, " ").trim().slice(0, 300);
  if (s.hold) {
    if (s.hold.needs.includes(need)) return;
    s.hold.needs.push(need);
    await persist(s);
    return;
  }
  s.hold = { since: new Date().toISOString(), needs: [need], reason, checks: 0, last_check_at: null, next_check_at: minutesFromNow(CHECK_AFTER_MIN[0]), trial: null, tried: [] };
  await persist(s);
  await announce(`Out of credit, so the book is paused. It carries on by itself after a top-up. (${reason})`);
}

// ---------------------------------------------------------------- held jobs
/**
 * Call this first for any errored job. If credit was the reason, the job goes back to the queue under
 * the same name (no try used), the hold opens, and this returns true.
 */
export async function holdJobForCredit(job: Job): Promise<boolean> {
  const need = NEED_OF[job.kind];
  const err = job.result?.error ?? "";
  if (!need || job.status !== "error" || /^(send failed|timeout|cancelled)/.test(err)) return false;
  const s = await load();
  const meta = ((job.payload as Record<string, unknown>)._meta ?? {}) as Record<string, unknown>;
  const waits = Number(meta.forbidden_waits ?? 0);
  const certain = isCreditMessage(err);
  if (!certain) {
    if (need !== "images" || !isForbidden(err) || waits >= MAX_FORBIDDEN_WAITS) return false;
    if (!s.hold && !(await othersForbiddenToo(job))) return false;
  }
  // failed before the last hold ended but only looked at now: send it again without pausing everything
  const stale = !s.hold && !!s.released_at && !!job.finished_at && Date.parse(job.finished_at) <= Date.parse(s.released_at);
  if (!stale) await openHold(need, err);
  const h = s.hold;
  if (h?.trial === job.job_name) {
    h.trial = null;
    h.tried.push(job.job_name);
    scheduleNext(h);
    await persist(s);
  }
  await db().updateJob(job.id, {
    status: "queued", result: null, sent_at: null, finished_at: null,
    ...(certain ? {} : { payload: { ...job.payload, _meta: { ...meta, forbidden_waits: waits + 1 } } }),
  });
  return true;
}

// ---------------------------------------------------------------- is credit back?
let checking: Promise<void> | null = null;

/** Called by the dispatcher every minute, and by "Check now" (force = do not wait for the next check time). */
export function checkCredit(opts: { force?: boolean } = {}): Promise<void> {
  checking ??= check(!!opts.force).finally(() => { checking = null; });
  return checking;
}

async function check(force: boolean): Promise<void> {
  const s = await load();
  const h = s.hold;
  if (!h) return;
  const met = (need: CreditNeed) => { h.needs = h.needs.filter((n) => n !== need); };
  const runs = new Map((await db().listRuns()).map((r) => [r.id, r.status]));
  const canGo = (j: Job) => !j.run_id || runs.get(j.run_id) === "running";

  if (h.trial) {
    const j = await db().getJobByName(h.trial);
    if (j && (j.status === "sent" || j.status === "running" || (j.status === "queued" && canGo(j)))) return;
    if (j?.status === "error" && (await holdJobForCredit(j))) return;
    const err = j?.result?.error ?? "";
    h.trial = null;
    if (j?.status === "error" && /^(send failed|timeout)/.test(err)) {
      // n8n itself did not answer: that says nothing about credit
      h.tried.push(j.job_name);
      scheduleNext(h);
      return persist(s);
    }
    if (j && (j.status === "done" || (j.status === "error" && !/^cancelled/.test(err)))) met(NEED_OF[j.kind]!);
  } else if (!force && Date.now() < Date.parse(h.next_check_at)) return;

  if (h.needs.includes("claude")) {
    const r = await probeClaude();
    if (!r.ok) {
      scheduleNext(h);
      return persist(s);
    }
    met("claude");
    s.claude_released_at = new Date().toISOString();
  }

  while (h.needs.length) {
    const need = h.needs[0];
    const queued = (await db().listJobsByStatus(["queued"])).filter((j) => NEED_OF[j.kind] === need && canGo(j));
    if (!queued.length) { met(need); continue; } // nothing left to test with; the next failure opens a new hold
    let next = queued.find((j) => !h.tried.includes(j.job_name));
    if (!next) { h.tried = []; next = queued[0]; }
    h.trial = next.job_name;
    h.last_check_at = new Date().toISOString();
    return persist(s);
  }

  s.hold = null;
  s.released_at = new Date().toISOString();
  await persist(s);
  await announce("Credit is back, so the book carries on.");
}
