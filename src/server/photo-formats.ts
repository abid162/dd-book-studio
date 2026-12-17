/**
 * Buyer photos come in whatever the phone or app produced: JPEG (often rotated by EXIF), PNG, HEIC/HEIF
 * (iPhone default), WebP (WhatsApp, the web) or AVIF. Every photo is converted once, at upload, to an
 * upright PNG no larger than PHOTO_MAX_EDGE, so everything after it (Claude, n8n, colour measuring) only
 * ever sees PNG. Decoders are WebAssembly (libheif, libwebp, libavif) bundled into the server, so the
 * self-hosted build still needs no native installs.
 */
import { decodeImage, encodePng, isJpeg, isPng, resize, type RGBA } from "./image";
import { AVIF_DEC_WASM, WEBP_DEC_WASM } from "./generated/wasm";

const wasm = (b64: string) => WebAssembly.compile(Buffer.from(b64, "base64"));

export const PHOTO_MAX_EDGE = 2048;
export type PhotoFormat = "jpeg" | "png" | "webp" | "avif" | "heic";
export const PHOTO_FORMATS_LABEL = "JPEG, PNG, HEIC/HEIF, WebP or AVIF";

const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to));

/** Sniff the real format from the bytes (never trust the file name or content type). */
export function sniffPhoto(b: Uint8Array): PhotoFormat | null {
  if (b.length < 16) return null;
  if (isJpeg(b)) return "jpeg";
  if (isPng(b)) return "png";
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP") return "webp";
  if (ascii(b, 4, 8) === "ftyp") {
    // ISO-BMFF: major brand plus compatible brands
    const size = Math.min(b.length, (b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]);
    const brands: string[] = [ascii(b, 8, 12)];
    for (let o = 16; o + 4 <= size; o += 4) brands.push(ascii(b, o, o + 4));
    if (brands[0] === "avif" || brands[0] === "avis") return "avif";
    if (brands.some((x) => ["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"].includes(x))) {
      return brands.includes("avif") && !brands.some((x) => x.startsWith("he")) ? "avif" : "heic";
    }
  }
  return null;
}

// ---------------------------------------------------------------- decoders
type Decode = (b: ArrayBuffer) => Promise<{ data: Uint8ClampedArray; width: number; height: number } | null>;
let webpReady: Promise<Decode> | null = null;
let avifReady: Promise<Decode> | null = null;

async function decodeWebp(b: Uint8Array): Promise<RGBA> {
  webpReady ??= (async () => {
    const m = await import("@jsquash/webp/decode.js");
    await m.init(await wasm(WEBP_DEC_WASM));
    return m.default as never;
  })();
  const img = await (await webpReady)(copy(b));
  if (!img) throw new Error("WebP could not be decoded");
  return { width: img.width, height: img.height, data: new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength) };
}

async function decodeAvif(b: Uint8Array): Promise<RGBA> {
  avifReady ??= (async () => {
    const m = await import("@jsquash/avif/decode.js");
    await m.init(await wasm(AVIF_DEC_WASM));
    return m.default as never;
  })();
  const img = await (await avifReady)(copy(b));
  if (!img) throw new Error("AVIF could not be decoded");
  const px = img.data as unknown as ArrayLike<number> & { BYTES_PER_ELEMENT: number };
  // high bit depth AVIF comes back as 16-bit samples
  if (px.BYTES_PER_ELEMENT === 2) {
    const out = new Uint8Array(img.width * img.height * 4);
    for (let i = 0; i < out.length; i++) out[i] = Math.min(255, Math.round((px[i] as number) / 257));
    return { width: img.width, height: img.height, data: out };
  }
  return { width: img.width, height: img.height, data: new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength) };
}

interface HeifImage { get_width(): number; get_height(): number; display(d: { data: Uint8ClampedArray; width: number; height: number }, cb: (r: unknown) => void): void; free?(): void }
interface Libheif { HeifDecoder: new () => { decode(b: Uint8Array): HeifImage[] } }
let heif: Libheif | null = null;

async function decodeHeic(b: Uint8Array): Promise<RGBA> {
  if (!heif) {
    // @ts-expect-error libheif-js ships no types for the wasm bundle
    const m = (await import("libheif-js/wasm-bundle.js")) as { default?: Libheif } & Libheif;
    heif = m.default ?? m;
  }
  const images = new heif!.HeifDecoder().decode(b);
  if (!images?.length) throw new Error("HEIC has no image");
  const im = images[0];
  const width = im.get_width(), height = im.get_height();
  const data = new Uint8ClampedArray(width * height * 4);
  await new Promise<void>((resolve, reject) => im.display({ data, width, height }, (r) => (r ? resolve() : reject(new Error("HEIC could not be decoded")))));
  for (const x of images) x.free?.();
  return { width, height, data: new Uint8Array(data.buffer) };
}

