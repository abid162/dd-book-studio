/**
 * Background lock for the final render.
 *
 * The final pass is a full-page image edit, and the image model redraws the whole page: it zooms
 * and shifts the scene slightly, moves clouds and invents trees, sometimes right behind the story
 * text. The text and the lettering are live text in the PDF, so anything new behind them shows.
 *
 * This step puts the page back together in code, so that only the child can change:
 *   - everywhere outside the swapped area the pixels come from the ORIGINAL page;
 *   - the area of the old layer comes from the composite (clean plate + new layer);
 *   - the new character comes from the final render, after aligning the render to the composite
 *     (scale + shift search on the untouched background), with a feathered edge.
 * If the render cannot be aligned (it changed too much), the character comes from the composite.
 *
 * It also writes a mask image (R = the new character, G = the old child layer) that assembly
 * uses to rebuild the soft mask of the pages that draw the characters in front of the lettering.
 * Pure JS, no native deps.
 */
import { resize, type RGBA } from "./image";

export interface LockInput {
  original: RGBA; plate: RGBA; oldChild: RGBA; comp: RGBA; final: RGBA;
  /** 0/1 at the page size: story text boxes. The render may not change anything there. */
  textMask?: Uint8Array;
}
export interface LockStats {
  aligned: boolean;
  scale: number; dx: number; dy: number;
  /** mean abs grey difference on the untouched background: before / after aligning the render */
  bg_before: number; bg_after: number;
  /** mean abs grey difference inside the new character between composite and aligned render */
  child_diff: number;
  /** share of the page that may differ from the original (the swapped area) */
  changed_share: number;
}
export interface LockResult { image: RGBA; masks: RGBA; stats: LockStats }

/** Above this mean background difference (0-255 grey) after alignment, the render is not used. */
export const BG_ALIGN_MAX = 18;
const DIFF_T = 48; // sum of |dR|+|dG|+|dB| above which a pixel counts as changed

type Mask = Uint8Array; // 0/1 per pixel

