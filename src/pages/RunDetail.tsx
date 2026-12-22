import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, age, fmtUsd, type PageView, type RunDetail as RD } from "../lib/api";
import type { Manifest } from "../lib/assemble";
import { Badge, Collapsible, ErrorBox, Modal, PageHeader, Progress, Skeleton, Thumb } from "../components/ui";
import { useRunBadge } from "../components/credit";
import { ArrowLeft, Download, FileDown, Loader2, MoreHorizontal, Pause, Play, RotateCcw } from "lucide-react";

export default function RunDetail({ mock }: { mock: boolean }) {
  const { id } = useParams();
  const qc = useQueryClient();
  const [tab, setTab] = useState<"pages" | "log">("pages");
  const [zoom, setZoom] = useState<{ url: string; label: string } | null>(null);
  const [assembling, setAssembling] = useState(false);
  const q = useQuery({ queryKey: ["run", id], queryFn: () => api<RD>(`runs?id=${id}`), refetchInterval: 5_000 });
  const running = q.data?.run.status === "running";
  const badge = useRunBadge();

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

  if (q.isLoading) return <div className="space-y-4"><Skeleton className="h-10 w-80" /><Skeleton className="h-5 w-96" /><div className="grid gap-4 pt-6 md:grid-cols-2 2xl:grid-cols-3">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-72" />)}</div></div>;
  if (!q.data) return <ErrorBox error={q.error} />;
  const { run, character, pages, active_jobs } = q.data;
  const approved = pages.filter((p) => p.final_approved).length;
  const review = pages.filter((p) => p.step === "needs_human").length;

  return (
    <div>
      <PageHeader
        back={<Link to="/runs" className="inline-flex items-center gap-1.5 text-[13px] font-medium text-ink-300 hover:text-c2-400"><ArrowLeft className="size-4" aria-hidden="true" />All runs</Link>}
        title={<span className="flex flex-wrap items-center gap-3">{run.name} <Badge value={badge(run.status)} /></span>}
        meta={
          <span className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <span>{character?.display_name ?? "No character"}</span>
            <span>{run.claude_model}</span>
            <span className="flex items-center gap-2.5"><span className="w-24 sm:w-28"><Progress value={approved} total={pages.length} /></span><span className="num"><span className="text-ink-50">{approved}</span>/{pages.length} approved</span></span>
            {review > 0 && <span className="num text-warn">{review} waiting for review</span>}
            <span className="num">Cost <span className="text-ink-50">{fmtUsd(run.cost_usd)}</span></span>
          </span>
        }
        actions={<>
          {run.status === "draft" && <button className="btn-primary" onClick={() => control.mutate("start")} disabled={control.isPending}><Play className="size-4" aria-hidden="true" />Start run</button>}
          {run.status === "running" && <button className="btn" onClick={() => control.mutate("pause")} disabled={control.isPending}><Pause className="size-4" aria-hidden="true" />Pause</button>}
          {["paused", "done", "failed"].includes(run.status) && <button className="btn" onClick={() => control.mutate("resume")} disabled={control.isPending}><Play className="size-4" aria-hidden="true" />Resume</button>}
          <button className={run.status === "draft" ? "btn" : "btn-primary"} onClick={() => setAssembling(true)} disabled={!approved}><FileDown className="size-4" aria-hidden="true" />Assemble PDF</button>
        </>}
      />
      <ErrorBox error={control.error} />

      <div className="mb-6 flex gap-6 border-b border-ink-700" role="tablist">
        {(["pages", "log"] as const).map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)} className={`-mb-px h-11 border-b-2 text-[14px] font-medium transition-colors duration-150 ${tab === t ? "border-c2-500 text-ink-50" : "border-transparent text-ink-400 hover:text-ink-200"}`}>
            {t === "pages" ? <>Pages <span className="num ml-1 text-ink-400">{pages.length}</span></> : "Agent log"}
          </button>
        ))}
      </div>

      {tab === "pages" ? (
        <div className="flex flex-col gap-6 xl:flex-row">
          <div className="grid min-w-0 flex-1 grid-cols-1 content-start gap-4 lg:grid-cols-2 2xl:grid-cols-3">
            {pages.map((p) => <PageCard key={p.id} p={p} runId={run.id} onZoom={setZoom} />)}
          </div>
          <aside className="shrink-0 xl:w-80">
            <div className="card sticky top-6 p-5">
              <h3 className="flex items-center justify-between text-[14px] font-semibold">Live jobs <span className="num rounded-full bg-ink-800 px-2 py-0.5 text-[12px] text-ink-300">{active_jobs.length}</span></h3>
              {active_jobs.length === 0 && <p className="mt-3 text-[13px] text-ink-400">{running ? "Waiting for the next job to be sent." : "No queued or running jobs."}</p>}
              <ul className="mt-3 divide-y divide-ink-700">
                {active_jobs.map((j) => (
                  <li key={j.id} className="flex items-center justify-between gap-3 py-2.5">
                    <code className="min-w-0 truncate text-ink-200" title={j.job_name}>{j.job_name}</code>
                    <span className="flex shrink-0 items-center gap-2"><Badge value={j.status} /><span className="num w-8 text-right text-[12px] text-ink-400">{age(j.sent_at ?? j.created_at)}</span></span>
                  </li>
                ))}
              </ul>
            </div>
          </aside>
        </div>
      ) : (
        <AgentLog runId={run.id} pages={pages.map((p) => p.page)} />
      )}

      {zoom && <Modal wide title={zoom.label} onClose={() => setZoom(null)}><img src={zoom.url} alt={zoom.label} className="w-full rounded-md" /></Modal>}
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
  const review = p.step === "needs_human";
  return (
    <article className={`card flex flex-col p-4 ${review ? "!border-warn/50" : ""}`}>
      <div className="mb-3 flex items-center gap-2.5">
        <h3 className="text-[15px] font-semibold">{p.page === 1 ? "Cover" : `Page ${p.page}`}</h3>
        {p.final_approved ? <Badge value="approved" /> : <Badge value={p.step} />}
        {p.attempt > 0 && <span className="num text-[12px] text-ink-400">Try {p.attempt}</span>}
        <span className="num ml-auto text-[12px] text-ink-300">{fmtUsd(p.cost_usd)}</span>
      </div>
      <div className="grid grid-cols-2 gap-x-2 gap-y-1">
        <Thumb url={p.urls.original} label="original" onClick={() => zoom(p.urls.original, "original")} />
        {p.page !== 1 && <Thumb url={p.urls.gen} label="generated" onClick={() => zoom(p.urls.gen, "generated")} />}
        {p.page !== 1 && <Thumb url={p.urls.comp} label="composite" onClick={() => zoom(p.urls.comp, "composite")} />}
        <Thumb highlight={p.final_approved} url={p.urls.final ?? (p.page === 1 ? p.urls.gen : null)} label="final" onClick={() => zoom(p.urls.final ?? p.urls.gen, "final")} />
      </div>
      <div className="mt-3 space-y-2 text-[12px]">
        {p.latest_job && (
          <p className="flex flex-wrap items-center gap-2 text-ink-400"><code className="text-ink-300">{p.latest_job.job_name}</code><Badge value={p.latest_job.status} /></p>
        )}
        {p.latest_job?.error && <p className="text-bad">{p.latest_job.error}</p>}
        {verdict && <p className="line-clamp-3 leading-relaxed text-ink-200" title={verdict}><span className="font-semibold text-c2-400">Claude</span> {verdict}</p>}
        {p.qc_report && <Collapsible title="QC report"><pre className="well max-h-60 overflow-auto p-3 text-[11px] leading-relaxed whitespace-pre-wrap text-ink-200">{p.qc_report}</pre></Collapsible>}
      </div>
      <div className="mt-auto flex flex-wrap gap-1.5 pt-4">
        <button className={review ? "btn-xs-primary" : "btn-xs"} disabled={act.isPending} onClick={() => setShowNotes(!showNotes)} aria-expanded={showNotes}><RotateCcw className="size-3.5" aria-hidden="true" />Retry with notes</button>
        <details className="group/more relative ml-auto">
          <summary className="btn-xs cursor-pointer list-none [&::-webkit-details-marker]:hidden" aria-label="More actions"><MoreHorizontal className="size-4" aria-hidden="true" /></summary>
          <div className="absolute right-0 bottom-full z-20 mb-1.5 w-48 overflow-hidden rounded-lg border border-ink-600 bg-ink-850 py-1 shadow-[0_12px_32px_-8px_rgba(0,0,0,0.7)]"
            onClick={(e) => (e.currentTarget.parentElement as HTMLDetailsElement).removeAttribute("open")}>
            <button className="menu-item" disabled={act.isPending || p.final_approved} onClick={() => act.mutate("approve")}>Force accept this step</button>
            <button className="menu-item" disabled={act.isPending || !p.current_final_path} onClick={() => act.mutate("fallback")}>Run fallback</button>
            <button className="menu-item" disabled={act.isPending} onClick={() => act.mutate("mark-done")}>Mark done</button>
            <button className="menu-item !text-bad" disabled={act.isPending} onClick={() => confirm(`Reset page ${p.page}? Its images and tries are cleared.`) && act.mutate("reset")}>Reset page</button>
          </div>
        </details>
      </div>
      {showNotes && (
        <div className="mt-3 space-y-2">
          <textarea className="input h-20 text-[13px]" placeholder='What should change? Added to the next prompt as "Also: …"' value={notes} onChange={(e) => setNotes(e.target.value)} autoFocus />
          <div className="flex justify-end gap-1.5">
            <button className="btn-xs" onClick={() => setShowNotes(false)}>Cancel</button>
            <button className="btn-xs-primary" disabled={act.isPending} onClick={() => act.mutate("retry")}>Retry this step</button>
          </div>
        </div>
      )}
      {act.error ? <div className="mt-3"><ErrorBox error={act.error} /></div> : null}
    </article>
  );
}

