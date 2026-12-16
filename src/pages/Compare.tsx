import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { api, type RunDetail } from "../lib/api";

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
  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">Compare</h1>
      <div className="flex gap-3">
        <select className="input w-72" value={runId} onChange={(e) => { const n = new URLSearchParams(); n.set("run", e.target.value); setSp(n); }}>
          {runs.data?.runs.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
        <select className="input w-40" value={page} onChange={(e) => set("page", e.target.value)}>
          {detail.data?.pages.map((x) => <option key={x.page} value={x.page}>{x.page === 1 ? "Cover" : `Page ${x.page}`}</option>)}
        </select>
        {p && <span className="self-center text-sm text-slate-500">showing {p.urls.final ? "final" : p.urls.comp ? "composite" : p.urls.gen ? "generated" : "nothing yet"}</span>}
      </div>
      {p && (
        <>
          <div className="grid grid-cols-2 gap-3">
            <figure className="card p-2"><figcaption className="mb-1 text-xs font-semibold text-slate-500">ORIGINAL</figcaption>{p.urls.original && <img src={p.urls.original} className="w-full" />}</figure>
            <figure className="card p-2"><figcaption className="mb-1 text-xs font-semibold text-slate-500">NEW</figcaption>{newUrl ? <img src={newUrl} className="w-full" /> : <p className="text-sm text-slate-400">No image yet.</p>}</figure>
          </div>
          {p.urls.original && newUrl && (
            <div className="card p-3">
              <p className="mb-2 text-xs font-semibold text-slate-500">SLIDER OVERLAY (left: original, right: new)</p>
              <div className="relative mx-auto max-w-5xl select-none overflow-hidden">
                <img src={newUrl} className="block w-full" />
                <div className="absolute inset-0 overflow-hidden" style={{ clipPath: `inset(0 ${100 - pos}% 0 0)` }}>
                  <img src={p.urls.original} className="block h-full w-full object-fill" />
                </div>
                <div className="pointer-events-none absolute inset-y-0 w-0.5 bg-white shadow" style={{ left: `${pos}%` }} />
              </div>
              <input type="range" min={0} max={100} value={pos} onChange={(e) => setPos(Number(e.target.value))} className="mt-2 w-full" />
            </div>
          )}
        </>
      )}
    </div>
  );
}
