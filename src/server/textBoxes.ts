/**
 * Where the story text sits on each page.
 *
 * The text is live text in the source PDF, drawn on top of the art. The pipeline never sees it in
 * the images, so without this the new character (or a cloud) can end up right behind a line of
 * text. This reads the text positions from the PDF (pdf.js), finds the page's art image and its
 * placement, and returns the body-text boxes in the art's pixel space. Big display lettering
 * (DIG, HERE I AM) is left out: on some pages the characters stand in front of it by design.
 */
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import * as pdfjsWorker from "pdfjs-dist/legacy/build/pdf.worker.mjs";
import { bookConfig, pageConfig } from "./config";
import { storage } from "./storage";

(globalThis as { pdfjsWorker?: unknown }).pdfjsWorker ??= pdfjsWorker;

/** A box in the page art's pixels (top-left origin). */
export interface Box { x0: number; y0: number; x1: number; y1: number }

/** Lines taller than this share of the art's height are display lettering, not body text. */
const BODY_MAX_H = 0.07;
/** Padding around each text line, as a share of the art's width. */
export const TEXT_PAD = 0.012;

type M = [number, number, number, number, number, number];
const mul = (m: M, n: M): M => [
  m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5],
];
const apply = (m: M, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

/**
 * Body-text boxes of one PDF page, as fractions (0..1) of the page's largest image (the art).
 * Returns null when the page has no image.
 */
export async function textBoxesFromPdf(pdf: Uint8Array, pageNumber: number): Promise<Box[] | null> {
  const task = pdfjs.getDocument({ data: pdf.slice(), disableFontFace: true, useSystemFonts: false, verbosity: 0 });
  const doc = await task.promise;
  try {
    const page = await doc.getPage(pageNumber);
    // ---- the art: the largest image, with the transform it is painted with
    const ops = await page.getOperatorList();
    const O = pdfjs.OPS;
    let ctm: M = [1, 0, 0, 1, 0, 0];
    const stack: M[] = [];
    let art: { x0: number; y0: number; x1: number; y1: number; area: number } | null = null;
    for (let i = 0; i < ops.fnArray.length; i++) {
      const fn = ops.fnArray[i], args = ops.argsArray[i] as unknown[];
      if (fn === O.save) stack.push(ctm);
      else if (fn === O.restore) ctm = stack.pop() ?? ctm;
      else if (fn === O.transform) ctm = mul(args as M, ctm);
      else if (fn === O.paintFormXObjectBegin) { stack.push(ctm); if (Array.isArray(args[0])) ctm = mul(args[0] as M, ctm); }
      else if (fn === O.paintFormXObjectEnd) ctm = stack.pop() ?? ctm;
      else if (fn === O.paintImageXObject || fn === O.paintInlineImageXObject || fn === O.paintImageMaskXObject) {
        const pts = [apply(ctm, 0, 0), apply(ctm, 1, 0), apply(ctm, 0, 1), apply(ctm, 1, 1)];
        const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
        const r = { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys), area: 0 };
        r.area = (r.x1 - r.x0) * (r.y1 - r.y0);
        if (!art || r.area > art.area) art = r;
      }
    }
    if (!art || art.area <= 0) return null;
    // ---- the text lines, in the same (PDF user) space
    const tc = await page.getTextContent();
    const aw = art.x1 - art.x0, ah = art.y1 - art.y0;
    const out: Box[] = [];
    for (const it of tc.items as Array<{ str?: string; transform?: number[]; width?: number; height?: number }>) {
      if (!it.str?.trim() || !it.transform) continue;
      const [a, b, c, d, e, f] = it.transform;
      const size = Math.hypot(c, d) || it.height || 0;
      if (!size || size / ah > BODY_MAX_H) continue;
      const w = it.width ?? 0;
      const ux = Math.hypot(a, b) ? [a / Math.hypot(a, b), b / Math.hypot(a, b)] : [1, 0];
      const uy = Math.hypot(c, d) ? [c / Math.hypot(c, d), d / Math.hypot(c, d)] : [0, 1];
      // baseline origin, run along the text direction, ascent ~0.85em up, descent ~0.25em down
      const corners: Array<[number, number]> = [];
      for (const along of [0, w]) for (const up of [-0.25 * size, 0.85 * size])
        corners.push([e + ux[0] * along + uy[0] * up, f + ux[1] * along + uy[1] * up]);
      const xs = corners.map((p) => p[0]), ys = corners.map((p) => p[1]);
      // to fractions of the art, top-left origin (PDF y grows upward)
      out.push({
        x0: (Math.min(...xs) - art.x0) / aw, x1: (Math.max(...xs) - art.x0) / aw,
        y0: (art.y1 - Math.max(...ys)) / ah, y1: (art.y1 - Math.min(...ys)) / ah,
      });
    }
    return out.filter((r) => r.x1 > 0 && r.y1 > 0 && r.x0 < 1 && r.y0 < 1);
  } finally {
    await task.destroy();
  }
}

