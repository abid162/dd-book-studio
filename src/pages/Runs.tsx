import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api, fmtUsd } from "../lib/api";
import { Badge, ErrorBox, Modal } from "../components/ui";

interface RunRow { id: string; name: string; status: string; character: string | null; claude_model: string; pages: number[]; approved: number; done: number; needs_human: number; total: number; cost_usd: number; created_at: string }

export default function Runs() {
  const q = useQuery({ queryKey: ["runs"], queryFn: () => api<{ runs: RunRow[] }>("runs"), refetchInterval: 10_000 });
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold">Runs</h1>
        <button className="btn-primary" onClick={() => setOpen(true)}>New run</button>
      </div>
      <ErrorBox error={q.error} />
      <div className="card overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500">
            <tr><th className="px-4 py-2">Name</th><th>Character</th><th>Status</th><th>Progress</th><th>Needs human</th><th>Model</th><th className="pr-4 text-right">Cost</th></tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {q.data?.runs.length === 0 && <tr><td colSpan={7} className="px-4 py-4 text-slate-500">No runs yet.</td></tr>}
            {q.data?.runs.map((r) => (
              <tr key={r.id} className="hover:bg-slate-50">
                <td className="px-4 py-2"><Link className="font-medium text-blue-700 hover:underline" to={`/runs/${r.id}`}>{r.name}</Link></td>
                <td>{r.character}</td>
                <td><Badge value={r.status} /></td>
                <td>
                  <div className="flex items-center gap-2">
                    <div className="h-2 w-32 overflow-hidden rounded bg-slate-200"><div className="h-full bg-green-500" style={{ width: `${(100 * r.approved) / Math.max(1, r.total)}%` }} /></div>
                    <span className="text-xs text-slate-600">{r.approved}/{r.total} approved</span>
                  </div>
                </td>
                <td>{r.needs_human ? <span className="text-amber-700">{r.needs_human}</span> : "-"}</td>
                <td className="text-xs text-slate-500">{r.claude_model}</td>
                <td className="pr-4 text-right tabular-nums">{fmtUsd(r.cost_usd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {open && <NewRun onClose={() => setOpen(false)} />}
    </div>
  );
}

function NewRun({ onClose }: { onClose: () => void }) {
  const nav = useNavigate();
  const chars = useQuery({ queryKey: ["characters"], queryFn: () => api<{ characters: Array<{ id: string; display_name: string; slug: string; refs_status: string }> }>("characters") });
  const meta = useQuery({ queryKey: ["run-meta"], queryFn: () => api<{ child_pages: number[]; cover_page: number; configured: number[]; unchanged_pages: number[] }>("runs?meta=1") });
  const settings = useQuery({ queryKey: ["settings"], queryFn: () => api<{ settings: { claude_model: string; prices: Record<string, unknown> } }>("settings") });
  const [name, setName] = useState("");
  const [characterId, setCharacterId] = useState("");
  const [model, setModel] = useState("");
  const [pages, setPages] = useState<number[]>([]);
  useEffect(() => { if (meta.data) setPages([meta.data.cover_page, ...meta.data.child_pages].filter((p) => meta.data!.configured.includes(p))); }, [meta.data]);
  useEffect(() => { if (settings.data && !model) setModel(settings.data.settings.claude_model); }, [settings.data, model]);
  const m = useMutation({
    mutationFn: () => api<{ run: { id: string } }>("runs", { json: { name, character_id: characterId, claude_model: model, pages } }),
    onSuccess: (d) => nav(`/runs/${d.run.id}`),
  });
  const all = meta.data ? [meta.data.cover_page, ...meta.data.child_pages] : [];
  const toggle = (p: number) => setPages((s) => (s.includes(p) ? s.filter((x) => x !== p) : [...s, p].sort((a, b) => a - b)));
  return (
    <Modal title="New run" onClose={onClose}>
      <div className="space-y-4">
        <div>
          <label className="label">Name</label>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Zainab - hijab edition" />
        </div>
        <div className="grid grid-cols-2 gap-4">
          <div>
            <label className="label">Character</label>
            <select className="input" value={characterId} onChange={(e) => setCharacterId(e.target.value)}>
              <option value="">Choose…</option>
              {chars.data?.characters.map((c) => <option key={c.id} value={c.id}>{c.display_name} ({c.slug}){c.refs_status !== "done" ? ` - refs ${c.refs_status}` : ""}</option>)}
            </select>
          </div>
          <div>
            <label className="label">Claude model</label>
            <select className="input" value={model} onChange={(e) => setModel(e.target.value)}>
              {Object.keys(settings.data?.settings.prices ?? {}).map((m) => <option key={m}>{m}</option>)}
            </select>
          </div>
        </div>
        <div>
          <label className="label">Pages (cover = 1; {meta.data?.unchanged_pages.join(", ")} stay unchanged)</label>
          <div className="flex flex-wrap gap-1.5">
            {all.map((p) => {
              const configured = meta.data!.configured.includes(p);
              return (
                <button key={p} disabled={!configured} title={configured ? "" : "not in config/pages.json"} onClick={() => toggle(p)}
                  className={`h-8 w-10 rounded border text-sm ${pages.includes(p) ? "border-blue-600 bg-blue-600 text-white" : "border-slate-300 bg-white"} disabled:opacity-30`}>
                  {p === 1 ? "C" : p}
                </button>
              );
            })}
          </div>
          <div className="mt-1 flex gap-2 text-xs">
            <button className="text-blue-700 hover:underline" onClick={() => setPages(all.filter((p) => meta.data!.configured.includes(p)))}>all</button>
            <button className="text-blue-700 hover:underline" onClick={() => setPages([])}>none</button>
          </div>
        </div>
        <ErrorBox error={m.error} />
        <button className="btn-primary" disabled={!name || !characterId || !pages.length || m.isPending} onClick={() => m.mutate()}>Create run</button>
      </div>
    </Modal>
  );
}
