import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api, fmtUsd } from "../lib/api";
import { Badge, EmptyState, ErrorBox, Modal, PageHeader, Progress, Skeleton } from "../components/ui";
import { useRunBadge } from "../components/credit";
import { BookOpen, ChevronRight, Eye, Plus } from "lucide-react";

interface RunRow { id: string; name: string; status: string; character: string | null; claude_model: string; pages: number[]; approved: number; done: number; needs_human: number; total: number; cost_usd: number; created_at: string }

export default function Runs() {
  const q = useQuery({ queryKey: ["runs"], queryFn: () => api<{ runs: RunRow[] }>("runs"), refetchInterval: 10_000 });
  const [open, setOpen] = useState(false);
  const badge = useRunBadge();
  const runs = q.data?.runs ?? [];
  const review = runs.reduce((n, r) => n + r.needs_human, 0);
  const active = runs.filter((r) => r.status === "running").length;
  return (
    <div>
      <PageHeader
        title="Runs"
        meta={q.data && runs.length > 0 && (
          <span className="flex flex-wrap gap-x-5 gap-y-1">
            <span><span className="num text-ink-50">{runs.length}</span> {runs.length === 1 ? "run" : "runs"}</span>
            <span><span className="num text-ink-50">{active}</span> running</span>
            <span className={review ? "text-warn" : ""}><span className="num">{review}</span> {review === 1 ? "page" : "pages"} waiting for review</span>
          </span>
        )}
        actions={<button className="btn-primary" onClick={() => setOpen(true)}><Plus className="size-4" aria-hidden="true" />New run</button>}
      />
      <ErrorBox error={q.error} />
      <div className="card overflow-x-auto">
        {q.isLoading ? (
          <div className="space-y-3 p-5">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-10 w-full" />)}</div>
        ) : runs.length === 0 ? (
          <EmptyState icon={<BookOpen className="size-5" />} title="No runs yet"
            action={<button className="btn-primary" onClick={() => setOpen(true)}><Plus className="size-4" aria-hidden="true" />New run</button>}>
            A run takes one character and rebuilds the chosen pages of the book around them. Add the character first under Characters, then start a run here.
          </EmptyState>
        ) : (
          <table className="w-full min-w-[860px] text-[14px]">
            <thead className="table-head border-b border-ink-700">
              <tr><th>Run</th><th>Status</th><th className="w-[220px]">Approved</th><th>Review</th><th>Model</th><th className="!text-right">Cost</th><th className="w-10" /></tr>
            </thead>
            <tbody className="divide-y divide-ink-700">
              {runs.map((r) => (
                <tr key={r.id} className="table-row group relative transition-colors duration-150 hover:bg-ink-850">
                  <td>
                    <Link className="font-semibold text-ink-50 after:absolute after:inset-0 group-hover:text-c2-400" to={`/runs/${r.id}`}>{r.name}</Link>
                    <div className="text-[12px] text-ink-400">{r.character ?? "No character"}</div>
                  </td>
                  <td><Badge value={badge(r.status)} /></td>
                  <td>
                    <div className="flex items-center gap-3">
                      <Progress value={r.approved} total={r.total} />
                      <span className="num shrink-0 text-[12px] text-ink-300">{r.approved}/{r.total}</span>
                    </div>
                  </td>
                  <td>{r.needs_human ? <span className="num inline-flex items-center gap-1.5 font-medium text-warn"><Eye className="size-3.5" aria-hidden="true" />{r.needs_human}</span> : <span className="text-ink-600">None</span>}</td>
                  <td className="text-[12px] text-ink-300">{r.claude_model}</td>
                  <td className="num text-right font-medium">{fmtUsd(r.cost_usd)}</td>
                  <td className="text-ink-400 group-hover:text-c2-400"><ChevronRight className="size-4" aria-hidden="true" /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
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
      <div className="space-y-6">
        <div>
          <label className="label">Run name</label>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Zainab - hijab edition" />
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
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
          <div className="mb-2 flex items-baseline justify-between gap-4">
            <span className="label !mb-0">Pages <span className="num text-ink-400">({pages.length} selected)</span></span>
            <span className="flex gap-3 text-[12px]">
              <button className="link" onClick={() => setPages(all.filter((p) => meta.data!.configured.includes(p)))}>Select all</button>
              <button className="link" onClick={() => setPages([])}>Clear</button>
            </span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {all.map((p) => {
              const configured = meta.data!.configured.includes(p);
              return (
                <button key={p} disabled={!configured} title={configured ? "" : "not in config/pages.json"} onClick={() => toggle(p)}
                  aria-pressed={pages.includes(p)}
                  className={`num h-9 min-w-11 rounded-lg border px-2 text-[13px] font-medium transition-colors duration-150 ${pages.includes(p) ? "border-c2-500/70 bg-c2-500/15 text-c2-400" : "border-ink-600 bg-ink-800 text-ink-200 hover:border-ink-400"} disabled:cursor-not-allowed disabled:opacity-25`}>
                  {p === 1 ? "C" : p}
                </button>
              );
            })}
          </div>
          <p className="hint">C is the cover. Pages {meta.data?.unchanged_pages.join(", ")} stay as printed.</p>
        </div>
        <ErrorBox error={m.error} />
        <div className="flex justify-end gap-2 border-t border-ink-700 pt-5">
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={!name || !characterId || !pages.length || m.isPending} onClick={() => m.mutate()}>{m.isPending ? "Creating" : "Create run"}</button>
        </div>
      </div>
    </Modal>
  );
}
