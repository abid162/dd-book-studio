/**
 * Pure-JS image helpers (no native deps, so they run anywhere Netlify Functions run):
 * decode PNG/JPEG, resize, encode PNG/JPEG, and draw simple labels (mock placeholders).
 */
import { PNG } from "pngjs";
import jpeg from "jpeg-js";

export interface RGBA { width: number; height: number; data: Uint8Array }

export function isPng(b: Uint8Array) { return b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47; }
export function isJpeg(b: Uint8Array) { return b[0] === 0xff && b[1] === 0xd8; }

export function decodeImage(bytes: Uint8Array): RGBA {
  if (isPng(bytes)) {
    const png = PNG.sync.read(Buffer.from(bytes));
    return { width: png.width, height: png.height, data: new Uint8Array(png.data) };
  }
  if (isJpeg(bytes)) {
    const j = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 1024 });
    return { width: j.width, height: j.height, data: new Uint8Array(j.data) };
  }
  throw new Error("Unsupported image format (need PNG or JPEG)");
}

export function encodePng(img: RGBA): Uint8Array {
  const png = new PNG({ width: img.width, height: img.height });
  png.data = Buffer.from(img.data);
  return new Uint8Array(PNG.sync.write(png));
}

/** JPEG (quality 0-100). Alpha is flattened onto white. */
export function encodeJpeg(img: RGBA, quality = 93): Uint8Array {
  const d = new Uint8Array(img.data.length);
  for (let i = 0; i < img.data.length; i += 4) {
    const a = img.data[i + 3] / 255;
    d[i] = Math.round(img.data[i] * a + 255 * (1 - a));
    d[i + 1] = Math.round(img.data[i + 1] * a + 255 * (1 - a));
    d[i + 2] = Math.round(img.data[i + 2] * a + 255 * (1 - a));
    d[i + 3] = 255;
  }
  return new Uint8Array(jpeg.encode({ width: img.width, height: img.height, data: d }, quality).data);
}

/** High quality resize: area averaging when shrinking, bilinear when enlarging (separable). */
export function resize(img: RGBA, w: number, h: number): RGBA {
  if (img.width === w && img.height === h) return img;
  const tmp = resample1d(img.data, img.width, img.height, w, true);
  const out = resample1d(tmp, w, img.height, h, false);
  return { width: w, height: h, data: out };
}

function resample1d(src: Uint8Array, sw: number, sh: number, dLen: number, horizontal: boolean): Uint8Array {
  const sLen = horizontal ? sw : sh;
  const other = horizontal ? sh : sw;
  const dw = horizontal ? dLen : sw;
  const dh = horizontal ? sh : dLen;
  const out = new Uint8Array(dw * dh * 4);
  const scale = sLen / dLen;
  const idx = (pos: number, o: number) => (horizontal ? (o * sw + pos) * 4 : (pos * sw + o) * 4);
  const oidx = (pos: number, o: number) => (horizontal ? (o * dw + pos) * 4 : (pos * dw + o) * 4);
  for (let d = 0; d < dLen; d++) {
    // contributions
    const ws: Array<[number, number]> = [];
    if (scale > 1) {
      const a = d * scale, b = a + scale;
      for (let s = Math.floor(a); s < Math.min(Math.ceil(b), sLen); s++) {
        const wgt = Math.min(b, s + 1) - Math.max(a, s);
        if (wgt > 0) ws.push([s, wgt]);
      }
    } else {
      const c = (d + 0.5) * scale - 0.5;
      const s0 = Math.max(0, Math.floor(c));
      const s1 = Math.min(sLen - 1, s0 + 1);
      const t = Math.min(1, Math.max(0, c - s0));
      ws.push([s0, 1 - t]);
      if (s1 !== s0) ws.push([s1, t]);
    }
    const total = ws.reduce((s, [, w]) => s + w, 0);
    for (let o = 0; o < other; o++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (const [s, w] of ws) {
        const i = idx(s, o);
        r += src[i] * w; g += src[i + 1] * w; b += src[i + 2] * w; a += src[i + 3] * w;
      }
      const j = oidx(d, o);
      out[j] = r / total; out[j + 1] = g / total; out[j + 2] = b / total; out[j + 3] = a / total;
    }
  }
  return out;
}

/** Downscale so the long edge is at most maxEdge (keeps aspect). */
export function fitLongEdge(img: RGBA, maxEdge = 1568): RGBA {
  const long = Math.max(img.width, img.height);
  if (long <= maxEdge) return img;
  const k = maxEdge / long;
  return resize(img, Math.max(1, Math.round(img.width * k)), Math.max(1, Math.round(img.height * k)));
}

export function blank(width: number, height: number, rgb: [number, number, number], alpha = 255): RGBA {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) { data[i] = rgb[0]; data[i + 1] = rgb[1]; data[i + 2] = rgb[2]; data[i + 3] = alpha; }
  return { width, height, data };
}

export function fillRect(img: RGBA, x: number, y: number, w: number, h: number, rgb: [number, number, number], alpha = 255) {
  for (let yy = Math.max(0, y); yy < Math.min(img.height, y + h); yy++)
    for (let xx = Math.max(0, x); xx < Math.min(img.width, x + w); xx++) {
      const i = (yy * img.width + xx) * 4;
      const a = alpha / 255;
      img.data[i] = img.data[i] * (1 - a) + rgb[0] * a;
      img.data[i + 1] = img.data[i + 1] * (1 - a) + rgb[1] * a;
      img.data[i + 2] = img.data[i + 2] * (1 - a) + rgb[2] * a;
      img.data[i + 3] = Math.max(img.data[i + 3], alpha);
    }
}

