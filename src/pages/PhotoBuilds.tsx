import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { age, api, fmtUsd } from "../lib/api";
import { Badge, Collapsible, EmptyState, ErrorBox, Modal, PageHeader, Skeleton } from "../components/ui";
import { useRunBadge } from "../components/credit";
import { ArrowLeft, Camera, Flag, ImageIcon, Plus, RotateCcw, Upload } from "lucide-react";

type Kind = "boy" | "girl" | "girl_hijab";
const PHOTO_ACCEPT = "image/jpeg,image/png,image/heic,image/heif,image/webp,image/avif,.jpg,.jpeg,.png,.heic,.heif,.webp,.avif";
const KIND_LABEL: Record<Kind, string> = { boy: "Boy", girl: "Girl", girl_hijab: "Girl with hijab" };
const KIND_HINT: Record<Kind, string> = {
  boy: "Face, hair and skin tone from the photo, the book boy's outfit.",
  girl: "Face, hair and skin tone from the photo, Zainab's outfit.",
  girl_hijab: "Face and skin tone from the photo, Zainab's hijab and outfit.",
};
const STEP_LABEL: Record<string, string> = {
  enhance: "Enhancing photo", review_enhance: "Enhancing photo", analyze: "Checking photo", template: "Loading template", portrait: "Drawing portraits", review_portrait: "Drawing portraits",
  body: "Fitting the outfit", review_body: "Fitting the outfit", probe: "Test pages", review_probe: "Test pages",
  confirm: "Waiting for your approval", store: "Saving character", review_store: "Saving character", done: "Done", failed: "Failed",
};

interface Entry { id: string; name: string; kind: Kind; status: string; step: string; order_ref: string | null; created_at: string; finished_at: string | null }
interface Scores { likeness: number; style: number; quality: number }
interface Candidate { job: string; path?: string; locked_path?: string; mask_path?: string; page?: number; scores?: Scores; problems?: string[]; error?: string; stats?: Record<string, number | boolean> }
interface Build extends Entry {
  source: "dashboard" | "order" | "template";
  photos: string[]; photos_original?: string[]; photos_deleted: boolean; updated_at: string; description: string; measured: { skin: string | null; hair: string | null };
  round: number; portraits: Candidate[]; portrait: string | null; portrait_scores: Scores | null; bodies: Candidate[];
  ref_full: string | null; ref_outfit: string | null; body_scores: Scores | null; probes: Candidate[]; flags: string[];
  character_id: string | null; run_id: string | null; error: string | null; cost_usd: number; log: Array<{ at: string; message: string }>;
  template: { slug: string; full: string } | null; review_retries: number;
}

export default function PhotoBuilds() {
  const q = useQuery({ queryKey: ["builds"], queryFn: () => api<{ builds: Entry[] }>("builds"), refetchInterval: 5_000 });
  const [open, setOpen] = useState(false);
  const badge = useRunBadge();
  const list = q.data?.builds ?? [];
  const add = <button className="btn-primary" onClick={() => setOpen(true)}><Plus className="size-4" aria-hidden="true" />From a photo</button>;
  return (
    <div>
      <PageHeader title="Characters from photos" meta={<span>A buyer's photo becomes a book character in the book's outfit. Shop orders appear here too.</span>} actions={<><MakeBoyTemplate />{add}</>} />
      <ErrorBox error={q.error} />
      {q.isLoading ? <Skeleton className="h-40" /> : list.length === 0 ? (
        <div className="card">
          <EmptyState icon={<Camera className="size-5" />} title="No photo characters yet" action={add}>
            Upload a clear photo of a child's face and choose Boy, Girl or Girl with hijab. Claude checks the photo, draws the child in the book's style, fits the head on the locked outfit and tests two pages before the book starts.
          </EmptyState>
        </div>
      ) : (
        <div className="card divide-y divide-ink-700">
          {list.map((b) => (
            <Link key={b.id} to={`/photo/${b.id}`} className="flex items-center gap-4 px-5 py-4 transition-colors duration-150 hover:bg-ink-800">
              <div className="min-w-0 flex-1">
                <p className="truncate font-semibold">{b.name.toUpperCase()} <span className="font-normal text-ink-400">· {KIND_LABEL[b.kind]}</span></p>
                <p className="mt-0.5 text-[12px] text-ink-400">{b.order_ref ? `Order ${b.order_ref} · ` : ""}{age(b.created_at)} ago</p>
              </div>
              <span className="hidden text-[13px] text-ink-300 sm:inline">{STEP_LABEL[b.step] ?? b.step}</span>
              <Badge value={b.status === "awaiting_review" ? "needs_human" : badge(b.status)} />
            </Link>
          ))}
        </div>
      )}
      {open && <NewBuild onClose={() => setOpen(false)} />}
    </div>
  );
}

