import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, age, fmtUsd, type PageView, type RunDetail as RD } from "../lib/api";
import type { Manifest } from "../lib/assemble";
import { Badge, Collapsible, ErrorBox, Modal, Thumb } from "../components/ui";

export default function RunDetail({ mock }: { mock: boolean }) {
  const { id } = useParams();
  const qc = useQueryClient();
  const [tab, setTab] = useState<"pages" | "log">("pages");
  const [zoom, setZoom] = useState<{ url: string; label: string } | null>(null);
  const [assembling, setAssembling] = useState(false);
  const q = useQuery({ queryKey: ["run", id], queryFn: () => api<RD>(`runs?id=${id}`), refetchInterval: 5_000 });
  const running = q.data?.run.status === "running";

  // netlify dev does not fire scheduled functions: in MOCK_MODE, tick the dispatcher from the UI.
  useEffect(() => {
    if (!mock || !running) return;
    let stop = false;
    const tick = async () => {
      if (stop) return;
      try { await api("mock-tick", { method: "POST" }); } catch { /* ignore */ }
      qc.invalidateQueries({ queryKey: ["run", id] });
      if (!stop) setTimeout(tick, 4_000);
    };
    tick();
    return () => { stop = true; };
  }, [mock, running, id, qc]);

  const control = useMutation({
    mutationFn: (action: "start" | "pause" | "resume") => api<RD>("runs", { json: { id, action } }),
    onSuccess: (d) => qc.setQueryData(["run", id], d),
  });

  if (q.isLoading) return <p className="text-slate-500">Loading…</p>;
  if (!q.data) return <ErrorBox error={q.error} />;
  const { run, character, pages, active_jobs } = q.data;
  const approved = pages.filter((p) => p.final_approved).length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start gap-4">
        <div className="min-w-0 flex-1">
          <Link to="/runs" className="text-xs text-blue-700 hover:underline">← Runs</Link>
          <h1 className="flex items-center gap-2 text-xl font-semibold">{run.name} <Badge value={run.status} /></h1>
          <p className="text-sm text-slate-600">
            {character?.display_name} · {run.claude_model} · {approved}/{pages.length} pages approved · cost {fmtUsd(run.cost_usd)}
          </p>
        </div>
        <div className="flex gap-2">
          {run.status === "draft" && <button className="btn-primary" onClick={() => control.mutate("start")} disabled={control.isPending}>Start</button>}
          {run.status === "running" && <button className="btn" onClick={() => control.mutate("pause")} disabled={control.isPending}>Pause</button>}
          {["paused", "done", "failed"].includes(run.status) && <button className="btn" onClick={() => control.mutate("resume")} disabled={control.isPending}>Resume</button>}
          <button className="btn-primary" onClick={() => setAssembling(true)} disabled={!approved}>Assemble PDF</button>
        </div>
      </div>
      <ErrorBox error={control.error} />

      <div className="flex gap-1 border-b border-slate-200">
        {(["pages", "log"] as const).map((t) => (
          <button key={t} onClick={() => setTab(t)} className={`-mb-px border-b-2 px-3 py-1.5 text-sm ${tab === t ? "border-blue-600 font-medium text-blue-700" : "border-transparent text-slate-500"}`}>
            {t === "pages" ? "Pages" : "Agent log"}
          </button>
        ))}
      </div>

      {tab === "pages" ? (
        <div className="flex gap-4">
          <div className="grid min-w-0 flex-1 grid-cols-1 gap-3 md:grid-cols-2 2xl:grid-cols-3">
            {pages.map((p) => <PageCard key={p.id} p={p} runId={run.id} onZoom={setZoom} />)}
          </div>
          <aside className="w-72 shrink-0">
            <div className="card sticky top-4 p-3">
              <h3 className="mb-2 text-sm font-semibold">Live jobs ({active_jobs.length})</h3>
              {active_jobs.length === 0 && <p className="text-xs text-slate-500">No queued or running jobs.</p>}
              <ul className="space-y-1.5">
                {active_jobs.map((j) => (
                  <li key={j.id} className="flex items-center justify-between gap-2 text-xs">
                    <code className="truncate" title={j.job_name}>{j.job_name}</code>
                    <span className="flex shrink-0 items-center gap-1"><Badge value={j.status} /><span className="tabular-nums text-slate-500">{age(j.sent_at ?? j.created_at)}</span></span>
                  </li>
                ))}
              </ul>
            </div>
          </aside>
        </div>
      ) : (
        <AgentLog runId={run.id} pages={pages.map((p) => p.page)} />
      )}

      {zoom && <Modal title={zoom.label} onClose={() => setZoom(null)}><img src={zoom.url} className="w-full" /></Modal>}
      {assembling && <AssembleModal runId={run.id} onClose={() => setAssembling(false)} />}
    </div>
  );
}

