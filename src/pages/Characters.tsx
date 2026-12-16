import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, uploadTo } from "../lib/api";
import { Badge, ErrorBox, Modal } from "../components/ui";

interface Character { id: string; slug: string; display_name: string; pronoun: string; description: string; ref_full_path: string; ref_outfit_path: string; created_at: string; refs_status: string }

const slugify = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

export default function Characters() {
  const q = useQuery({ queryKey: ["characters"], queryFn: () => api<{ characters: Character[] }>("characters"), refetchInterval: 10_000 });
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold">Characters</h1>
        <button className="btn-primary" onClick={() => setOpen(true)}>New character</button>
      </div>
      <ErrorBox error={q.error} />
      <div className="card divide-y divide-slate-100">
        {q.data?.characters.length === 0 && <p className="p-4 text-sm text-slate-500">No characters yet.</p>}
        {q.data?.characters.map((c) => <CharacterRow key={c.id} c={c} />)}
      </div>
      {open && <NewCharacter onClose={() => setOpen(false)} />}
    </div>
  );
}

function CharacterRow({ c }: { c: Character }) {
  const urls = useQuery({
    queryKey: ["char-urls", c.id, c.refs_status],
    enabled: c.refs_status === "done",
    queryFn: async () => Promise.all([c.ref_full_path, c.ref_outfit_path].map((p) => api<{ url: string }>(`signed-url?path=${encodeURIComponent(p)}`).then((r) => r.url))),
    staleTime: 50 * 60_000,
  });
  return (
    <div className="flex items-start gap-4 p-4">
      <div className="flex gap-2">
        {[0, 1].map((i) => (
          <div key={i} className="flex h-24 w-16 items-center justify-center overflow-hidden rounded border bg-slate-50">
            {urls.data?.[i] ? <img src={urls.data[i]} className="h-full w-full object-contain" /> : <span className="text-[10px] text-slate-400">{i ? "outfit" : "full"}</span>}
          </div>
        ))}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="font-semibold">{c.display_name}</span>
          <code className="text-xs text-slate-500">{c.slug}</code>
          <span className="text-xs text-slate-500">({c.pronoun})</span>
          <span className="text-xs text-slate-500">refs:</span> <Badge value={c.refs_status} />
        </div>
        <p className="mt-1 text-sm text-slate-700">{c.description}</p>
      </div>
    </div>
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
      <div className="grid grid-cols-2 gap-4">
        <div>
          <label className="label">Display name (as printed)</label>
          <input className="input uppercase" value={f.display_name} onChange={set("display_name")} placeholder="ZAINAB" />
        </div>
        <div>
          <label className="label">Slug</label>
          <input className="input" value={f.slug} onChange={(e) => { setSlugTouched(true); set("slug")(e); }} placeholder="zainab-a-hijab" />
          <p className="mt-1 text-xs text-slate-500">"girl", "brand" and existing slugs are blocked.</p>
        </div>
        <div>
          <label className="label">Pronoun</label>
          <select className="input" value={f.pronoun} onChange={set("pronoun")}><option value="she">she</option><option value="he">he</option></select>
        </div>
        <div />
        <div className="col-span-2">
          <label className="label">Description (repeated in every prompt)</label>
          <textarea className="input h-24" value={f.description} onChange={set("description")} placeholder="a 7-year-old girl with warm brown skin, a soft pink hijab, …" />
        </div>
        <div>
          <label className="label">Full-body image (PNG, plain background)</label>
          <input type="file" accept="image/png" onChange={(e) => setFull(e.target.files?.[0] ?? null)} className="text-sm" />
        </div>
        <div>
          <label className="label">Outfit image (PNG, plain background)</label>
          <input type="file" accept="image/png" onChange={(e) => setOutfit(e.target.files?.[0] ?? null)} className="text-sm" />
        </div>
      </div>
      <div className="mt-4 space-y-3">
        <ErrorBox error={m.error} />
        <p className="text-xs text-slate-500">On save the images go to pipeline-runs/uploads/…, then a dd-store job copies them to pipeline-assets/characters/&lt;slug&gt;/.</p>
        <button className="btn-primary" disabled={m.isPending || !f.display_name || !f.slug || !f.description} onClick={() => m.mutate()}>
          {m.isPending ? "Saving…" : "Save character"}
        </button>
      </div>
    </Modal>
  );
}
