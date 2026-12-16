import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, uploadTo } from "../lib/api";
import { Badge, EmptyState, ErrorBox, Modal, PageHeader, Skeleton } from "../components/ui";
import { ImageIcon, Plus, Upload, Users } from "lucide-react";

interface Character { id: string; slug: string; display_name: string; pronoun: string; description: string; ref_full_path: string; ref_outfit_path: string; created_at: string; refs_status: string }

const slugify = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

export default function Characters() {
  const q = useQuery({ queryKey: ["characters"], queryFn: () => api<{ characters: Character[] }>("characters"), refetchInterval: 10_000 });
  const [open, setOpen] = useState(false);
  const list = q.data?.characters ?? [];
  const add = <button className="btn-primary" onClick={() => setOpen(true)}><Plus className="size-4" aria-hidden="true" />New character</button>;
  return (
    <div>
      <PageHeader title="Characters" meta={list.length > 0 && <span><span className="num text-ink-50">{list.length}</span> {list.length === 1 ? "character" : "characters"} ready to cast in a run</span>} actions={add} />
      <ErrorBox error={q.error} />
      {q.isLoading ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-64" />)}</div>
      ) : list.length === 0 ? (
        <div className="card">
          <EmptyState icon={<Users className="size-5" />} title="No characters yet" action={add}>
            Each child in a book is a character: a name as printed, a short description repeated in every prompt, and two PNG references (full body and outfit).
          </EmptyState>
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {list.map((c) => <CharacterCard key={c.id} c={c} />)}
        </div>
      )}
      {open && <NewCharacter onClose={() => setOpen(false)} />}
    </div>
  );
}

function CharacterCard({ c }: { c: Character }) {
  const urls = useQuery({
    queryKey: ["char-urls", c.id, c.refs_status],
    enabled: c.refs_status === "done",
    queryFn: async () => Promise.all([c.ref_full_path, c.ref_outfit_path].map((p) => api<{ url: string }>(`signed-url?path=${encodeURIComponent(p)}`).then((r) => r.url))),
    staleTime: 50 * 60_000,
  });
  return (
    <article className="card flex flex-col overflow-hidden">
      <div className="grid grid-cols-2 gap-px bg-ink-700">
        {[0, 1].map((i) => (
          <figure key={i} className="relative flex aspect-[3/4] items-center justify-center bg-ink-850">
            {urls.data?.[i]
              ? <img src={urls.data[i]} alt={`${c.display_name} ${i ? "outfit" : "full body"} reference`} className="h-full w-full object-contain p-3" />
              : <ImageIcon className="size-6 text-ink-600" aria-hidden="true" />}
            <figcaption className="absolute bottom-3 left-3 rounded-full bg-ink-950/80 px-2 py-0.5 text-[11px] text-ink-300">{i ? "Outfit" : "Full body"}</figcaption>
          </figure>
        ))}
      </div>
      <div className="flex flex-1 flex-col gap-3 p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="truncate text-[17px] font-semibold">{c.display_name}</h2>
            <p className="mt-0.5 text-[12px] text-ink-400"><code>{c.slug}</code> · {c.pronoun}</p>
          </div>
          <Badge value={c.refs_status} />
        </div>
        <p className="line-clamp-4 text-[13px] leading-relaxed text-ink-300" title={c.description}>{c.description}</p>
      </div>
    </article>
  );
}

function NewCharacter({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState({ display_name: "", slug: "", pronoun: "she", description: "" });
  const [slugTouched, setSlugTouched] = useState(false);
  const [full, setFull] = useState<File | null>(null);
  const [outfit, setOutfit] = useState<File | null>(null);
  const m = useMutation({
    mutationFn: async () => {
      if (!full || !outfit) throw new Error("Both images are required.");
      if (full.type !== "image/png" || outfit.type !== "image/png") throw new Error("Images must be PNG.");
      const urls = await api("characters", { json: { action: "upload-urls", slug: f.slug } });
      await uploadTo(urls.full, full);
      await uploadTo(urls.outfit, outfit);
      return api("characters", { json: { ...f, upload_full_path: urls.full.path, upload_outfit_path: urls.outfit.path } });
    },
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["characters"] }); onClose(); },
  });
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
    const v = e.target.value;
    setF((o) => ({ ...o, [k]: v, ...(k === "display_name" && !slugTouched ? { slug: slugify(v) } : {}) }));
  };
  return (
    <Modal title="New character" onClose={onClose}>
      <div className="grid gap-5 sm:grid-cols-2">
        <div>
          <label className="label">Display name (as printed)</label>
          <input className="input uppercase" value={f.display_name} onChange={set("display_name")} placeholder="ZAINAB" />
        </div>
        <div>
          <label className="label">Slug</label>
          <input className="input" value={f.slug} onChange={(e) => { setSlugTouched(true); set("slug")(e); }} placeholder="zainab-a-hijab" />
          <p className="hint">"girl", "brand" and existing slugs are blocked.</p>
        </div>
        <div>
          <label className="label">Pronoun</label>
          <select className="input" value={f.pronoun} onChange={set("pronoun")}><option value="she">she</option><option value="he">he</option></select>
        </div>
        <div />
        <div className="sm:col-span-2">
          <label className="label">Description (repeated in every prompt)</label>
          <textarea className="input h-24" value={f.description} onChange={set("description")} placeholder="a 7-year-old girl with warm brown skin, a soft pink hijab, …" />
        </div>
        <div>
          <span className="label">Full-body reference</span>
          <FilePick file={full} onPick={setFull} />
        </div>
        <div>
          <span className="label">Outfit reference</span>
          <FilePick file={outfit} onPick={setOutfit} />
        </div>
      </div>
      <div className="mt-6 space-y-4">
        <ErrorBox error={m.error} />
        <p className="hint">On save the images go to pipeline-runs/uploads/, then a dd-store job copies them to pipeline-assets/characters/&lt;slug&gt;/.</p>
        <div className="flex justify-end gap-2 border-t border-ink-700 pt-5">
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={m.isPending || !f.display_name || !f.slug || !f.description} onClick={() => m.mutate()}>
            {m.isPending ? "Saving" : "Save character"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function FilePick({ file, onPick }: { file: File | null; onPick: (f: File | null) => void }) {
  return (
    <label className={`flex h-24 cursor-pointer flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed px-3 text-center text-[12px] transition-colors duration-150 focus-within:border-c2-500 hover:border-c2-500 ${file ? "border-ok/50 bg-ok/5 text-ink-200" : "border-ink-600 bg-ink-800 text-ink-300"}`}>
      <input type="file" accept="image/png" className="sr-only" onChange={(e) => onPick(e.target.files?.[0] ?? null)} />
      <Upload className={`size-4 ${file ? "text-ok" : "text-c2-400"}`} aria-hidden="true" />
      <span className="max-w-full truncate">{file ? file.name : "Choose a PNG on a plain background"}</span>
    </label>
  );
}
