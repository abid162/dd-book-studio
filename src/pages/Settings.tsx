import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { ErrorBox, PageHeader } from "../components/ui";
import { Check } from "lucide-react";
import type { ModelPrice } from "../lib/pricing";

interface S {
  claude_model: string; effort: string; prices: Record<string, ModelPrice>;
  max_parallel_jobs: number; job_spacing_seconds: number;
  limits: { generate_tries: number; comp_fixes: number; final_reruns: number; fallbacks: number; page_cycles: number; job_retries: number };
  build: {
    templates: { boy: string; girl: string; girl_hijab: string };
    candidates: number; rounds: number; min_score: number; probe_pages: number[];
    auto_start_run: boolean; studio_review: boolean; review_retries: number; photo_retention_days: number;
  };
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
    <div><label className="label" htmlFor={`lim-${k}`}>{label}</label><input id={`lim-${k}`} type="number" min={0} className="input num" value={s.limits[k]} onChange={(e) => setS({ ...s, limits: { ...s.limits, [k]: num(e.target.value) } })} /></div>
  );
  const dirty = q.data && JSON.stringify(q.data.settings) !== JSON.stringify(s);
  return (
    <div className="max-w-5xl">
      <PageHeader title="Settings" meta="Defaults for new runs, how hard the pipeline works, and what it costs."
        actions={<button className="btn-primary" onClick={() => save.mutate()} disabled={save.isPending || !dirty}>
          {save.isPending ? "Saving" : save.isSuccess && !dirty ? <><Check className="size-4" aria-hidden="true" />Saved</> : "Save changes"}
        </button>} />
      <ErrorBox error={save.error} />
      <Section title="Claude" desc="Model and effort used when a new run is created. Each run can still pick its own model.">
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className="label" htmlFor="model">Default model</label>
            <select id="model" className="input" value={s.claude_model} onChange={(e) => setS({ ...s, claude_model: e.target.value })}>
              {Object.keys(s.prices).map((m) => <option key={m}>{m}</option>)}
            </select>
          </div>
          <div>
            <label className="label" htmlFor="effort">Effort</label>
            <select id="effort" className="input" value={s.effort} onChange={(e) => setS({ ...s, effort: e.target.value })}>
              {["low", "medium", "high", "xhigh", "max"].map((m) => <option key={m}>{m}</option>)}
            </select>
          </div>
        </div>
      </Section>
      <Section title="Throughput" desc="How many n8n image jobs run at once, and the gap between sending them.">
        <div className="grid gap-4 sm:grid-cols-2">
          <div><label className="label" htmlFor="par">Max parallel jobs</label><input id="par" type="number" min={1} className="input num" value={s.max_parallel_jobs} onChange={(e) => setS({ ...s, max_parallel_jobs: num(e.target.value) })} /></div>
          <div><label className="label" htmlFor="gap">Job spacing (seconds)</label><input id="gap" type="number" min={0} className="input num" value={s.job_spacing_seconds} onChange={(e) => setS({ ...s, job_spacing_seconds: num(e.target.value) })} /></div>
        </div>
      </Section>
      <Section title="Retry limits" desc="Claude retries each step on its own. When a step runs out of tries, the page starts over with a fresh prompt that remembers what went wrong (a new round). After the last restart the page finishes with its best result. Only repeated n8n errors stop a page.">
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {lim("generate_tries", "Generate tries")}
          {lim("comp_fixes", "Composite fixes")}
          {lim("final_reruns", "Final re-runs")}
          {lim("fallbacks", "Fallbacks")}
          {lim("page_cycles", "Rounds per page")}
          {lim("job_retries", "n8n error retries")}
        </div>
      </Section>
      <Section title="Characters from photos" desc="The three locked outfit templates (character slugs), how hard Claude works on the likeness, and what happens when a character is ready.">
        <div className="grid gap-4 sm:grid-cols-3">
          {(["boy", "girl", "girl_hijab"] as const).map((k) => (
            <div key={k}><label className="label" htmlFor={`tpl-${k}`}>{k === "girl_hijab" ? "Girl with hijab" : k === "boy" ? "Boy" : "Girl"} template</label>
              <input id={`tpl-${k}`} className="input" value={s.build.templates[k]} onChange={(e) => setS({ ...s, build: { ...s.build, templates: { ...s.build.templates, [k]: e.target.value.trim() } } })} /></div>
          ))}
        </div>
        <div className="mt-4 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {([["candidates", "Candidates per try"], ["rounds", "Rounds"], ["min_score", "Pass score (0-10)"], ["review_retries", "Review retries"], ["photo_retention_days", "Delete photos after (days)"]] as const).map(([k, label]) => (
            <div key={k}><label className="label" htmlFor={`b-${k}`}>{label}</label><input id={`b-${k}`} type="number" min={0} className="input num" value={s.build[k]} onChange={(e) => setS({ ...s, build: { ...s.build, [k]: num(e.target.value) } })} /></div>
          ))}
          <div><label className="label" htmlFor="b-probe">Test pages</label><input id="b-probe" className="input num" value={s.build.probe_pages.join(", ")} onChange={(e) => setS({ ...s, build: { ...s.build, probe_pages: e.target.value.split(/[ ,]+/).filter(Boolean).map(Number).filter((n) => !Number.isNaN(n)) } })} /></div>
        </div>
        <div className="mt-4 flex flex-wrap gap-6 text-[14px]">
          <label className="inline-flex items-center gap-2"><input type="checkbox" checked={s.build.auto_start_run} onChange={(e) => setS({ ...s, build: { ...s.build, auto_start_run: e.target.checked } })} />Start the book automatically</label>
          <label className="inline-flex items-center gap-2"><input type="checkbox" checked={s.build.studio_review} onChange={(e) => setS({ ...s, build: { ...s.build, studio_review: e.target.checked } })} />I approve each character before the book starts</label>
        </div>
      </Section>
      <LayerSplit />
      <Section title="Prices" desc="USD per million tokens. Used to work out the cost shown on runs and pages.">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-[13px]">
            <thead><tr className="text-left text-[12px] text-ink-400"><th className="pb-2 font-medium">Model</th><th className="pb-2 font-medium">Input</th><th className="pb-2 font-medium">Output</th><th className="pb-2 font-medium">Cache read</th><th className="pb-2 font-medium">Cache write</th></tr></thead>
            <tbody>
              {Object.entries(s.prices).map(([m, p]) => (
                <tr key={m}>
                  <td className="py-1 pr-4 whitespace-nowrap text-ink-200">{m}</td>
                  {(["input", "output", "cache_read", "cache_write"] as const).map((k) => (
                    <td key={k} className="py-1 pr-2"><input type="number" step="0.01" aria-label={`${m} ${k.replace("_", " ")}`} className="input num" value={p[k]} onChange={(e) => setS({ ...s, prices: { ...s.prices, [m]: { ...p, [k]: num(e.target.value) } } })} /></td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>
    </div>
  );
}

interface LayerPage {
  page: number; ready: boolean; splitting: boolean; error: string | null;
  meta: { made_at: string; seconds: number; width: number; height: number } | null;
  urls: { characters: string; plate: string; gen_input: string } | null;
}

/** Pages whose layers come from BiRefNet + LaMa instead of Canva (layers: "open" in pages.json). */
function LayerSplit() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["layers"],
    queryFn: () => api<{ worker: { url: string; ok: boolean; detail: string }; pages: LayerPage[] }>("layers"),
    refetchInterval: (query) => (query.state.data?.pages.some((p) => p.splitting) ? 3000 : false),
  });
  const split = useMutation({ mutationFn: (page: number) => api("layers", { json: { page } }), onSuccess: () => qc.invalidateQueries({ queryKey: ["layers"] }) });
  const d = q.data;
  return (
    <Section title="Open-source layers" desc="Pages listed here get their layers from BiRefNet (characters) and LaMa (background) on this server, not from Canva. They are made once, the first time a run reaches the page. The PDF keeps the book's own text between the art and the characters.">
      <ErrorBox error={q.error ?? split.error} />
      {d && <>
        <p className="text-[13px] text-ink-300">Layer-split worker: <span className={d.worker.ok ? "text-c2-400" : "text-red-400"}>{d.worker.detail}</span></p>
        {!d.pages.length && <p className="mt-3 text-[13px] text-ink-300">No pages use it yet.</p>}
        <div className="mt-4 grid gap-4">
          {d.pages.map((p) => (
            <div key={p.page} className="rounded-lg border border-ink-700 p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="text-[14px]">
                  <span className="font-semibold">Page {p.page}</span>{" "}
                  <span className="text-ink-300">{p.splitting ? "splitting now (about a minute)" : p.ready && p.meta ? `ready, made ${new Date(p.meta.made_at).toLocaleString()} in ${p.meta.seconds} s` : "not made yet"}</span>
                </div>
                <button className="btn" disabled={p.splitting || split.isPending} onClick={() => split.mutate(p.page)}>{p.ready ? "Split again" : "Split now"}</button>
              </div>
              {p.error && <p className="mt-2 text-[13px] text-red-400">{p.error}</p>}
              {p.urls && (
                <div className="mt-3 grid gap-3 sm:grid-cols-3">
                  {([["characters", "Characters (BiRefNet)"], ["plate", "Background (LaMa)"], ["gen_input", "Image model input"]] as const).map(([k, label]) => (
                    <a key={k} href={p.urls![k]} target="_blank" rel="noreferrer" className="block">
                      <img src={p.urls![k]} alt={`Page ${p.page}: ${label}`} className="w-full rounded border border-ink-700 bg-[repeating-conic-gradient(#2a2a33_0_25%,#1c1c22_0_50%)] bg-[length:16px_16px]" />
                      <span className="mt-1 block text-[12px] text-ink-300">{label}</span>
                    </a>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      </>}
    </Section>
  );
}

function Section({ title, desc, children }: { title: string; desc: string; children: React.ReactNode }) {
  return (
    <section className="grid gap-6 border-t border-ink-700 py-8 lg:grid-cols-[280px_1fr]">
      <div><h2 className="text-[15px] font-semibold">{title}</h2><p className="mt-1.5 text-[13px] text-ink-300">{desc}</p></div>
      <div>{children}</div>
    </section>
  );
}
