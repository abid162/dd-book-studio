import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { ErrorBox } from "../components/ui";
import type { ModelPrice } from "../lib/pricing";

interface S {
  claude_model: string; effort: string; prices: Record<string, ModelPrice>;
  max_parallel_jobs: number; job_spacing_seconds: number;
  limits: { generate_tries: number; comp_fixes: number; final_reruns: number; fallbacks: number };
}

export default function Settings() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["settings"], queryFn: () => api<{ settings: S }>("settings") });
  const [s, setS] = useState<S | null>(null);
  useEffect(() => { if (q.data) setS(structuredClone(q.data.settings)); }, [q.data]);
  const save = useMutation({ mutationFn: () => api("settings", { json: s }), onSuccess: () => qc.invalidateQueries({ queryKey: ["settings"] }) });
  if (!s) return <ErrorBox error={q.error} />;
  const num = (v: string) => (v === "" ? 0 : Number(v));
  const lim = (k: keyof S["limits"], label: string) => (
    <div><label className="label">{label}</label><input type="number" className="input" value={s.limits[k]} onChange={(e) => setS({ ...s, limits: { ...s.limits, [k]: num(e.target.value) } })} /></div>
  );
  return (
    <div className="max-w-3xl space-y-6">
      <h1 className="text-xl font-semibold">Settings</h1>
      <section className="card grid grid-cols-2 gap-4 p-4">
        <div>
          <label className="label">Default Claude model</label>
          <select className="input" value={s.claude_model} onChange={(e) => setS({ ...s, claude_model: e.target.value })}>
            {Object.keys(s.prices).map((m) => <option key={m}>{m}</option>)}
          </select>
        </div>
        <div>
          <label className="label">Effort</label>
          <select className="input" value={s.effort} onChange={(e) => setS({ ...s, effort: e.target.value })}>
            {["low", "medium", "high", "xhigh", "max"].map((m) => <option key={m}>{m}</option>)}
          </select>
        </div>
        <div><label className="label">Max parallel jobs</label><input type="number" className="input" value={s.max_parallel_jobs} onChange={(e) => setS({ ...s, max_parallel_jobs: num(e.target.value) })} /></div>
        <div><label className="label">Job spacing (seconds)</label><input type="number" className="input" value={s.job_spacing_seconds} onChange={(e) => setS({ ...s, job_spacing_seconds: num(e.target.value) })} /></div>
      </section>
      <section className="card grid grid-cols-4 gap-4 p-4">
        <h2 className="col-span-4 text-sm font-semibold">Retry limits</h2>
        {lim("generate_tries", "Generate tries")}
        {lim("comp_fixes", "Composite fixes")}
        {lim("final_reruns", "Final re-runs")}
        {lim("fallbacks", "Fallbacks")}
      </section>
      <section className="card p-4">
        <h2 className="mb-2 text-sm font-semibold">Prices (USD per 1M tokens)</h2>
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-slate-500"><tr><th>Model</th><th>Input</th><th>Output</th><th>Cache read</th><th>Cache write</th></tr></thead>
          <tbody>
            {Object.entries(s.prices).map(([m, p]) => (
              <tr key={m}>
                <td className="pr-2 text-xs">{m}</td>
                {(["input", "output", "cache_read", "cache_write"] as const).map((k) => (
                  <td key={k} className="pr-2"><input type="number" step="0.01" className="input" value={p[k]} onChange={(e) => setS({ ...s, prices: { ...s.prices, [m]: { ...p, [k]: num(e.target.value) } } })} /></td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <ErrorBox error={save.error} />
      <button className="btn-primary" onClick={() => save.mutate()} disabled={save.isPending}>{save.isSuccess && !save.isPending ? "Saved ✓" : "Save settings"}</button>
    </div>
  );
}
