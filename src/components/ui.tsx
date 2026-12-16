import { useState, type ReactNode } from "react";
import type { PageStep } from "../lib/api";

const STEP_COLORS: Record<string, string> = {
  pending: "bg-slate-100 text-slate-600 ring-slate-300",
  done: "bg-green-100 text-green-800 ring-green-300",
  needs_human: "bg-amber-100 text-amber-800 ring-amber-300",
  error: "bg-red-100 text-red-800 ring-red-300",
  failed: "bg-red-100 text-red-800 ring-red-300",
  draft: "bg-slate-100 text-slate-600 ring-slate-300",
  paused: "bg-slate-200 text-slate-700 ring-slate-400",
  queued: "bg-slate-100 text-slate-600 ring-slate-300",
};
const RUNNING = "bg-blue-100 text-blue-800 ring-blue-300";

export function Badge({ value }: { value: PageStep | string }) {
  return (
    <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${STEP_COLORS[value] ?? RUNNING}`}>
      {value.replace("_", " ")}
    </span>
  );
}

export function ErrorBox({ error }: { error: unknown }) {
  if (!error) return null;
  return <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{(error as Error).message ?? String(error)}</div>;
}

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-6" onClick={onClose}>
      <div className="card w-full max-w-2xl p-5" onClick={(e) => e.stopPropagation()}>
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold">{title}</h2>
          <button className="btn-xs" onClick={onClose}>Close</button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function Collapsible({ title, children, defaultOpen = false }: { title: string; children: ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div>
      <button className="text-xs font-medium text-blue-700 hover:underline" onClick={() => setOpen(!open)}>
        {open ? "▾" : "▸"} {title}
      </button>
      {open && <div className="mt-1">{children}</div>}
    </div>
  );
}

export function Thumb({ url, label, onClick }: { url: string | null; label: string; onClick?: () => void }) {
  return (
    <figure className="min-w-0 flex-1">
      <div className="flex aspect-[2/1] items-center justify-center overflow-hidden rounded border border-slate-200 bg-slate-100">
        {url ? <img src={url} alt={label} loading="lazy" className="h-full w-full cursor-zoom-in object-contain" onClick={onClick} /> : <span className="text-[10px] text-slate-400">-</span>}
      </div>
      <figcaption className="mt-0.5 text-center text-[10px] text-slate-500">{label}</figcaption>
    </figure>
  );
}
