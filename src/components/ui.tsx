import { useEffect, useState, type ReactNode } from "react";
import { AlertCircle, ChevronRight, X } from "lucide-react";
import type { PageStep } from "../lib/api";

/* ---------- Brand ---------- */

export function Logo({ size = 28 }: { size?: number }) {
  return (
    <span className="inline-flex items-center gap-2.5">
      <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
        <circle cx="16" cy="16" r="13.5" fill="none" stroke="currentColor" strokeWidth="2.4" className="text-ink-50" />
        <path d="M11 12.2h10M9.5 16h13M11 19.8h10" stroke="#03a9f4" strokeWidth="2.4" strokeLinecap="round" />
      </svg>
      <span className="text-[19px] font-semibold tracking-[-0.03em] text-ink-50">
        Clear<span className="text-c2-500">two</span>
      </span>
    </span>
  );
}

/* ---------- Status ---------- */

type Tone = "neutral" | "run" | "ok" | "warn" | "bad" | "muted";
const TONE: Record<Tone, { dot: string; text: string; bg: string }> = {
  neutral: { dot: "bg-ink-400", text: "text-ink-200", bg: "bg-ink-800" },
  muted: { dot: "bg-ink-600", text: "text-ink-300", bg: "bg-ink-800" },
  run: { dot: "bg-run animate-pulse", text: "text-c2-400", bg: "bg-c2-500/10" },
  ok: { dot: "bg-ok", text: "text-ok", bg: "bg-ok/10" },
  warn: { dot: "bg-warn", text: "text-warn", bg: "bg-warn/10" },
  bad: { dot: "bg-bad", text: "text-bad", bg: "bg-bad/10" },
};
const STEP_TONE: Record<string, Tone> = {
  pending: "neutral", queued: "neutral", draft: "neutral", paused: "muted",
  done: "ok", approved: "ok", needs_human: "warn", waiting_credit: "warn", error: "bad", failed: "bad",
};
const LABELS: Record<string, string> = { needs_human: "Needs review", waiting_credit: "Waiting for credit", mark_done: "Mark done" };

export function toneFor(value: string): Tone { return STEP_TONE[value] ?? "run"; }

export function Badge({ value }: { value: PageStep | string }) {
  const t = TONE[toneFor(value)];
  const label = LABELS[value] ?? value.replace(/_/g, " ");
  return (
    <span className={`inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium capitalize ${t.bg} ${t.text}`}>
      <span className={`size-1.5 rounded-full ${t.dot}`} aria-hidden="true" />
      {label}
    </span>
  );
}

export function Progress({ value, total, tone = "ok" }: { value: number; total: number; tone?: "ok" | "run" }) {
  const pct = (100 * value) / Math.max(1, total);
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-ink-700" role="progressbar" aria-valuenow={value} aria-valuemax={total}>
      <div className={`h-full rounded-full transition-[width] duration-500 ease-out ${tone === "ok" ? "bg-ok" : "bg-c2-500"}`} style={{ width: `${pct}%` }} />
    </div>
  );
}

/* ---------- Layout ---------- */

export function PageHeader({ title, meta, actions, back }: { title: ReactNode; meta?: ReactNode; actions?: ReactNode; back?: ReactNode }) {
  return (
    <header className="mb-8 flex flex-wrap items-end gap-x-6 gap-y-4">
      <div className="w-full min-w-0 sm:w-auto sm:flex-1">
        {back && <div className="mb-3">{back}</div>}
        <h1 className="text-[28px] leading-tight font-semibold">{title}</h1>
        {meta && <div className="mt-2 text-[14px] text-ink-300">{meta}</div>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

export function EmptyState({ icon, title, children, action }: { icon: ReactNode; title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-start gap-4 px-8 py-14 sm:items-center sm:text-center">
      <span className="flex size-12 items-center justify-center rounded-full border border-ink-600 text-c2-400">{icon}</span>
      <div className="max-w-md">
        <h2 className="text-[17px] font-semibold">{title}</h2>
        <p className="mt-1.5 text-[14px] text-ink-300">{children}</p>
      </div>
      {action}
    </div>
  );
}

export function Skeleton({ className = "" }: { className?: string }) {
  return <div className={`animate-pulse rounded-md bg-ink-800 ${className}`} />;
}

export function ErrorBox({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <div role="alert" className="flex items-start gap-2.5 rounded-lg border border-bad/30 bg-bad/10 px-3.5 py-2.5 text-[13px] text-[#ffc2cb]">
      <AlertCircle className="mt-0.5 size-4 shrink-0 text-bad" aria-hidden="true" />
      <span>{(error as Error).message ?? String(error)}</span>
    </div>
  );
}

export function Modal({ title, onClose, children, wide = false }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const h = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", h);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { window.removeEventListener("keydown", h); document.body.style.overflow = prev; };
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/70 p-4 backdrop-blur-[2px] sm:p-10" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label={title}
        className={`w-full ${wide ? "max-w-6xl" : "max-w-2xl"} rounded-2xl border border-ink-600 bg-ink-900 shadow-[0_24px_64px_-16px_rgba(0,0,0,0.8)]`}
        onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-ink-700 px-6 py-4">
          <h2 className="text-[17px] font-semibold">{title}</h2>
          <button className="btn-ghost size-9 !px-0" onClick={onClose} aria-label="Close"><X className="size-4" /></button>
        </div>
        <div className="p-6">{children}</div>
      </div>
    </div>
  );
}

export function Collapsible({ title, children, defaultOpen = false }: { title: string; children: ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div>
      <button className="inline-flex items-center gap-1 text-[12px] font-medium text-c2-400 hover:text-c2-500" onClick={() => setOpen(!open)} aria-expanded={open}>
        <ChevronRight className={`size-3.5 transition-transform duration-150 ${open ? "rotate-90" : ""}`} aria-hidden="true" />
        {title}
      </button>
      {open && <div className="mt-2">{children}</div>}
    </div>
  );
}

export function Thumb({ url, label, onClick, highlight = false }: { url: string | null; label: string; onClick?: () => void; highlight?: boolean }) {
  return (
    <figure className="min-w-0 flex-1">
      <button type="button" disabled={!url} onClick={onClick}
        className={`group flex aspect-[2/1] w-full items-center justify-center overflow-hidden rounded-md border bg-ink-800 transition-colors duration-150 enabled:cursor-zoom-in enabled:hover:border-c2-500 ${highlight ? "border-ok/60" : "border-ink-700"}`}
        aria-label={url ? `Open ${label}` : `${label}: not yet`}>
        {url ? <img src={url} alt="" loading="lazy" className="h-full w-full object-contain" /> : <span className="size-1.5 rounded-full bg-ink-600" aria-hidden="true" />}
      </button>
      <figcaption className="mt-1.5 text-center text-[11px] text-ink-400 capitalize">{label}</figcaption>
    </figure>
  );
}