interface LogRow { id: number; page: number | null; role: string; message: string; input_tokens: number | null; output_tokens: number | null; cache_read_tokens: number | null; cost_usd: number | null; created_at: string }

function AgentLog({ runId, pages }: { runId: string; pages: number[] }) {
  const [page, setPage] = useState<string>("");
  const q = useQuery({ queryKey: ["logs", runId, page], queryFn: () => api<{ logs: LogRow[] }>(`runs?id=${runId}&logs=1${page ? `&page=${page}` : ""}`), refetchInterval: 8_000 });
  const roleColor: Record<string, string> = { claude: "bg-c2-500/10 text-c2-400", system: "bg-ink-800 text-ink-300", human: "bg-warn/10 text-warn" };
  return (
    <div className="space-y-4">
      <select className="input w-52" aria-label="Filter by page" value={page} onChange={(e) => setPage(e.target.value)}>
        <option value="">All pages</option>
        {pages.map((p) => <option key={p} value={p}>{p === 1 ? "Cover (1)" : `Page ${p}`}</option>)}
      </select>
      <div className="card divide-y divide-ink-700">
        {q.data?.logs.map((l) => (
          <div key={l.id} className="flex flex-wrap gap-x-4 gap-y-1 px-5 py-3 text-[13px] sm:flex-nowrap">
            <span className="num w-20 shrink-0 text-[12px] text-ink-400">{new Date(l.created_at).toLocaleTimeString()}</span>
            <span className="w-12 shrink-0 text-[12px] text-ink-300">{l.page === null ? "Run" : l.page === 1 ? "Cover" : `P${l.page}`}</span>
            <span className={`h-fit shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium capitalize ${roleColor[l.role] ?? "bg-ink-800 text-ink-300"}`}>{l.role}</span>
            <pre className="min-w-0 flex-1 font-sans leading-relaxed whitespace-pre-wrap text-ink-200">{l.message}</pre>
            {l.cost_usd !== null && (
              <span className="num shrink-0 text-right text-[11px] leading-relaxed text-ink-400">
                in {l.input_tokens} · out {l.output_tokens} · cache {l.cache_read_tokens}<br />{fmtUsd(Number(l.cost_usd))}
              </span>
            )}
          </div>
        ))}
        {q.data?.logs.length === 0 && <p className="px-5 py-8 text-center text-[13px] text-ink-400">No log entries yet. Claude's verdicts and system events appear here once the run starts.</p>}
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
    <Modal wide title="Assemble PDF" onClose={onClose}>
      {!result && !error && <p className="flex items-center gap-2.5 text-[14px] text-ink-200"><Loader2 className="size-4 animate-spin text-c2-400" aria-hidden="true" />{status}</p>}
      <ErrorBox error={error} />
      {result && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <p className="text-[14px] text-ink-200">Replaced pages <span className="num text-ink-50">{result.replaced.join(", ") || "none"}</span>. Saved to <code className="text-ink-300">pipeline-runs/runs/{runId}/book.pdf</code>.</p>
            <a className="btn-primary" href={result.url} download={result.fileName}><Download className="size-4" aria-hidden="true" />Download PDF</a>
          </div>
          {result.skipped.length > 0 && <p className="text-[13px] text-warn">Skipped: {result.skipped.map((s) => `${s.page} (${s.reason})`).join(", ")}</p>}
          <div className="grid grid-cols-3 gap-2.5 sm:grid-cols-5">
            {urls.map((u, i) => (
              <figure key={i} className={`rounded-md border p-1.5 ${result.replaced.includes(i + 1) ? "border-ok/60 bg-ok/5" : "border-ink-700"}`}>
                {u ? <img src={u} alt={`Page ${i + 1}`} className="aspect-[2/1] w-full rounded-sm object-contain" /> : <div className="flex aspect-[2/1] items-center justify-center rounded-sm bg-ink-800 text-[11px] text-ink-400">Original</div>}
                <figcaption className="num mt-1 text-center text-[11px] text-ink-400">{i + 1}</figcaption>
              </figure>
            ))}
          </div>
          <p className="rounded-lg border border-warn/30 bg-warn/10 px-3.5 py-2.5 text-[12px] leading-relaxed text-[#f9d99a]">
            Known limit: the story text uses a [Child] placeholder and the embedded font is a subset, so the name cannot be typed into the text without the original Fagun Book font file. The text is left as is.
          </p>
        </div>
      )}
    </Modal>
  );
}
