/**
 * Runs advance() for a page. On Netlify this invokes the advance-background function
 * (up to 15 min) so Claude calls never hit the 30 s limit of normal/scheduled functions.
 * Self-hosted, the Node server answers the same path and runs it in the background.
 * Locally (no site URL, or ADVANCE_INLINE=true) it runs inline.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "./env";
import { advance } from "./state-machine";

export function internalSig(body: string) {
  return createHmac("sha256", env().SESSION_SECRET || "dev-secret").update(`advance:${body}`).digest("hex");
}
export function verifyInternalSig(body: string, sig: string | null) {
  if (!sig) return false;
  const a = Buffer.from(internalSig(body));
  const b = Buffer.from(sig);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function triggerAdvance(runId: string, page: number): Promise<void> {
  const e = env();
  if (e.ADVANCE_INLINE || !e.INTERNAL_URL) {
    try { await advance(runId, page); } catch (err) { console.error("advance failed", runId, page, err); }
    return;
  }
  const body = JSON.stringify({ run_id: runId, page });
  try {
    const res = await fetch(`${e.INTERNAL_URL}/.netlify/functions/advance-background`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-dd-internal": internalSig(body) },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
  } catch (err) {
    console.error("could not invoke advance-background, running inline:", (err as Error).message);
    try { await advance(runId, page); } catch (e2) { console.error("advance failed", e2); }
  }
}
