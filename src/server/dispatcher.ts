/**
 * Queue dispatcher (§5.1). Called every minute by the scheduled function (and, in MOCK_MODE,
 * by the mock-tick endpoint the UI polls).
 */
import { db } from "./db";
import { env } from "./env";
import { JOB_TIMEOUT_MS, sendToN8n } from "./n8n";
import { getSettings } from "./settings";
import { ACTION_STEPS, WAITING_STEPS, isAdvancing, publicPayload } from "./state-machine";
import { triggerAdvance } from "./trigger";
import { mockN8nTick } from "./mocks/n8n-mock";
import { advanceBuilds, purgeOldPhotos } from "./character-build";
import { blocksClaude, checkCredit, claudeReleasedAt, creditHold, maySend } from "./credit";
import type { Job } from "./types";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MAX_SENDS_PER_INVOCATION = 3;
/** Re-kick pages that look stuck (e.g. a background function died) after this long. */
const RECOVER_MS = 5 * 60_000;

export interface DispatchReport { timedOut: string[]; sent: string[]; advanced: string[]; mockFinished: number; builds?: string[]; photosPurged?: number }

export async function dispatch(opts: { allowSleep?: boolean; budgetMs?: number } = {}): Promise<DispatchReport> {
  const started = Date.now();
  const budget = opts.budgetMs ?? 25_000;
  const report: DispatchReport = { timedOut: [], sent: [], advanced: [], mockFinished: 0 };
  if (env().MOCK_MODE) report.mockFinished = await mockN8nTick();
  const settings = await getSettings();

  // 1. time out stuck jobs
  for (const j of await db().listJobsByStatus(["sent", "running"])) {
    if (j.sent_at && Date.now() - Date.parse(j.sent_at) > JOB_TIMEOUT_MS[j.kind]) {
      await db().updateJob(j.id, { status: "error", result: { outputs: [], error: `timeout: no result after ${JOB_TIMEOUT_MS[j.kind] / 60000} min` }, finished_at: new Date().toISOString() });
      report.timedOut.push(j.job_name);
    }
  }

  // 1b. dd-store jobs (character refs) have no page state machine: retry an error once here
  const allErrors = await db().listJobsByStatus(["error"]);
  for (const j of allErrors.filter((x) => x.kind === "store")) {
    const m = ((j.payload as Record<string, unknown>)._meta ?? {}) as Record<string, unknown>;
    if (m.retry_of) continue;
    const base = j.job_name.replace(/_v\d+$/, "_v");
    const v = (await db().countJobsWithPrefix(base)) + 1;
    if (await db().getJobByName(`${base}${v - 1}`).then((k) => k && k.id !== j.id)) continue; // a newer one exists
    const { _meta, ...rest } = j.payload as Record<string, unknown>;
    void _meta;
    await db().insertJob({ run_id: null, page: null, kind: "store", job_name: `${base}${v}`, payload: { ...rest, job_name: `${base}${v}`, _meta: { retry_of: j.job_name } } });
  }

  // 1c. out of credit? see whether it is back; until then only dd-store jobs and one trial job go out
  try { await checkCredit(); } catch (err) { console.error("credit check:", (err as Error).message); }

  // 2. send queued jobs, respecting MAX_PARALLEL_JOBS and JOB_SPACING_SECONDS
  const runCache = new Map<string, string>();
  const runStatus = async (id: string | null) => {
    if (!id) return "running";
    if (!runCache.has(id)) runCache.set(id, (await db().getRun(id))?.status ?? "missing");
    return runCache.get(id)!;
  };
  while (report.sent.length < MAX_SENDS_PER_INVOCATION) {
    const active = (await db().listJobsByStatus(["sent", "running"])).length;
    if (active >= settings.max_parallel_jobs) break;
    let next: Job | undefined;
    const hold = await creditHold();
    for (const j of await db().listJobsByStatus(["queued"])) {
      if (maySend(j, hold) && (await runStatus(j.run_id)) === "running") { next = j; break; }
    }
    if (!next) break;
    const last = await db().lastSentAt();
    const wait = last ? settings.job_spacing_seconds * 1000 - (Date.now() - Date.parse(last)) : 0;
    if (wait > 0) {
      if (!opts.allowSleep || Date.now() - started + wait > budget) break;
      await sleep(wait);
    }
    try {
      await sendToN8n({ ...next, payload: publicPayload(next) });
      await db().updateJob(next.id, { status: "sent", sent_at: new Date().toISOString() });
    } catch (err) {
      // record the send time too, so spacing still applies after a failed send
      await db().updateJob(next.id, { status: "error", sent_at: new Date().toISOString(), finished_at: new Date().toISOString(), result: { outputs: [], error: `send failed: ${(err as Error).message}` } });
    }
    report.sent.push(next.job_name);
  }

  // 3. advance pages whose newest job finished (plus recovery of action / stale review steps).
  //    Every step needs Claude, so nothing advances while Claude has no credit.
  const releasedAt = await claudeReleasedAt();
  const runs = blocksClaude(await creditHold()) ? [] : await db().listRuns();
  for (const run of runs.filter((r) => r.status === "running")) {
    const jobs = await db().listJobsByRun(run.id);
    const newest = new Map<number, Job>();
    for (const j of jobs) if (j.page !== null) newest.set(j.page, j);
    for (const pr of await db().listPageRuns(run.id)) {
      const j = newest.get(pr.page);
      const age = Date.now() - Date.parse(pr.updated_at);
      // held for credit: carry on now rather than after the recovery time
      const recover = age > RECOVER_MS || (Date.parse(pr.updated_at) <= releasedAt && !isAdvancing(run.id, pr.page));
      let finished = j?.finished_at ?? null;
      if (j && (j.status === "done" || j.status === "error") && !finished) {
        // n8n did not set finished_at: stamp it the first time we see the result
        finished = new Date().toISOString();
        await db().updateJob(j.id, { finished_at: finished });
      }
      // a page is "unprocessed" if its newest job finished after the page row last changed
      const waiting =
        (WAITING_STEPS as readonly string[]).includes(pr.step) && !!j && (j.status === "done" || j.status === "error") &&
        (Date.parse(finished!) >= Date.parse(pr.updated_at) || recover);
      const action = (ACTION_STEPS as readonly string[]).includes(pr.step) && recover;
      const staleReview = (pr.step === "review_gen" || pr.step === "review_final") && age > 10 * 60_000;
      if (waiting || action || staleReview) {
        report.advanced.push(`${run.id.slice(0, 6)}:p${pr.page}`);
        await triggerAdvance(run.id, pr.page);
      }
    }
  }

  // 4. characters being built from a photo, and the photo retention rule
  try {
    report.builds = await advanceBuilds();
    report.photosPurged = await purgeOldPhotos();
  } catch (err) {
    console.error("character builds:", (err as Error).message);
  }
  return report;
}
