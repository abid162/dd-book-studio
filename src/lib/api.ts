/** The browser only talks to /.netlify/functions/*. No secrets here. */
export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const BASE = "/.netlify/functions";

export async function api<T = any>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, ...rest } = init;
  const res = await fetch(`${BASE}/${path}`, {
    credentials: "same-origin",
    ...rest,
    method: rest.method ?? (json !== undefined ? "POST" : "GET"),
    headers: { ...(json !== undefined ? { "content-type": "application/json" } : {}), ...(rest.headers ?? {}) },
    body: json !== undefined ? JSON.stringify(json) : rest.body,
  });
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { error: text }; }
  if (res.status === 401 && path !== "auth-login" && path !== "auth-check") {
    window.dispatchEvent(new Event("dd:unauthorized"));
  }
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `HTTP ${res.status}`);
  return data as T;
}

export async function uploadTo(signed: { url: string; method: "PUT"; headers: Record<string, string> }, file: Blob) {
  const res = await fetch(signed.url, { method: signed.method, headers: { "content-type": file.type || "application/octet-stream", ...signed.headers }, body: file });
  if (!res.ok) throw new ApiError(res.status, `Upload failed (HTTP ${res.status})`);
}

export type PageStep = "pending" | "generate" | "review_gen" | "composite" | "review_comp" | "qc" | "final" | "review_final" | "fallback" | "done" | "needs_human";

export interface PageView {
  id: string; run_id: string; page: number; step: PageStep; attempt: number;
  current_gen_path: string | null; current_comp_path: string | null; current_qc_path: string | null; current_final_path: string | null;
  final_approved: boolean; notes: string | null; updated_at: string; original_path: string | null;
  urls: { original: string | null; gen: string | null; comp: string | null; final: string | null };
  qc_report: string | null; last_verdict: { message: string; at: string } | null; cost_usd: number; jobs: number;
  latest_job: JobView | null;
}
export interface JobView { id: string; job_name: string; kind: string; page: number | null; status: string; created_at: string; sent_at: string | null; finished_at: string | null; error: string | null }
export interface RunDetail {
  run: { id: string; name: string; status: string; claude_model: string; pages: number[]; cost_usd: number; created_at: string; character_id: string };
  character: { display_name: string; slug: string; description: string; pronoun: string } | null;
  pages: PageView[]; active_jobs: JobView[]; unchanged_pages: number[];
}

export const fmtUsd = (n: number) => `$${(n ?? 0).toFixed(n < 1 ? 4 : 2)}`;
export const age = (iso: string | null) => {
  if (!iso) return "-";
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};