const copy = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;

// ---------------------------------------------------------------- EXIF orientation (JPEG)
/** EXIF orientation tag (1-8) of a JPEG, 1 if absent. */
export function jpegOrientation(b: Uint8Array): number {
  let o = 2;
  while (o + 4 < b.length && b[o] === 0xff) {
    const marker = b[o + 1], len = (b[o + 2] << 8) | b[o + 3];
    if (marker === 0xe1 && ascii(b, o + 4, o + 8) === "Exif") {
      const t = o + 10, le = b[t] === 0x49;
      const u16 = (p: number) => (le ? b[p] | (b[p + 1] << 8) : (b[p] << 8) | b[p + 1]);
      const u32 = (p: number) => (le ? (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0 : ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0);
      const ifd = t + u32(t + 4);
      const n = u16(ifd);
      for (let i = 0; i < n; i++) {
        const e = ifd + 2 + i * 12;
        if (e + 10 > b.length) break;
        if (u16(e) === 0x0112) return u16(e + 8) || 1;
      }
      return 1;
    }
    if (marker === 0xda) break;
    o += 2 + len;
  }
  return 1;
}

/** Apply an EXIF orientation so the image is upright. */
export function orient(img: RGBA, o: number): RGBA {
  if (o <= 1 || o > 8) return img;
  const { width: W, height: H, data } = img;
  const swap = o >= 5;
  const w = swap ? H : W, h = swap ? W : H;
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      let nx: number, ny: number;
      switch (o) {
        case 2: nx = W - 1 - x; ny = y; break;
        case 3: nx = W - 1 - x; ny = H - 1 - y; break;
        case 4: nx = x; ny = H - 1 - y; break;
        case 5: nx = y; ny = x; break;
        case 6: nx = H - 1 - y; ny = x; break;
        case 7: nx = H - 1 - y; ny = W - 1 - x; break;
        default: nx = y; ny = W - 1 - x; break; // 8
      }
      const s = (y * W + x) * 4, d = (ny * w + nx) * 4;
      out[d] = data[s]; out[d + 1] = data[s + 1]; out[d + 2] = data[s + 2]; out[d + 3] = data[s + 3];
    }
  return { width: w, height: h, data: out };
}

// ---------------------------------------------------------------- entry point
export async function decodePhoto(b: Uint8Array): Promise<{ image: RGBA; format: PhotoFormat }> {
  const format = sniffPhoto(b);
  if (!format) throw new Error(`Unsupported photo format. Use ${PHOTO_FORMATS_LABEL}.`);
  let image: RGBA;
  try {
    if (format === "jpeg") image = orient(decodeImage(b), jpegOrientation(b));
    else if (format === "png") image = decodeImage(b);
    else if (format === "webp") image = await decodeWebp(b);
    else if (format === "avif") image = await decodeAvif(b);
    else image = await decodeHeic(b);
  } catch (err) {
    throw new Error(`The ${format.toUpperCase()} photo could not be read (${(err as Error).message}).`);
  }
  return { image, format };
}

/** Any supported photo -> upright PNG, long edge at most PHOTO_MAX_EDGE, alpha flattened onto white. */
export async function photoToPng(b: Uint8Array): Promise<{ png: Uint8Array; width: number; height: number; format: PhotoFormat }> {
  let { image, format } = await decodePhoto(b);
  const long = Math.max(image.width, image.height);
  if (long > PHOTO_MAX_EDGE) {
    const k = PHOTO_MAX_EDGE / long;
    image = resize(image, Math.round(image.width * k), Math.round(image.height * k));
  }
  const d = image.data;
  for (let i = 0; i < d.length; i += 4) {
    const a = d[i + 3];
    if (a === 255) continue;
    const f = a / 255;
    d[i] = Math.round(d[i] * f + 255 * (1 - f)); d[i + 1] = Math.round(d[i + 1] * f + 255 * (1 - f)); d[i + 2] = Math.round(d[i + 2] * f + 255 * (1 - f)); d[i + 3] = 255;
  }
  return { png: encodePng(image), width: image.width, height: image.height, format };
}