/** The boy has no ready-made template: build it from the book's own boy (page 6), then approve it. */
export function MakeBoyTemplate() {
  const qc = useQueryClient();
  const m = useMutation({
    mutationFn: () => api<{ build: Build }>("builds", { json: { action: "make-template", kind: "boy" } }),
    onSuccess: (r) => { qc.invalidateQueries({ queryKey: ["builds"] }); window.location.assign(`/photo/${r.build.id}`); },
  });
  return (
    <span className="inline-flex flex-col items-end gap-1">
      <button className="btn" disabled={m.isPending} onClick={() => m.mutate()}>{m.isPending ? "Starting" : "Make the boy template from the book"}</button>
      {m.error && <span className="text-[12px] text-bad">{(m.error as Error).message}</span>}
    </span>
  );
}

function NewBuild({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [kind, setKind] = useState<Kind>("girl");
  const [photo, setPhoto] = useState<File | null>(null);
  const m = useMutation({
    mutationFn: async () => {
      if (!photo) throw new Error("Choose a photo.");
      if (photo.size > 15 * 1024 * 1024) throw new Error("The photo is larger than 15 MB.");
      // the server reads the real format from the bytes and converts it to PNG
      const data = await new Promise<string>((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result));
        r.onerror = () => reject(new Error("Could not read the file."));
        r.readAsDataURL(photo);
      });
      return api<{ build: Build }>("builds", { json: { action: "create", name, kind, photos: [data] } });
    },
    onSuccess: (r) => { qc.invalidateQueries({ queryKey: ["builds"] }); onClose(); window.location.assign(`/photo/${r.build.id}`); },
  });
  return (
    <Modal title="New character from a photo" onClose={onClose}>
      <div className="space-y-5">
        <div>
          <label className="label" htmlFor="child-name">Child's name (printed on the cover)</label>
          <input id="child-name" className="input uppercase" value={name} onChange={(e) => setName(e.target.value)} placeholder="AMINA" maxLength={24} />
        </div>
        <fieldset>
          <legend className="label">Outfit</legend>
          <div className="grid gap-2 sm:grid-cols-3">
            {(Object.keys(KIND_LABEL) as Kind[]).map((k) => (
              <label key={k} className={`cursor-pointer rounded-lg border p-3 text-[13px] transition-colors duration-150 ${kind === k ? "border-c2-500 bg-c2-500/10" : "border-ink-600 bg-ink-800 hover:border-ink-400"}`}>
                <input type="radio" name="kind" className="sr-only" checked={kind === k} onChange={() => setKind(k)} />
                <span className="block font-semibold text-ink-50">{KIND_LABEL[k]}</span>
                <span className="mt-1 block text-ink-300">{KIND_HINT[k]}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <div>
          <span className="label">Photo of the child</span>
          <label className={`flex h-28 cursor-pointer flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed px-3 text-center text-[12px] transition-colors duration-150 focus-within:border-c2-500 hover:border-c2-500 ${photo ? "border-ok/50 bg-ok/5 text-ink-200" : "border-ink-600 bg-ink-800 text-ink-300"}`}>
            <input type="file" accept={PHOTO_ACCEPT} className="sr-only" onChange={(e) => setPhoto(e.target.files?.[0] ?? null)} />
            <Upload className={`size-4 ${photo ? "text-ok" : "text-c2-400"}`} aria-hidden="true" />
            <span className="max-w-full truncate">{photo ? photo.name : "A clear, well-lit photo of the face, looking at the camera"}</span>
          </label>
          <p className="hint">JPEG, PNG, HEIC/HEIF (iPhone), WebP or AVIF, up to 15 MB. Only the face, hair and skin tone are used. The photo is stored as PNG and deleted automatically after the retention period in Settings.</p>
        </div>
        <ErrorBox error={m.error} />
        <div className="flex justify-end gap-2 border-t border-ink-700 pt-5">
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={m.isPending || !name.trim() || !photo} onClick={() => m.mutate()}>{m.isPending ? "Uploading" : "Build character"}</button>
        </div>
      </div>
    </Modal>
  );
}

export function PhotoBuildDetail() {
  const { id = "" } = useParams();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["build", id], queryFn: () => api<{ build: Build; urls: Record<string, string> }>(`builds?id=${id}`), refetchInterval: 5_000 });
  const badge = useRunBadge();
  const [zoom, setZoom] = useState<string | null>(null);
  const [noteText, setNoteText] = useState("");
  const act = useMutation({
    mutationFn: (action: "confirm" | "retry" | "restart") => api("builds", { json: { id, action, note: noteText || null } }),
    // show the new state at once (the server answers with the updated build), then refetch the signed URLs
    onSuccess: (r: { build: Build }) => {
      qc.setQueryData(["build", id], (old: { build: Build; urls: Record<string, string> } | undefined) => (old ? { ...old, build: r.build } : old));
      qc.invalidateQueries({ queryKey: ["build", id] });
    },
  });
  const busy = act.isPending;
  const settingsQ = useQuery({ queryKey: ["settings"], queryFn: () => api<{ settings: { build: { auto_start_run: boolean } } }>("settings") });
  const autoStart = settingsQ.data?.settings.build.auto_start_run ?? true;
  if (q.isLoading) return <Skeleton className="h-96" />;
  if (!q.data) return <ErrorBox error={q.error} />;
  const { build: b, urls } = q.data;
  const stuckSaving = b.status === "running" && (b.step === "store" || b.step === "review_store") && Date.now() - Date.parse(b.updated_at) > 3 * 60_000;
  const u = (p?: string | null) => (p ? urls[p] ?? null : null);
  const img = (p: string | null | undefined, label: string, sub?: string) => (
    <figure className="min-w-0">
      <button type="button" disabled={!u(p)} onClick={() => setZoom(u(p))} aria-label={`Open ${label}`}
        className="flex aspect-square w-full items-center justify-center overflow-hidden rounded-lg border border-ink-700 bg-white enabled:cursor-zoom-in enabled:hover:border-c2-500">
        {u(p) ? <img src={u(p)!} alt="" className="h-full w-full object-contain" /> : <ImageIcon className="size-6 text-ink-400" aria-hidden="true" />}
      </button>
      <figcaption className="mt-1.5 text-[12px] text-ink-300">{label}{sub && <span className="block text-ink-400">{sub}</span>}</figcaption>
    </figure>
  );
  const sc = (s?: Scores | null) => (s ? `likeness ${s.likeness} · style ${s.style} · quality ${s.quality}` : undefined);
  return (
    <div>
      <PageHeader
        back={<Link to="/photo" className="inline-flex items-center gap-1 text-[13px] text-ink-300 hover:text-ink-50"><ArrowLeft className="size-4" aria-hidden="true" />Characters from photos</Link>}
        title={<>{b.name.toUpperCase()} <span className="font-normal text-ink-400">· {KIND_LABEL[b.kind]}</span></>}
        meta={<span>{STEP_LABEL[b.step] ?? b.step}{b.order_ref ? ` · Order ${b.order_ref}` : ""} · round {b.round} · {fmtUsd(b.cost_usd)} Claude</span>}
        actions={<Badge value={b.status === "awaiting_review" ? "needs_human" : badge(b.status)} />}
      />
      {b.error && <div className="mb-4 rounded-lg border border-bad/40 bg-bad/10 p-4 text-[14px] text-bad">{b.error}</div>}
      {b.flags.length > 0 && (
        <div className="mb-4 rounded-lg border border-warn/40 bg-warn/10 p-4 text-[13px] text-warn">
          {b.flags.map((f, i) => <p key={i} className="flex gap-2"><Flag className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />{f}</p>)}
        </div>
      )}
      <ErrorBox error={act.error} />
      <div className="mb-6 flex flex-wrap gap-2">
        {b.status === "awaiting_review" && <>
          <button className="btn-primary" disabled={busy} onClick={() => act.mutate("confirm")}>{busy && act.variables === "confirm" ? "Approving…" : b.source === "template" ? "Approve and save the template" : autoStart ? "Approve and start the book" : "Approve and save to Characters"}</button>
          <input className="input max-w-sm" value={noteText} onChange={(e) => setNoteText(e.target.value)} placeholder="What to change, e.g. her curls are tighter in the photo" />
          <button className="btn" disabled={busy} onClick={() => act.mutate("retry")}>{busy && act.variables === "retry" ? "Starting…" : "Try again"}</button>
        </>}
        {b.status === "failed" && /Template character "/.test(b.error ?? "") && <MakeBoyTemplate />}
        {stuckSaving && <button className="btn" disabled={busy} onClick={() => act.mutate("restart")}><RotateCcw className="size-4" aria-hidden="true" />Restart the save</button>}
        {b.status === "failed" && !b.photos_deleted && <button className="btn" disabled={busy} onClick={() => act.mutate("restart")}><RotateCcw className="size-4" aria-hidden="true" />Restart</button>}
        {b.run_id && <Link className="btn" to={`/runs/${b.run_id}`}>Open the book run</Link>}
        {b.status === "running" && (b.step === "store" || b.step === "review_store") && (
          <p className="self-center text-[13px] text-ink-300">{stuckSaving ? "Still saving after 3 minutes. Restart the save to queue the dd-store copy again." : "Approved. n8n (dd-store) is copying the two images into the characters folder; this page updates by itself, usually within a minute or two."}</p>
        )}
      </div>

      <section className="card mb-6 p-5">
        <h2 className="mb-4 text-[15px] font-semibold">Result</h2>
        <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
          {b.source === "template" ? <>
            {img(b.ref_full, "Full body", sc(b.body_scores))}
            {img(b.ref_outfit, "Outfit")}
          </> : <>
            {img(b.photos_deleted ? null : b.photos[0], b.photos_deleted ? "Photo (deleted)" : b.photos_original && b.photos_original[0] !== b.photos[0] ? "Buyer's photo (enhanced)" : "Buyer's photo")}
            {img(b.portrait, "Portrait", sc(b.portrait_scores))}
            {img(b.ref_full, "Full body (outfit locked)", sc(b.body_scores))}
            {img(b.template?.full, `Template: ${b.template?.slug ?? "-"}`)}
          </>}
        </div>
        {b.description && <p className="mt-4 text-[13px] leading-relaxed text-ink-300"><span className="text-ink-400">Look: </span>{b.description}</p>}
        {(b.measured.skin || b.measured.hair) && (
          <p className="mt-2 flex items-center gap-3 text-[12px] text-ink-400">
            Measured from the photo:
            {b.measured.skin && <span className="inline-flex items-center gap-1.5"><span className="size-3 rounded-full border border-ink-600" style={{ background: b.measured.skin }} />skin {b.measured.skin}</span>}
            {b.measured.hair && <span className="inline-flex items-center gap-1.5"><span className="size-3 rounded-full border border-ink-600" style={{ background: b.measured.hair }} />hair {b.measured.hair}</span>}
          </p>
        )}
      </section>

      {b.probes.length > 0 && (
        <section className="card mb-6 p-5">
          <h2 className="mb-4 text-[15px] font-semibold">Test pages</h2>
          <div className="grid grid-cols-2 gap-4 md:grid-cols-4">{b.probes.map((c) => <div key={c.job}>{img(c.path, `Page ${c.page}`, c.error ?? sc(c.scores))}</div>)}</div>
        </section>
      )}

      {(b.portraits.length > 0 || b.bodies.length > 0) && (
        <section className="card mb-6 p-5">
          <h2 className="mb-4 text-[15px] font-semibold">Latest candidates</h2>
          <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
            {b.portraits.map((c) => <div key={c.job}>{img(c.path, `Portrait ${c.job.split("_").pop()}`, c.error ?? sc(c.scores))}</div>)}
            {b.bodies.map((c) => <div key={c.job}>{img(c.locked_path ?? c.path, `${b.source === "template" ? "Template" : "Body"} ${c.job.split("_").pop()}`, c.error ?? sc(c.scores) ?? (c.problems ?? []).join(" "))}</div>)}
          </div>
        </section>
      )}

      <section className="card p-5">
        <Collapsible title={`Log (${b.log.length})`}>
          <ol className="space-y-2 text-[12px]">
            {[...b.log].reverse().map((l, i) => <li key={i} className="whitespace-pre-wrap text-ink-300"><span className="num text-ink-400">{new Date(l.at).toLocaleTimeString()}</span> {l.message}</li>)}
          </ol>
        </Collapsible>
      </section>

      {zoom && <Modal title="Image" onClose={() => setZoom(null)} wide><img src={zoom} alt="" className="mx-auto max-h-[75vh] bg-white object-contain" /></Modal>}
    </div>
  );
}
