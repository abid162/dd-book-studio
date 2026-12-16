import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { api, type RunDetail } from "../lib/api";
import { EmptyState, PageHeader } from "../components/ui";
import { ChevronsLeftRight, Columns2 } from "lucide-react";

export default function Compare() {
  const [sp, setSp] = useSearchParams();
  const runs = useQuery({ queryKey: ["runs"], queryFn: () => api<{ runs: Array<{ id: string; name: string }> }>("runs") });
  const runId = sp.get("run") ?? runs.data?.runs[0]?.id ?? "";
  const detail = useQuery({ queryKey: ["run", runId], enabled: !!runId, queryFn: () => api<RunDetail>(`runs?id=${runId}`) });
  const page = Number(sp.get("page") ?? detail.data?.pages[0]?.page ?? 0);
  const p = detail.data?.pages.find((x) => x.page === page);
  const newUrl = p ? p.urls.final ?? p.urls.comp ?? p.urls.gen : null;
  const [pos, setPos] = useState(50);
  useEffect(() => setPos(50), [page, runId]);
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); n.set(k, v); setSp(n); };
  const showing = p ? (p.urls.final ? "final" : p.urls.comp ? "composite" : p.urls.gen ? "generated" : null) : null;
  return (
    <div>
      <PageHeader title="Compare" meta="Check a new page against the printed original, side by side or with the slider." />
      <div className="mb-6 flex flex-wrap items-end gap-3">
        <div className="w-full sm:w-80">
          <label className="label" htmlFor="cmp-run">Run</label>
          <select id="cmp-run" className="input" value={runId} onChange={(e) => { const n = new URLSearchParams(); n.set("run", e.target.value); setSp(n); }}>
            {runs.data?.runs.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select>
        </div>
        <div className="w-40">
          <label className="label" htmlFor="cmp-page">Page</label>
          <select id="cmp-page" className="input" value={page} onChange={(e) => set("page", e.target.value)}>
            {detail.data?.pages.map((x) => <option key={x.page} value={x.page}>{x.page === 1 ? "Cover" : `Page ${x.page}`}</option>)}
          </select>
        </div>
        {p && <span className="h-10 content-center text-[13px] text-ink-300">{showing ? <>Showing the <span className="text-ink-50">{showing}</span> image</> : "Nothing generated for this page yet"}</span>}
      </div>
      {runs.data?.runs.length === 0 && <div className="card"><EmptyState icon={<Columns2 className="size-5" />} title="Nothing to compare yet">Once a run has produced pages, pick it here to check each one against the original book.</EmptyState></div>}
      {p && (
        <div className="space-y-6">
          {p.urls.original && newUrl && (
            <div className="card p-5">
              <div className="mx-auto mb-3 flex max-w-5xl justify-between text-[12px] font-medium text-ink-400"><span>Original</span><span>New</span></div>
              <div className="relative mx-auto max-w-5xl select-none overflow-hidden rounded-lg">
                <img src={newUrl} alt="New page" className="block w-full" />
                <div className="absolute inset-0 overflow-hidden" style={{ clipPath: `inset(0 ${100 - pos}% 0 0)` }}>
                  <img src={p.urls.original} alt="Original page" className="block h-full w-full object-fill" />
                </div>
                <div className="pointer-events-none absolute inset-y-0 w-0.5 -translate-x-1/2 bg-c2-500" style={{ left: `${pos}%` }}>
                  <span className="absolute top-1/2 left-1/2 flex size-8 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-c2-500 text-ink-950"><ChevronsLeftRight className="size-4" aria-hidden="true" /></span>
                </div>
              </div>
              <input type="range" min={0} max={100} value={pos} aria-label="Slider position" onChange={(e) => setPos(Number(e.target.value))} className="mx-auto mt-4 block w-full max-w-5xl accent-c2-500" />
            </div>
          )}
          <div className="grid gap-4 lg:grid-cols-2">
            <figure className="card p-4"><figcaption className="mb-3 text-[12px] font-medium text-ink-400">Original</figcaption>{p.urls.original ? <img src={p.urls.original} alt="Original page" className="w-full rounded-md" /> : <p className="text-[13px] text-ink-400">No original on file.</p>}</figure>
            <figure className="card p-4"><figcaption className="mb-3 text-[12px] font-medium text-ink-400">New</figcaption>{newUrl ? <img src={newUrl} alt="New page" className="w-full rounded-md" /> : <p className="text-[13px] text-ink-400">No image yet.</p>}</figure>
          </div>
        </div>
      )}
    </div>
  );
}
