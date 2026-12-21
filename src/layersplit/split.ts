/**
 * Page layers from open-source models (pure JS around core.ts, no storage access):
 *   characters  the page art cut out with BiRefNet (all characters and what they hold, one layer),
 *   plate       the page art with the characters' area filled by LaMa (the working background),
 *   frontMask   the characters of a finished page, for the PDF copy drawn in front of the lettering.
 * The PDF's own live text stays the text layer; it is never baked into these images.
 */
import type { RGBA } from "../server/image";

export interface SplitModels {
  cutout(img: RGBA): Promise<Uint8Array>;
  inpaint(img: RGBA, hole: Uint8Array, scale: number): Promise<RGBA>;
}

/** Alpha above this (0-255) counts as character when cutting the hole for LaMa. */
const HOLE_ALPHA = 10;
/** Pixels added around the characters before LaMa fills them (the soft edge and any halo). */
const HOLE_GROW = 6;

export interface PageSplit { characters: RGBA; plate: RGBA; alpha: Uint8Array }

export async function splitPage(art: RGBA, m: SplitModels): Promise<PageSplit> {
  const { width: W, height: H } = art;
  const alpha = await m.cutout(art);
  const hole = dilate(threshold(alpha, HOLE_ALPHA), W, H, HOLE_GROW);
  const plate = await m.inpaint(art, hole, 0.5);
  return { characters: defringe(art, alpha, plate), plate, alpha };
}

/**
 * Edge colours of the cut-out: a half-transparent edge pixel is a mix of character and the sky
 * behind it, which shows as a light halo on hair. With the background known (the plate), the
 * character's own colour is (pixel - (1 - a) * background) / a.
 */
export function defringe(art: RGBA, alpha: Uint8Array, plate: RGBA): RGBA {
  const out = new Uint8Array(art.data.length);
  for (let i = 0, p = 0; i < alpha.length; i++, p += 4) {
    const a = alpha[i] / 255;
    for (let c = 0; c < 3; c++) {
      const v = a > 0.05 && a < 0.98 ? (art.data[p + c] - (1 - a) * plate.data[p + c]) / a : art.data[p + c];
      out[p + c] = v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
    }
    out[p + 3] = alpha[i];
  }
  return { width: art.width, height: art.height, data: out };
}

export interface PageMap { size: string; x0: number; y0: number; w: number; h: number; s: number; ox: number; oy: number; page_w: number; page_h: number }

/**
 * gen_input: the characters on white, cropped and scaled the way pages.json maps the page into the
 * image model's canvas (page pixel (x, y) -> (ox + (x - x0) * s, oy + (y - y0) * s), in page_w units).
 */
export function genInputFrom(characters: RGBA, map: PageMap): RGBA {
  const [GW, GH] = map.size.split("x").map(Number);
  const k = characters.width / map.page_w; // art pixels per page_w unit
  const out = new Uint8Array(GW * GH * 4).fill(255);
  const src = characters.data, SW = characters.width, SH = characters.height;
  for (let gy = 0; gy < GH; gy++) {
    const py = (map.y0 + (gy + 0.5 - map.oy) / map.s) * k - 0.5;
    if (py < 0 || py > SH - 1) continue;
    for (let gx = 0; gx < GW; gx++) {
      const px = (map.x0 + (gx + 0.5 - map.ox) / map.s) * k - 0.5;
      if (px < 0 || px > SW - 1) continue;
      // inside the mapped crop only
      const ux = (gx + 0.5 - map.ox) / map.s, uy = (gy + 0.5 - map.oy) / map.s;
      if (ux < 0 || uy < 0 || ux > map.w || uy > map.h) continue;
      const x0 = Math.floor(px), y0 = Math.floor(py), x1 = Math.min(SW - 1, x0 + 1), y1 = Math.min(SH - 1, y0 + 1);
      const fx = px - x0, fy = py - y0;
      const o = (gy * GW + gx) * 4;
      let a = 0; const c = [0, 0, 0];
      for (const [xx, yy, w] of [[x0, y0, (1 - fx) * (1 - fy)], [x1, y0, fx * (1 - fy)], [x0, y1, (1 - fx) * fy], [x1, y1, fx * fy]] as const) {
        const q = (yy * SW + xx) * 4, wa = w * src[q + 3];
        a += wa; c[0] += wa * src[q]; c[1] += wa * src[q + 1]; c[2] += wa * src[q + 2];
      }
      const al = a / 255; // premultiplied blend onto white
      for (let ch = 0; ch < 3; ch++) out[o + ch] = Math.round((a > 0 ? c[ch] / a : 255) * al + 255 * (1 - al));
    }
  }
  return { width: GW, height: GH, data: out };
}

/** Mask image read by PDF assembly: R = what goes in front of the lettering, G = 255 (replace all). */
export function frontMaskImage(alpha: Uint8Array, width: number, height: number): RGBA {
  const d = new Uint8Array(width * height * 4);
  for (let i = 0; i < alpha.length; i++) { d[i * 4] = alpha[i]; d[i * 4 + 1] = 255; d[i * 4 + 3] = 255; }
  return { width, height, data: d };
}

export function threshold(a: Uint8Array, t: number): Uint8Array {
  const o = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) o[i] = a[i] > t ? 1 : 0;
  return o;
}

/** Square-ish dilation by r pixels (two separable passes of a running max). */
export function dilate(m: Uint8Array, W: number, H: number, r: number): Uint8Array {
  const tmp = new Uint8Array(m.length), out = new Uint8Array(m.length);
  for (let y = 0; y < H; y++) {
    let last = -Infinity;
    for (let x = 0; x < W; x++) { if (m[y * W + x]) last = x; if (x - last <= r) tmp[y * W + x] = 1; }
    last = Infinity;
    for (let x = W - 1; x >= 0; x--) { if (m[y * W + x]) last = x; if (last - x <= r) tmp[y * W + x] = 1; }
  }
  for (let x = 0; x < W; x++) {
    let last = -Infinity;
    for (let y = 0; y < H; y++) { if (tmp[y * W + x]) last = y; if (y - last <= r) out[y * W + x] = 1; }
    last = Infinity;
    for (let y = H - 1; y >= 0; y--) { if (tmp[y * W + x]) last = y; if (last - y <= r) out[y * W + x] = 1; }
  }
  return out;
}