export function lockBackground(input: LockInput): LockResult {
  const W = input.original.width, H = input.original.height, N = W * H;
  const fit = (img: RGBA) => (img.width === W && img.height === H ? img : resize(img, W, H));
  const orig = input.original.data, plate = fit(input.plate).data, comp = fit(input.comp).data;
  const old = fit(input.oldChild).data;
  const fin = fit(input.final);

  // ---- which pixels changed in the composite, and which of them are the new character
  const oldA: Mask = new Uint8Array(N);
  const changed: Mask = new Uint8Array(N);
  const newChild: Mask = new Uint8Array(N);
  for (let i = 0, p = 0; i < N; i++, p += 4) {
    oldA[i] = old[p + 3] > 16 ? 1 : 0;
    const dO = Math.abs(comp[p] - orig[p]) + Math.abs(comp[p + 1] - orig[p + 1]) + Math.abs(comp[p + 2] - orig[p + 2]);
    const dP = Math.abs(comp[p] - plate[p]) + Math.abs(comp[p + 1] - plate[p + 1]) + Math.abs(comp[p + 2] - plate[p + 2]);
    changed[i] = dO > DIFF_T ? 1 : 0;
    // inside the old layer, pixels equal to the clean plate are background, not the new character
    newChild[i] = dO > DIFF_T && (!oldA[i] || dP > DIFF_T) ? 1 : 0;
  }
  const newClean = dilate(erode(newChild, W, H, 2), W, H, 2);
  const compSel = blur01(dilate(or(dilate(erode(changed, W, H, 1), W, H, 1), oldA), W, H, 4), W, H, 3);
  const childSel = blur01(dilate(newClean, W, H, 6), W, H, 4);
  if (input.textMask) {
    // behind the story text the render may not add or change anything (hair, clouds): keep the composite
    const keep = blur01(dilate(input.textMask, W, H, 2), W, H, 3);
    for (let i = 0; i < N; i++) childSel[i] *= 1 - keep[i];
  }
  const exclude = dilate(or(or(newClean, oldA), changed), W, H, 14);

  // ---- align the render to the composite on the untouched background
  const gComp = grey({ width: W, height: H, data: comp });
  const gFin = grey(fin);
  const al = _align(gComp, gFin, exclude, W, H);
  const aligned = al.bgAfter <= BG_ALIGN_MAX;

  // ---- compose
  const out = new Uint8Array(N * 4);
  let childDiff = 0, childN = 0, changedN = 0;
  const cx = W / 2, cy = H / 2;
  for (let y = 0, i = 0; y < H; y++)
    for (let x = 0; x < W; x++, i++) {
      const p = i * 4;
      const c = compSel[i];
      let r = orig[p] * (1 - c) + comp[p] * c;
      let g = orig[p + 1] * (1 - c) + comp[p + 1] * c;
      let b = orig[p + 2] * (1 - c) + comp[p + 2] * c;
      if (c > 0.01) changedN++;
      const f = childSel[i];
      if (aligned && f > 0) {
        const qx = cx + al.s * (x - cx) + al.tx, qy = cy + al.s * (y - cy) + al.ty;
        const px = sampleRGB(fin, qx, qy);
        if (px) {
          r = r * (1 - f) + px[0] * f; g = g * (1 - f) + px[1] * f; b = b * (1 - f) + px[2] * f;
          if (newClean[i] && (x + y) % 3 === 0) {
            childDiff += Math.abs(0.299 * (px[0] - comp[p]) + 0.587 * (px[1] - comp[p + 1]) + 0.114 * (px[2] - comp[p + 2]));
            childN++;
          }
        }
      }
      out[p] = Math.round(r); out[p + 1] = Math.round(g); out[p + 2] = Math.round(b); out[p + 3] = 255;
    }

  // ---- masks for assembly: R = new character (front), G = old child layer
  const front = blur01(dilate(newClean, W, H, 1), W, H, 1);
  const masks = new Uint8Array(N * 4);
  for (let i = 0, p = 0; i < N; i++, p += 4) {
    masks[p] = Math.round(front[i] * 255);
    masks[p + 1] = old[p + 3];
    masks[p + 3] = 255;
  }

  return {
    image: { width: W, height: H, data: out },
    masks: { width: W, height: H, data: masks },
    stats: {
      aligned, scale: round(al.s, 4), dx: round(al.tx, 1), dy: round(al.ty, 1),
      bg_before: round(al.bgBefore, 1), bg_after: round(al.bgAfter, 1),
      child_diff: round(childN ? childDiff / childN : 0, 1),
      changed_share: round(changedN / N, 3),
    },
  };
}

/** Plain-language summary for the run log. */
export function describeLock(s: LockStats): string {
  const moved = `the render was shifted by ${s.dx}, ${s.dy} px and scaled ${s.scale}x against the page`;
  return s.aligned
    ? `Background locked to the original page (only ${Math.round(s.changed_share * 100)}% of the page, the swapped area, can differ). ${cap(moved)}; after aligning, its background differs by ${s.bg_after} (was ${s.bg_before}). New character taken from the render.`
    : `Background locked to the original page. The render changed too much to align (background difference ${s.bg_after} after aligning, limit ${BG_ALIGN_MAX}), so the new character was taken from the composite instead.`;
}

// ---------------------------------------------------------------- alignment

interface Grey { w: number; h: number; d: Float32Array }

export function grey(img: RGBA): Grey {
  const d = new Float32Array(img.width * img.height);
  for (let i = 0, p = 0; i < d.length; i++, p += 4) d[i] = 0.299 * img.data[p] + 0.587 * img.data[p + 1] + 0.114 * img.data[p + 2];
  return { w: img.width, h: img.height, d };
}

function down(g: Grey, f: number): Grey {
  const w = Math.max(1, Math.floor(g.w / f)), h = Math.max(1, Math.floor(g.h / f));
  const d = new Float32Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let yy = 0; yy < f; yy++) for (let xx = 0; xx < f; xx++) s += g.d[(y * f + yy) * g.w + x * f + xx];
      d[y * w + x] = s / (f * f);
    }
  return { w, h, d };
}