function PageCard({ p, runId, onZoom }: { p: PageView; runId: string; onZoom: (z: { url: string; label: string }) => void }) {
  const qc = useQueryClient();
  const [notes, setNotes] = useState(p.notes ?? "");
  const [showNotes, setShowNotes] = useState(false);
  const act = useMutation({
    mutationFn: (action: string) => api("page-action", { json: { run_id: runId, page: p.page, action, notes: notes || undefined } }),
    onSuccess: () => { setShowNotes(false); setNotes(""); qc.invalidateQueries({ queryKey: ["run", runId] }); },
  });
  const zoom = (url: string | null, label: string) => url && onZoom({ url, label: `Page ${p.page}: ${label}` });
  const verdict = p.last_verdict?.message.replace(/^\[(\w+)\]\s*/, "$1: ") ?? null;
  return (
    <div className={`card p-3 ${p.step === "needs_human" ? "ring-2 ring-amber-300" : ""}`}>
      <div className="mb-2 flex items-center gap-2">
        <span className="font-semibold">{p.page === 1 ? "Cover" : `Page ${p.page}`}</span>
        <Badge value={p.step} />
        {p.attempt > 0 && <span className="text-xs text-slate-500">attempt {p.attempt}</span>}
        {p.final_approved && <span className="text-xs font-medium text-green-700">✓ approved</span>}
        <span className="ml-auto text-xs tabular-nums text-slate-500">{fmtUsd(p.cost_usd)}</span>
      </div>
      <div className="flex gap-1.5">
        <Thumb url={p.urls.original} label="original" onClick={() => zoom(p.urls.original, "original")} />
        {p.page !== 1 && <Thumb url={p.urls.gen} label="generated" onClick={() => zoom(p.urls.gen, "generated")} />}
        {p.page !== 1 && <Thumb url={p.urls.comp} label="composite" onClick={() => zoom(p.urls.comp, "composite")} />}
        <Thumb url={p.urls.final ?? (p.page === 1 ? p.urls.gen : null)} label="final" onClick={() => zoom(p.urls.final ?? p.urls.gen, "final")} />
      </div>
      <div className="mt-2 space-y-1 text-xs">
        {p.latest_job && (
          <p className="text-slate-500">Latest job: <code>{p.latest_job.job_name}</code> <Badge value={p.latest_job.status} />{p.latest_job.error && <span className="text-red-700"> {p.latest_job.error}</span>}</p>
        )}
        {verdict && <p className="line-clamp-3 text-slate-700" title={verdict}><span className="font-medium">Claude:</span> {verdict}</p>}
        {p.qc_report && <Collapsible title="QC report"><pre className="whitespace-pre-wrap rounded bg-slate-50 p-2 text-[11px]">{p.qc_report}</pre></Collapsible>}
      </div>
      <div className="mt-2 flex flex-wrap gap-1">
        <button className="btn-xs" disabled={act.isPending} onClick={() => act.mutate("approve")}>Approve</button>
        <button className="btn-xs" disabled={act.isPending} onClick={() => setShowNotes(!showNotes)}>Retry with notes…</button>
        <button className="btn-xs" disabled={act.isPending || !p.current_final_path} onClick={() => act.mutate("fallback")}>Run fallback</button>
        <button className="btn-xs" disabled={act.isPending} onClick={() => act.mutate("mark-done")}>Mark done</button>
        <button className="btn-xs" disabled={act.isPending} onClick={() => confirm(`Reset page ${p.page}?`) && act.mutate("reset")}>Reset page</button>
      </div>
      {showNotes && (
        <div className="mt-2 space-y-1">
          <textarea className="input h-16 text-xs" placeholder='Added to the next prompt as "Also: …"' value={notes} onChange={(e) => setNotes(e.target.value)} />
          <button className="btn-xs" disabled={act.isPending} onClick={() => act.mutate("retry")}>Retry step</button>
        </div>
      )}
      <ErrorBox error={act.error} />
    </div>
  );
}

interface LogRow { id: number; page: number | null; role: string; message: string; input_tokens: number | null; output_tokens: number | null; cache_read_tokens: number | null; cost_usd: number | null; created_at: string }

