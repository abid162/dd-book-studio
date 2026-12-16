/**
 * n8n contract (§5). Every call returns immediately with { accepted, job_name };
 * n8n later updates the jobs row (status + result). The app never waits on a job over HTTP.
 */
import { env } from "./env";
import type { Job, JobKind } from "./types";
import { mockN8nAccept } from "./mocks/n8n-mock";

export const N8N_PATHS: Record<JobKind, string> = {
  generate: "dd-generate",
  code: "dd-code",
  qc: "dd-qc",
  store: "dd-store",
};

/** Timeouts for jobs stuck in sent/running (§5). */
export const JOB_TIMEOUT_MS: Record<JobKind, number> = {
  code: 15 * 60_000,
  generate: 5 * 60_000,
  qc: 5 * 60_000,
  store: 5 * 60_000,
};

export function n8nBody(job: Pick<Job, "job_name" | "payload">) {
  return { ...job.payload, job_name: job.job_name };
}

export async function sendToN8n(job: Job): Promise<void> {
  const e = env();
  if (e.MOCK_MODE) {
    mockN8nAccept(job);
    return;
  }
  if (!e.N8N_BASE_URL) throw new Error("N8N_BASE_URL not set");
  const res = await fetch(`${e.N8N_BASE_URL}/${N8N_PATHS[job.kind]}`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-DD-Secret": e.N8N_WEBHOOK_SECRET },
    body: JSON.stringify(n8nBody(job)),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`n8n ${N8N_PATHS[job.kind]} HTTP ${res.status}: ${text.slice(0, 300)}`);
  let body: { accepted?: boolean } = {};
  try { body = JSON.parse(text); } catch { /* tolerate */ }
  if (body.accepted === false) throw new Error(`n8n did not accept ${job.job_name}: ${text.slice(0, 300)}`);
}