function downMask(m: Mask, W: number, H: number, f: number): Mask {
  const w = Math.max(1, Math.floor(W / f)), h = Math.max(1, Math.floor(H / f));
  const out: Mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let any = 0;
      for (let yy = 0; yy < f && !any; yy++) for (let xx = 0; xx < f && !any; xx++) any = m[(y * f + yy) * W + x * f + xx];
      out[y * w + x] = any;
    }
  return out;
}

function bilinear(g: Grey, x: number, y: number): number {
  if (x < 0 || y < 0 || x > g.w - 1 || y > g.h - 1) return NaN;
  const x0 = Math.floor(x), y0 = Math.floor(y), x1 = Math.min(x0 + 1, g.w - 1), y1 = Math.min(y0 + 1, g.h - 1);
  const fx = x - x0, fy = y - y0;
  const a = g.d[y0 * g.w + x0], b = g.d[y0 * g.w + x1], c = g.d[y1 * g.w + x0], d = g.d[y1 * g.w + x1];
  return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
}

function sampleRGB(img: RGBA, x: number, y: number): [number, number, number] | null {
  if (x < 0 || y < 0 || x > img.width - 1 || y > img.height - 1) return null;
  const x0 = Math.floor(x), y0 = Math.floor(y), x1 = Math.min(x0 + 1, img.width - 1), y1 = Math.min(y0 + 1, img.height - 1);
  const fx = x - x0, fy = y - y0, d = img.data, w = img.width;
  const out: [number, number, number] = [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    const a = d[(y0 * w + x0) * 4 + k], b = d[(y0 * w + x1) * 4 + k], c = d[(y1 * w + x0) * 4 + k], e = d[(y1 * w + x1) * 4 + k];
    out[k] = (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + e * fx) * fy;
  }
  return out;
}

/** Sample points on the usable background of a level, at most `max` of them, evenly spread. */
function points(m: Mask, w: number, h: number, max: number): Int32Array {
  let n = 0;
  for (let i = 0; i < m.length; i++) if (!m[i]) n++;
  const step = Math.max(1, Math.floor(n / max));
  const out: number[] = [];
  let k = 0;
  // skip a thin border: renders often crop or pad the edges
  const bx = Math.ceil(w * 0.02), by = Math.ceil(h * 0.02);
  for (let y = by; y < h - by; y++)
    for (let x = bx; x < w - bx; x++) {
      const i = y * w + x;
      if (m[i]) continue;
      if (k++ % step === 0) out.push(i);
    }
  return Int32Array.from(out);
}

function cost(a: Grey, b: Grey, pts: Int32Array, s: number, tx: number, ty: number): number {
  const cx = a.w / 2, cy = a.h / 2;
  let sum = 0, n = 0;
  for (let k = 0; k < pts.length; k++) {
    const i = pts[k], x = i % a.w, y = (i / a.w) | 0;
    const v = bilinear(b, cx + s * (x - cx) + tx, cy + s * (y - cy) + ty);
    if (Number.isNaN(v)) { sum += 60; n++; continue; }
    sum += Math.abs(a.d[i] - v); n++;
  }
  return n ? sum / n : 255;
}

/** Coarse-to-fine search for scale + shift (about the page centre) mapping composite -> render. */
export function _align(comp: Grey, fin: Grey, exclude: Mask, W: number, H: number) {
  const levels = [16, 8, 4, 2, 1];
  let best = { s: 1, tx: 0, ty: 0 };
  let first = true;
  for (const f of levels) {
    const a = f === 1 ? comp : down(comp, f), b = f === 1 ? fin : down(fin, f);
    const m = f === 1 ? exclude : downMask(exclude, W, H, f);
    const pts = points(m, a.w, a.h, f >= 8 ? 4000 : 8000);
    if (!pts.length) break;
    const base = { s: best.s, tx: best.tx / f, ty: best.ty / f };
    const sR = first ? 0.15 : f >= 8 ? 0.012 : f >= 4 ? 0.004 : 0.0015;
    const sS = first ? 0.01 : f >= 8 ? 0.003 : f >= 4 ? 0.001 : 0.0005;
    const tR = first ? 12 : 2, tS = first ? 1 : 0.5;
    let bc = Infinity, bs = base;
    for (let s = base.s - sR; s <= base.s + sR + 1e-9; s += sS)
      for (let tx = base.tx - tR; tx <= base.tx + tR + 1e-9; tx += tS)
        for (let ty = base.ty - tR; ty <= base.ty + tR + 1e-9; ty += tS) {
          const c = cost(a, b, pts, s, tx, ty);
          if (c < bc) { bc = c; bs = { s, tx, ty }; }
        }
    best = { s: bs.s, tx: bs.tx * f, ty: bs.ty * f };
    first = false;
    if (f === 1) {
      // one-pixel level is only a final check: keep it cheap
      break;
    }
  }
  const ptsFull = points(exclude, W, H, 20000);
  return {
    ...best,
    bgBefore: cost(comp, fin, ptsFull, 1, 0, 0),
    bgAfter: cost(comp, fin, ptsFull, best.s, best.tx, best.ty),
  };
}