const cache = new Map<string, Promise<Uint8Array>>();
const pageCache = new Map<string, Promise<Box[]>>();

/**
 * Body-text boxes of a book page in the art's pixels (page_w x page_h of pages.json), padded.
 * Empty when the PDF cannot be read: the pipeline then runs as before.
 */
export async function pageTextBoxes(page: number): Promise<Box[]> {
  const src = bookConfig().source_pdf;
  const key = `${src}#${page}`;
  if (!pageCache.has(key)) {
    pageCache.set(key, (async () => {
      try {
        if (!cache.has(src)) cache.set(src, storage().download(src));
        const fr = await textBoxesFromPdf(await cache.get(src)!, page);
        if (!fr) return [];
        const { page_w: W, page_h: H } = pageConfig(page).map;
        const pad = TEXT_PAD * W;
        return fr.map((r) => ({
          x0: Math.max(0, Math.floor(r.x0 * W - pad)), y0: Math.max(0, Math.floor(r.y0 * H - pad)),
          x1: Math.min(W, Math.ceil(r.x1 * W + pad)), y1: Math.min(H, Math.ceil(r.y1 * H + pad)),
        }));
      } catch {
        cache.delete(src);
        return [];
      }
    })());
  }
  return pageCache.get(key)!;
}

/** 0/1 mask of the text boxes at W x H (boxes given at bw x bh are scaled). */
export function boxMask(boxes: Box[], W: number, H: number, bw = W, bh = H): Uint8Array {
  const m = new Uint8Array(W * H);
  const sx = W / bw, sy = H / bh;
  for (const b of boxes)
    for (let y = Math.max(0, Math.floor(b.y0 * sy)); y < Math.min(H, Math.ceil(b.y1 * sy)); y++)
      m.fill(1, y * W + Math.max(0, Math.floor(b.x0 * sx)), y * W + Math.min(W, Math.ceil(b.x1 * sx)));
  return m;
}

/** The text boxes in the coordinates of the page's gen_input canvas (what the image model sees). */
export function boxesInGenInput(page: number, boxes: Box[]): Box[] {
  const { x0, y0, s, ox, oy, size } = pageConfig(page).map;
  const [gw, gh] = size.split("x").map(Number);
  return boxes
    .map((b) => ({ x0: (b.x0 - x0) * s + ox, y0: (b.y0 - y0) * s + oy, x1: (b.x1 - x0) * s + ox, y1: (b.y1 - y0) * s + oy }))
    .map((b) => ({ x0: Math.max(0, Math.round(b.x0)), y0: Math.max(0, Math.round(b.y0)), x1: Math.min(gw, Math.round(b.x1)), y1: Math.min(gh, Math.round(b.y1)) }))
    .filter((b) => b.x1 > b.x0 && b.y1 > b.y0);
}

/** Union of touching/overlapping boxes (text lines of one paragraph become one block). */
export function mergeBoxes(boxes: Box[]): Box[] {
  let out = boxes.map((b) => ({ ...b }));
  let merged = true;
  while (merged) {
    merged = false;
    const next: Box[] = [];
    for (const b of out) {
      const hit = next.find((a) => a.x0 <= b.x1 && b.x0 <= a.x1 && a.y0 <= b.y1 && b.y0 <= a.y1);
      if (hit) { hit.x0 = Math.min(hit.x0, b.x0); hit.y0 = Math.min(hit.y0, b.y0); hit.x1 = Math.max(hit.x1, b.x1); hit.y1 = Math.max(hit.y1, b.y1); merged = true; }
      else next.push(b);
    }
    out = next;
  }
  return out;
}

/** Plain sentence for prompts: the text areas inside the gen_input canvas. */
export function textAreaClause(genBoxes: Box[]): string {
  const blocks = mergeBoxes(genBoxes);
  if (!blocks.length) return "";
  const areas = blocks.map((u) => `x ${u.x0}-${u.x1}, y ${u.y0}-${u.y1}`).join(" and ");
  return ` The story text of the book is printed over ${blocks.length > 1 ? "these areas" : "the area"} of image 1 (pixels): ${areas}. No part of the character (hair, bun, hair accessories, raised hands, held objects) may reach into ${blocks.length > 1 ? "them" : "it"}; keep ${blocks.length > 1 ? "them" : "it"} empty white, and keep the character no taller than in image 1.`;
}
