/**
 * Head swap lock for characters built from a photo.
 *
 * The image model puts the new child's head on the template's full-body image, but it also redraws
 * the rest of the body: the outfit can shift, change shade or lose a flower. This step rebuilds the
 * image in code, so that the outfit is the template's own pixels:
 *   - the render is aligned to the template (scale + shift search on everything outside the head);
 *   - inside the head zone (an ellipse per template) the pixels come from the aligned render;
 *   - outside it, only skin (hands) and, for hair that falls past the zone (ponytails, long hair),
 *     pixels of the new hair colour that are connected to the head are taken from the render;
 *   - everything else is the template, with feathered edges.
 * It also measures colours (skin, hair) from photos, so the likeness never depends on a guess.
 * Pure JS, no native deps.
 */
import { resize, type RGBA } from "./image";
import { _align, blur01, dilate, grey } from "./lock";

export interface Box { x: number; y: number; w: number; h: number }
/** Normalised (0..1) ellipse on the template image: the only area the head swap may change. */
export interface HeadZone { cx: number; cy: number; rx: number; ry: number }
export type RGB = [number, number, number];

export const hex = (c: RGB) => `#${c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
export function parseHex(h: string): RGB | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(h.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const dist = (a: ArrayLike<number>, ai: number, b: RGB) => Math.abs(a[ai] - b[0]) + Math.abs(a[ai + 1] - b[1]) + Math.abs(a[ai + 2] - b[2]);

/**
 * Median colour of a normalised box, ignoring near-white/near-black pixels (background, shadows,
 * highlights). Returns null if the box holds too few usable pixels.
 */
export function measureColor(img: RGBA, box: Box): RGB | null {
  const x0 = Math.max(0, Math.floor(box.x * img.width)), y0 = Math.max(0, Math.floor(box.y * img.height));
  const x1 = Math.min(img.width, Math.ceil((box.x + box.w) * img.width)), y1 = Math.min(img.height, Math.ceil((box.y + box.h) * img.height));
  const rs: number[] = [], gs: number[] = [], bs: number[] = [];
  const step = Math.max(1, Math.floor(Math.sqrt(((x1 - x0) * (y1 - y0)) / 20000)));
  for (let y = y0; y < y1; y += step)
    for (let x = x0; x < x1; x += step) {
      const p = (y * img.width + x) * 4;
      const r = img.data[p], g = img.data[p + 1], b = img.data[p + 2];
      const l = 0.299 * r + 0.587 * g + 0.114 * b;
      if (l < 12 || l > 245) continue;
      rs.push(r); gs.push(g); bs.push(b);
    }
  if (rs.length < 20) return null;
  const med = (a: number[]) => a.sort((m, n) => m - n)[a.length >> 1];
  return [med(rs), med(gs), med(bs)];
}

export function ellipseMask(W: number, H: number, z: HeadZone): Uint8Array {
  const m = new Uint8Array(W * H);
  const cx = z.cx * W, cy = z.cy * H, rx = Math.max(1, z.rx * W), ry = Math.max(1, z.ry * H);
  for (let y = Math.max(0, Math.floor(cy - ry)); y < Math.min(H, Math.ceil(cy + ry)); y++)
    for (let x = Math.max(0, Math.floor(cx - rx)); x < Math.min(W, Math.ceil(cx + rx)); x++) {
      const dx = (x - cx) / rx, dy = (y - cy) / ry;
      if (dx * dx + dy * dy <= 1) m[y * W + x] = 1;
    }
  return m;
}

export interface HeadSwapInput {
  template: RGBA;
  render: RGBA;
  zone: HeadZone;
  /** Hair may continue past the zone (not for hijab). */
  hair?: RGB | null;
  /** The template's own hair colour: its curls that hang past the zone are replaced too. */
  templateHair?: RGB | null;
  /** Skin colour of the template (to find its hands) and of the new child. */
  templateSkin?: RGB | null;
  newSkin?: RGB | null;
}
export interface HeadSwapStats {
  aligned: boolean;
  scale: number; dx: number; dy: number;
  /** mean grey difference outside the head zone after aligning (0-255) */
  body_diff: number;
  /** mean grey difference inside the head zone: near 0 means the render did not change the head */
  head_change: number;
  /** share of the image taken from the render */
  taken_share: number;
  hands_px: number; hair_spill_px: number;
}
export interface HeadSwapResult { image: RGBA; mask: RGBA; stats: HeadSwapStats }

/** Above this mean grey difference outside the head (after aligning) the render is not used. */
export const BODY_ALIGN_MAX = 22;

export function headSwapLock(input: HeadSwapInput): HeadSwapResult {
  const t = input.template, W = t.width, H = t.height, N = W * H;
  const r = input.render.width === W && input.render.height === H ? input.render : resize(input.render, W, H);
  const zone = ellipseMask(W, H, input.zone);
  const unit = Math.max(1, Math.round(Math.min(W, H) / 256));

  // align the render to the template on everything outside the (generously grown) head zone
  const exclude = dilate(zone, W, H, unit * 10);
  const al = _align(grey(t), grey(r), exclude, W, H);
  const warped = warp(r, al.s, al.tx, al.ty);
  const aligned = al.bgAfter <= BODY_ALIGN_MAX;

  const T = t.data, R = warped.data;
  const valid = (i: number) => R[i * 4 + 3] > 0;
  const changed = (i: number) => valid(i) && dist(T, i * 4, [R[i * 4], R[i * 4 + 1], R[i * 4 + 2]]) > 60;

  // hands: template skin that the render recoloured to the new skin tone
  const hands = new Uint8Array(N);
  let handsPx = 0;
  if (input.templateSkin && input.newSkin) {
    for (let i = 0; i < N; i++) {
      if (zone[i] || !valid(i)) continue;
      if (dist(T, i * 4, input.templateSkin) < 70 && dist(R, i * 4, input.newSkin) < 80 && changed(i)) { hands[i] = 1; handsPx++; }
    }
  }

  // hair past the zone: new hair colour, changed, connected to the head zone
  const hair = new Uint8Array(N);
  let hairPx = 0;
  if (input.hair) {
    const cand = new Uint8Array(N);
    const th = input.templateHair;
    for (let i = 0; i < N; i++) {
      if (zone[i] || !changed(i)) continue;
      if (dist(R, i * 4, input.hair) < 90 || (th && dist(T, i * 4, th) < 70)) cand[i] = 1;
    }
    const ring = dilate(zone, W, H, 2);
    const stack: number[] = [];
    for (let i = 0; i < N; i++) if (cand[i] && ring[i]) { hair[i] = 1; stack.push(i); }
    while (stack.length) {
      const i = stack.pop()!, x = i % W, y = (i / W) | 0;
      for (const j of [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, y > 0 ? i - W : -1, y < H - 1 ? i + W : -1]) {
        if (j >= 0 && cand[j] && !hair[j]) { hair[j] = 1; stack.push(j); }
      }
    }
    for (let i = 0; i < N; i++) hairPx += hair[i];
  }

  const wZone = blur01(zone, W, H, unit * 3);
  const wHands = blur01(dilate(hands, W, H, unit), W, H, unit);
  const wHair = blur01(dilate(hair, W, H, unit), W, H, unit);

  const out = new Uint8Array(N * 4);
  const mask = new Uint8Array(N * 4);
  let taken = 0, bodySum = 0, bodyN = 0, headSum = 0, headN = 0;
  for (let i = 0, p = 0; i < N; i++, p += 4) {
    let w = aligned && valid(i) ? Math.max(wZone[i], wHands[i], wHair[i]) : 0;
    // plain background on both sides: keep the template's, so an off-white render never shows as a halo
    if (w > 0 && T[p] > 238 && T[p + 1] > 238 && T[p + 2] > 238 && R[p] > 225 && R[p + 1] > 225 && R[p + 2] > 225) w = 0;
    for (let k = 0; k < 3; k++) out[p + k] = Math.round(T[p + k] * (1 - w) + R[p + k] * w);
    out[p + 3] = 255;
    taken += w;
    mask[p] = Math.round(wZone[i] * 255); mask[p + 1] = Math.round(wHands[i] * 255); mask[p + 2] = Math.round(wHair[i] * 255); mask[p + 3] = 255;
    if (!valid(i)) continue;
    const gT = 0.299 * T[p] + 0.587 * T[p + 1] + 0.114 * T[p + 2];
    const gR = 0.299 * R[p] + 0.587 * R[p + 1] + 0.114 * R[p + 2];
    if (zone[i]) { headSum += Math.abs(gT - gR); headN++; }
    else if (!exclude[i] && gT < 240) { bodySum += Math.abs(gT - gR); bodyN++; }
  }
  const round = (v: number, d = 1) => Math.round(v * 10 ** d) / 10 ** d;
  return {
    image: { width: W, height: H, data: out },
    mask: { width: W, height: H, data: mask },
    stats: {
      aligned, scale: round(al.s, 4), dx: round(al.tx), dy: round(al.ty),
      body_diff: round(bodyN ? bodySum / bodyN : 0), head_change: round(headN ? headSum / headN : 0),
      taken_share: round(taken / N, 3), hands_px: handsPx, hair_spill_px: hairPx,
    },
  };
}

/** Resample the render into template coordinates (same mapping as lock.ts: about the image centre). */
function warp(r: RGBA, s: number, tx: number, ty: number): RGBA {
  const W = r.width, H = r.height, cx = W / 2, cy = H / 2;
  const out = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const sx = cx + s * (x - cx) + tx, sy = cy + s * (y - cy) + ty;
      if (sx < 0 || sy < 0 || sx > W - 1 || sy > H - 1) continue;
      const x0 = Math.floor(sx), y0 = Math.floor(sy), x1 = Math.min(x0 + 1, W - 1), y1 = Math.min(y0 + 1, H - 1);
      const fx = sx - x0, fy = sy - y0, o = (y * W + x) * 4;
      for (let k = 0; k < 3; k++) {
        const a = r.data[(y0 * W + x0) * 4 + k], b = r.data[(y0 * W + x1) * 4 + k], c = r.data[(y1 * W + x0) * 4 + k], d = r.data[(y1 * W + x1) * 4 + k];
        out[o + k] = Math.round((a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy);
      }
      out[o + 3] = 255;
    }
  return { width: W, height: H, data: out };
}

export function describeHeadSwap(s: HeadSwapStats): string {
  if (!s.aligned) return `The render could not be aligned to the template (body difference ${s.body_diff} after aligning, limit ${BODY_ALIGN_MAX}): the model moved or resized the body, so this candidate keeps the template unchanged and must be rejected.`;
  return `Outfit locked to the template: the render was aligned (scale ${s.scale}, shift ${s.dx}, ${s.dy} px; remaining body difference ${s.body_diff}). Head area taken from the render (head change ${s.head_change}), plus ${s.hands_px} px of recoloured hands and ${s.hair_spill_px} px of hair past the head zone.`;
}