// 5x7 bitmap font (each glyph: 7 rows of 5 bits)
const FONT: Record<string, string> = {
  A: "01110 10001 10001 11111 10001 10001 10001", B: "11110 10001 10001 11110 10001 10001 11110",
  C: "01110 10001 10000 10000 10000 10001 01110", D: "11110 10001 10001 10001 10001 10001 11110",
  E: "11111 10000 10000 11110 10000 10000 11111", F: "11111 10000 10000 11110 10000 10000 10000",
  G: "01110 10001 10000 10111 10001 10001 01111", H: "10001 10001 10001 11111 10001 10001 10001",
  I: "01110 00100 00100 00100 00100 00100 01110", J: "00111 00010 00010 00010 00010 10010 01100",
  K: "10001 10010 10100 11000 10100 10010 10001", L: "10000 10000 10000 10000 10000 10000 11111",
  M: "10001 11011 10101 10101 10001 10001 10001", N: "10001 10001 11001 10101 10011 10001 10001",
  O: "01110 10001 10001 10001 10001 10001 01110", P: "11110 10001 10001 11110 10000 10000 10000",
  Q: "01110 10001 10001 10001 10101 10010 01101", R: "11110 10001 10001 11110 10100 10010 10001",
  S: "01111 10000 10000 01110 00001 00001 11110", T: "11111 00100 00100 00100 00100 00100 00100",
  U: "10001 10001 10001 10001 10001 10001 01110", V: "10001 10001 10001 10001 10001 01010 00100",
  W: "10001 10001 10001 10101 10101 10101 01010", X: "10001 10001 01010 00100 01010 10001 10001",
  Y: "10001 10001 01010 00100 00100 00100 00100", Z: "11111 00001 00010 00100 01000 10000 11111",
  "0": "01110 10001 10011 10101 11001 10001 01110", "1": "00100 01100 00100 00100 00100 00100 01110",
  "2": "01110 10001 00001 00010 00100 01000 11111", "3": "11111 00010 00100 00010 00001 10001 01110",
  "4": "00010 00110 01010 10010 11111 00010 00010", "5": "11111 10000 11110 00001 00001 10001 01110",
  "6": "00110 01000 10000 11110 10001 10001 01110", "7": "11111 00001 00010 00100 01000 01000 01000",
  "8": "01110 10001 10001 01110 10001 10001 01110", "9": "01110 10001 10001 01111 00001 00010 01100",
  " ": "00000 00000 00000 00000 00000 00000 00000", "-": "00000 00000 00000 11111 00000 00000 00000",
  _: "00000 00000 00000 00000 00000 00000 11111", ".": "00000 00000 00000 00000 00000 01100 01100",
  ":": "00000 01100 01100 00000 01100 01100 00000", "/": "00001 00010 00010 00100 01000 01000 10000",
  "#": "01010 01010 11111 01010 11111 01010 01010", "(": "00010 00100 01000 01000 01000 00100 00010",
  ")": "01000 00100 00010 00010 00010 00100 01000", "?": "01110 10001 00001 00010 00100 00000 00100",
};

export function drawText(img: RGBA, text: string, x: number, y: number, scale: number, rgb: [number, number, number]) {
  let cx = x;
  for (const ch of text.toUpperCase()) {
    const g = (FONT[ch] ?? FONT["?"]).split(" ");
    g.forEach((row, ry) => {
      for (let rx = 0; rx < 5; rx++) if (row[rx] === "1") fillRect(img, cx + rx * scale, y + ry * scale, scale, scale, rgb);
    });
    cx += 6 * scale;
  }
}

export function textWidth(text: string, scale: number) { return text.length * 6 * scale; }

/** Draw a label banner at the top-left (used by the n8n mock to mark outputs). */
export function labelImage(img: RGBA, lines: string[]): RGBA {
  const out: RGBA = { width: img.width, height: img.height, data: new Uint8Array(img.data) };
  const scale = Math.max(2, Math.round(Math.min(img.width, img.height) / 160));
  const lh = 9 * scale;
  const w = Math.min(img.width, Math.max(...lines.map((l) => textWidth(l, scale))) + 4 * scale);
  fillRect(out, 0, 0, w, lines.length * lh + 2 * scale, [20, 20, 20], 200);
  lines.forEach((l, i) => drawText(out, l, 2 * scale, scale + i * lh, scale, [255, 255, 255]));
  return out;
}

export function placeholder(width: number, height: number, rgb: [number, number, number], lines: string[]): RGBA {
  const img = blank(width, height, rgb);
  const scale = Math.max(2, Math.round(Math.min(width, height) / 90));
  const lh = 10 * scale;
  const top = Math.round(height / 2 - (lines.length * lh) / 2);
  lines.forEach((l, i) => drawText(img, l, Math.max(4, Math.round(width / 2 - textWidth(l, scale) / 2)), top + i * lh, scale, [255, 255, 255]));
  return img;
}

export function sizeOf(bytes: Uint8Array): { width: number; height: number } {
  if (isPng(bytes)) return { width: (bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19], height: (bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23] };
  const d = decodeImage(bytes);
  return { width: d.width, height: d.height };
}