function AgentLog({ runId, pages }: { runId: string; pages: number[] }) {
  const [page, setPage] = useState<string>("");
  const q = useQuery({ queryKey: ["logs", runId, page], queryFn: () => api<{ logs: LogRow[] }>(`runs?id=${runId}&logs=1${page ? `&page=${page}` : ""}`), refetchInterval: 8_000 });
  const roleColor: Record<string, string> = { claude: "bg-violet-100 text-violet-800", system: "bg-slate-100 text-slate-700", human: "bg-amber-100 text-amber-800" };
  return (
    <div className="space-y-2">
      <select className="input w-48" value={page} onChange={(e) => setPage(e.target.value)}>
        <option value="">All pages</option>
        {pages.map((p) => <option key={p} value={p}>{p === 1 ? "Cover (1)" : `Page ${p}`}</option>)}
      </select>
      <div className="card divide-y divide-slate-100">
        {q.data?.logs.map((l) => (
          <div key={l.id} className="flex gap-3 p-2 text-xs">
            <span className="w-16 shrink-0 text-slate-400">{new Date(l.created_at).toLocaleTimeString()}</span>
            <span className="w-10 shrink-0 text-slate-500">{l.page === null ? "run" : `p${l.page}`}</span>
            <span className={`h-fit shrink-0 rounded px-1.5 ${roleColor[l.role] ?? ""}`}>{l.role}</span>
            <pre className="min-w-0 flex-1 whitespace-pre-wrap font-sans">{l.message}</pre>
            {l.cost_usd !== null && (
              <span className="shrink-0 text-right tabular-nums text-slate-500">
                in {l.input_tokens} · out {l.output_tokens} · cache {l.cache_read_tokens}<br />{fmtUsd(Number(l.cost_usd))}
              </span>
            )}
          </div>
        ))}
        {q.data?.logs.length === 0 && <p className="p-3 text-xs text-slate-500">No entries.</p>}
      </div>
    </div>
  );
}

function AssembleModal({ runId, onClose }: { runId: string; onClose: () => void }) {
  const [status, setStatus] = useState("Preparing");
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<{ url: string; fileName: string; thumbs: Array<string | null>; replaced: number[]; skipped: Array<{ page: number; reason: string }> } | null>(null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [{ assembleInBrowser }, { extractPageJpegs }] = await Promise.all([import("../lib/assemble"), import("../lib/pdfAssemble")]);
        const m = await api<Manifest>(`runs?id=${runId}&assemble=1`);
        const r = await assembleInBrowser(m, (s) => !cancelled && setStatus(s));
        const jpegs = await extractPageJpegs(r.bytes);
        if (cancelled) return;
        setResult({
          url: URL.createObjectURL(r.blob), fileName: m.file_name, replaced: r.replaced, skipped: r.skipped,
          thumbs: jpegs.map((j) => (j ? URL.createObjectURL(new Blob([j as BlobPart], { type: "image/jpeg" })) : null)),
        });
      } catch (err) { setError(err); }
    })();
    return () => { cancelled = true; };
  }, [runId]);
  const urls = useMemo(() => result?.thumbs ?? [], [result]);
  return (
    <Modal title="Assemble PDF" onClose={onClose}>
      {!result && !error && <p className="text-sm text-slate-600">{status}…</p>}
      <ErrorBox error={error} />
      {result && (
        <div className="space-y-3">
          <p className="text-sm">Replaced pages: {result.replaced.join(", ") || "none"}. Saved to pipeline-runs/runs/{runId}/book.pdf.</p>
          {result.skipped.length > 0 && <p className="text-sm text-amber-700">Skipped: {result.skipped.map((s) => `${s.page} (${s.reason})`).join(", ")}</p>}
          <div className="grid grid-cols-5 gap-2">
            {urls.map((u, i) => (
              <figure key={i} className={`rounded border p-1 ${result.replaced.includes(i + 1) ? "border-green-400" : "border-slate-200"}`}>
                {u ? <img src={u} className="aspect-[2/1] w-full object-contain" /> : <div className="flex aspect-[2/1] items-center justify-center bg-slate-100 text-[10px] text-slate-500">original</div>}
                <figcaption className="text-center text-[10px] text-slate-500">{i + 1}</figcaption>
              </figure>
            ))}
          </div>
          <p className="rounded bg-amber-50 p-2 text-xs text-amber-800">
            Known limit: the story text uses a [Child] placeholder and the embedded font is a subset, so the name cannot be typed into the text without the original Fagun Book font file. The text is left as is.
          </p>
          <a className="btn-primary" href={result.url} download={result.fileName}>Download "{result.fileName}"</a>
        </div>
      )}
    </Modal>
  );
}