// ---------------------------------------------------------------- masks

export function or(a: Mask, b: Mask): Mask {
  const o: Mask = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) o[i] = a[i] | b[i];
  return o;
}

/** Square max (dilate) / min (erode) filter, separable, radius r. */
function morph(m: Mask, W: number, H: number, r: number, isMax: boolean): Mask {
  if (r <= 0) return m;
  const tmp: Mask = new Uint8Array(m.length), out: Mask = new Uint8Array(m.length);
  // horizontal: running count of set pixels in the window
  for (let y = 0; y < H; y++) {
    const row = y * W;
    let cnt = 0;
    for (let x = 0; x < Math.min(r, W); x++) cnt += m[row + x];
    for (let x = 0; x < W; x++) {
      if (x + r < W) cnt += m[row + x + r];
      if (x - r - 1 >= 0) cnt -= m[row + x - r - 1];
      const win = Math.min(W - 1, x + r) - Math.max(0, x - r) + 1;
      tmp[row + x] = isMax ? (cnt > 0 ? 1 : 0) : (cnt === win ? 1 : 0);
    }
  }
  for (let x = 0; x < W; x++) {
    let cnt = 0;
    for (let y = 0; y < Math.min(r, H); y++) cnt += tmp[y * W + x];
    for (let y = 0; y < H; y++) {
      if (y + r < H) cnt += tmp[(y + r) * W + x];
      if (y - r - 1 >= 0) cnt -= tmp[(y - r - 1) * W + x];
      const win = Math.min(H - 1, y + r) - Math.max(0, y - r) + 1;
      out[y * W + x] = isMax ? (cnt > 0 ? 1 : 0) : (cnt === win ? 1 : 0);
    }
  }
  return out;
}
export const dilate = (m: Mask, W: number, H: number, r: number) => morph(m, W, H, r, true);
export const erode = (m: Mask, W: number, H: number, r: number) => morph(m, W, H, r, false);

/** Box blur of a 0/1 mask into 0..1 weights (separable, radius r). */
export function blur01(m: Mask, W: number, H: number, r: number): Float32Array {
  const src = Float32Array.from(m);
  if (r <= 0) return src;
  const tmp = new Float32Array(m.length), out = new Float32Array(m.length);
  const k = 2 * r + 1;
  for (let y = 0; y < H; y++) {
    let s = 0;
    for (let x = -r; x <= r; x++) s += src[y * W + Math.min(W - 1, Math.max(0, x))];
    for (let x = 0; x < W; x++) {
      tmp[y * W + x] = s / k;
      s += src[y * W + Math.min(W - 1, x + r + 1)] - src[y * W + Math.max(0, x - r)];
    }
  }
  for (let x = 0; x < W; x++) {
    let s = 0;
    for (let y = -r; y <= r; y++) s += tmp[Math.min(H - 1, Math.max(0, y)) * W + x];
    for (let y = 0; y < H; y++) {
      out[y * W + x] = s / k;
      s += tmp[Math.min(H - 1, y + r + 1) * W + x] - tmp[Math.max(0, y - r) * W + x];
    }
  }
  return out;
}

const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;
const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
