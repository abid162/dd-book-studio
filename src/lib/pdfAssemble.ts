/**
 * PDF assembly (§9). Replaces the image XObject(s) of each page in the ORIGINAL PDF with a
 * new JPEG stream (same Width x Height, /DCTDecode, /DeviceRGB, 8 bpc, no /DecodeParms).
 * Pages are not rebuilt, so the text layer stays untouched. Runs in the browser and in Node.
 */
import { decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream } from "pdf-lib";
import jpeg from "jpeg-js";

export interface PageImageInfo { page: number; name: string; ref: PDFRef; width: number; height: number }

/** All image XObjects of a (1-based) page, largest first. */
export function findPageImages(doc: PDFDocument, pageNumber: number): PageImageInfo[] {
  const page = doc.getPage(pageNumber - 1);
  const resources = page.node.Resources();
  if (!resources) return [];
  const xobjs = resources.lookupMaybe(PDFName.of("XObject"), PDFDict);
  if (!xobjs) return [];
  const out: PageImageInfo[] = [];
  for (const [name, value] of xobjs.entries()) {
    if (!(value instanceof PDFRef)) continue;
    const obj = doc.context.lookup(value);
    if (!(obj instanceof PDFStream)) continue;
    if (obj.dict.get(PDFName.of("Subtype")) !== PDFName.of("Image")) continue;
    const w = (obj.dict.lookup(PDFName.of("Width")) as PDFNumber).asNumber();
    const h = (obj.dict.lookup(PDFName.of("Height")) as PDFNumber).asNumber();
    out.push({ page: pageNumber, name: name.asString(), ref: value, width: w, height: h });
  }
  // Stable: among equal sizes the first one in the dictionary (the base art) stays first.
  return out.sort((a, b) => b.width * b.height - a.width * a.height);
}

/** The main image XObject of a page: the largest (the first of equal-sized ones). */
export function findPageImage(doc: PDFDocument, pageNumber: number): PageImageInfo | null {
  return findPageImages(doc, pageNumber)[0] ?? null;
}

/**
 * The images that must all receive the new art. Besides the base picture, some pages (5 and 7 of
 * the Dec 2026 book) draw a second full-size copy with a soft mask on top of the text, so the
 * characters stand in front of the lettering. If only the base were replaced, the old child would
 * show through that overlay. Every image with the base's exact pixel size is a layer of the same
 * art, so each gets the final; the overlay keeps its /SMask.
 */
export function findPageArtLayers(doc: PDFDocument, pageNumber: number): PageImageInfo[] {
  const all = findPageImages(doc, pageNumber);
  if (!all.length) return [];
  return all.filter((i) => i.width === all[0].width && i.height === all[0].height);
}

export function replaceImageStream(doc: PDFDocument, info: PageImageInfo, jpeg: Uint8Array) {
  const old = doc.context.lookup(info.ref) as PDFStream;
  const dict = old.dict.clone(doc.context);
  dict.set(PDFName.of("Filter"), PDFName.of("DCTDecode"));
  dict.set(PDFName.of("ColorSpace"), PDFName.of("DeviceRGB"));
  dict.set(PDFName.of("BitsPerComponent"), PDFNumber.of(8));
  dict.set(PDFName.of("Length"), PDFNumber.of(jpeg.length));
  dict.delete(PDFName.of("DecodeParms"));
  dict.delete(PDFName.of("Decode"));
  doc.context.assign(info.ref, PDFRawStream.of(dict, jpeg));
}

/** Grey masks at the soft mask's pixel size: `front` = the new character, `old` = the old child layer. */
export interface ChildMasks { front: Uint8Array; old: Uint8Array }

export interface AssembleResult { bytes: Uint8Array; replaced: number[]; skipped: Array<{ page: number; reason: string }>; pageCount: number; masks_rebuilt: number[] }

/**
 * Pages 5 and 7 draw a soft-masked copy of the art over the lettering. Its soft mask is cut to the
 * ORIGINAL characters, so after the swap the old child's shape would still cover the lettering and
 * the new character would sit behind it. Rebuild it: old mask without the old child, plus the new
 * character. Returns a reason when the mask cannot be rebuilt (it is then left as it was).
 */
export function rebuildSoftMask(doc: PDFDocument, info: PageImageInfo, masks: (w: number, h: number) => ChildMasks | null): string | null {
  const img = doc.context.lookup(info.ref) as PDFStream;
  const smRef = img.dict.get(PDFName.of("SMask"));
  if (!(smRef instanceof PDFRef)) return "no soft mask";
  const sm = doc.context.lookup(smRef);
  if (!(sm instanceof PDFRawStream)) return "soft mask is not a raw stream";
  const w = (sm.dict.lookup(PDFName.of("Width")) as PDFNumber).asNumber();
  const h = (sm.dict.lookup(PDFName.of("Height")) as PDFNumber).asNumber();
  let oldMask: Uint8Array;
  try {
    oldMask = decodeGreyImage(sm, w, h);
  } catch (e) {
    return (e as Error).message;
  }
  const m = masks(w, h);
  if (!m) return "no child masks for this page";
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = Math.max(Math.round(oldMask[i] * (1 - m.old[i] / 255)), m.front[i]);
  const dict = sm.dict.clone(doc.context);
  dict.delete(PDFName.of("Filter"));
  dict.delete(PDFName.of("DecodeParms"));
  dict.delete(PDFName.of("Length"));
  dict.delete(PDFName.of("Decode"));
  dict.set(PDFName.of("ColorSpace"), PDFName.of("DeviceGray"));
  dict.set(PDFName.of("BitsPerComponent"), PDFNumber.of(8));
  const stream = doc.context.flateStream(out, {});
  for (const [k, v] of dict.entries()) stream.dict.set(k, v);
  doc.context.assign(smRef, stream);
  return null;
}

/**
 * Decode an 8-bit grey image stream (a soft mask) to one byte per pixel, 0 = transparent.
 * Handles FlateDecode with or without a PNG/TIFF predictor, DCTDecode (JPEG) and a /Decode [1 0]
 * inversion. Throws an Error with a plain reason when the stream cannot be read.
 */
export function decodeGreyImage(sm: PDFRawStream, w: number, h: number): Uint8Array {
  const bpc = (sm.dict.lookup(PDFName.of("BitsPerComponent")) as PDFNumber | undefined)?.asNumber() ?? 8;
  const f = sm.dict.lookup(PDFName.of("Filter"));
  const filters = f instanceof PDFArray ? f.asArray().map(String) : f ? [String(f)] : [];
  let px: Uint8Array;
  if (filters[filters.length - 1] === "/DCTDecode") {
    if (filters.length > 1) throw new Error(`soft mask filters ${filters.join(" ")} not supported`);
    const j = jpeg.decode(sm.contents, { useTArray: true, formatAsRGBA: false, maxMemoryUsageInMB: 1024 });
    if (j.width !== w || j.height !== h) throw new Error("soft mask JPEG has the wrong size");
    const comps = j.data.length / (w * h);
    if (!Number.isInteger(comps) || comps < 1) throw new Error("soft mask JPEG has an odd layout");
    px = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) px[i] = j.data[i * comps];
  } else {
    if (bpc !== 8) throw new Error(`soft mask has ${bpc} bits per component`);
    for (const name of filters) if (name !== "/FlateDecode") throw new Error(`soft mask filter ${name} not supported`);
    const raw = filters.length ? decodePDFRawStream(sm).decode() : sm.contents;
    const dp = sm.dict.lookup(PDFName.of("DecodeParms"));
    const parms = dp instanceof PDFArray ? dp.lookup(dp.size() - 1) : dp;
    const pred = parms instanceof PDFDict ? ((parms.lookup(PDFName.of("Predictor")) as PDFNumber | undefined)?.asNumber() ?? 1) : 1;
    if (parms instanceof PDFDict) {
      const colors = (parms.lookup(PDFName.of("Colors")) as PDFNumber | undefined)?.asNumber() ?? 1;
      const pbpc = (parms.lookup(PDFName.of("BitsPerComponent")) as PDFNumber | undefined)?.asNumber() ?? 8;
      if (colors !== 1 || pbpc !== 8) throw new Error("soft mask predictor layout not supported");
    }
    px = unpredict(raw, w, h, pred);
  }
  if (px.length < w * h) throw new Error("soft mask data too short");
  const dec = sm.dict.lookup(PDFName.of("Decode"));
  if (dec instanceof PDFArray && dec.size() >= 2 && (dec.lookup(0) as PDFNumber).asNumber() > (dec.lookup(1) as PDFNumber).asNumber()) {
    for (let i = 0; i < w * h; i++) px[i] = 255 - px[i];
  }
  return px.length === w * h ? px : px.subarray(0, w * h);
}

/** Undo a Flate predictor for 1 colour x 8 bits: 1 = none, 2 = TIFF, 10-15 = PNG (per-row filter byte). */
function unpredict(data: Uint8Array, w: number, h: number, pred: number): Uint8Array {
  if (pred <= 1) return data;
  const out = new Uint8Array(w * h);
  if (pred === 2) {
    for (let y = 0; y < h; y++) {
      let left = 0;
      for (let x = 0; x < w; x++) { const v = (data[y * w + x] + left) & 255; out[y * w + x] = v; left = v; }
    }
    return out;
  }
  if (pred < 10) throw new Error(`soft mask predictor ${pred} not supported`);
  const stride = w + 1;
  if (data.length < stride * h) throw new Error("soft mask data too short");
  for (let y = 0; y < h; y++) {
    const type = data[y * stride], row = y * w;
    for (let x = 0; x < w; x++) {
      const raw = data[y * stride + 1 + x];
      const a = x > 0 ? out[row + x - 1] : 0;
      const b = y > 0 ? out[row - w + x] : 0;
      const c = x > 0 && y > 0 ? out[row - w + x - 1] : 0;
      let v: number;
      switch (type) {
        case 0: v = raw; break;
        case 1: v = raw + a; break;
        case 2: v = raw + b; break;
        case 3: v = raw + ((a + b) >> 1); break;
        case 4: { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v = raw + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); break; }
        default: throw new Error(`soft mask PNG row filter ${type} not supported`);
      }
      out[row + x] = v & 255;
    }
  }
  return out;
}

/**
 * @param makeJpeg called with the target pixel size; returns JPEG bytes (quality 0.93) of the final.
 * @param makeMasks optional: the child masks of a locked final, used to rebuild the soft mask of a front
 *   copy (an image with a soft mask, drawn over a same-size base without one). Other masks stay as they are.
 */
export async function assemblePdf(
  source: Uint8Array,
  finals: Array<{
    page: number;
    /**
     * Open-source layers: the page is art, then the live text, then a front copy of the art whose
     * soft mask becomes the characters' cut-out. Needs a page with such a front copy.
     */
    layered?: boolean;
    makeJpeg: (width: number, height: number) => Promise<Uint8Array>;
    makeMasks?: (width: number, height: number) => Promise<ChildMasks | null>;
  }>,
): Promise<AssembleResult> {
  const doc = await PDFDocument.load(source, { updateMetadata: false });
  const replaced: number[] = [];
  const skipped: AssembleResult["skipped"] = [];
  const masksRebuilt: number[] = [];
  for (const f of finals) {
    if (f.page < 1 || f.page > doc.getPageCount()) { skipped.push({ page: f.page, reason: "page out of range" }); continue; }
    const layers = findPageArtLayers(doc, f.page);
    if (!layers.length) { skipped.push({ page: f.page, reason: "no image XObject on page" }); continue; }
    const jpeg = await f.makeJpeg(layers[0].width, layers[0].height);
    const hasMask = (i: PageImageInfo) => (doc.context.lookup(i.ref) as PDFStream).dict.get(PDFName.of("SMask")) instanceof PDFRef;
    const hasBase = layers.some((i) => !hasMask(i));
    if (f.layered && !hasBase) skipped.push({ page: f.page, reason: "no front copy of the art on this page; the text stays on top of the characters" });
    for (const info of layers) {
      const hasSMask = hasMask(info);
      replaceImageStream(doc, info, jpeg);
      // A soft mask is only a "characters in front of the text" mask on a copy drawn over a base. On a
      // single masked image (pages 8, 10, 12) it is the outline of the art: rebuilding it cuts holes.
      if (!hasSMask || !hasBase || !f.makeMasks) continue;
      const sm = doc.context.lookup((doc.context.lookup(info.ref) as PDFStream).dict.get(PDFName.of("SMask")) as PDFRef) as PDFStream;
      const w = (sm.dict.lookup(PDFName.of("Width")) as PDFNumber).asNumber();
      const h = (sm.dict.lookup(PDFName.of("Height")) as PDFNumber).asNumber();
      const masks = await f.makeMasks(w, h);
      const why = rebuildSoftMask(doc, info, () => masks);
      if (why) skipped.push({ page: f.page, reason: `soft mask kept as it was: ${why}` });
      else masksRebuilt.push(f.page);
    }
    replaced.push(f.page);
  }
  const bytes = await doc.save({ useObjectStreams: false });
  return { bytes, replaced, skipped, pageCount: doc.getPageCount(), masks_rebuilt: masksRebuilt };
}

/** Contact sheet helper: the JPEG bytes of each page's image (null if it is not a JPEG stream). */
export async function extractPageJpegs(pdf: Uint8Array): Promise<Array<Uint8Array | null>> {
  const doc = await PDFDocument.load(pdf, { updateMetadata: false });
  const out: Array<Uint8Array | null> = [];
  for (let i = 1; i <= doc.getPageCount(); i++) {
    const info = findPageImage(doc, i);
    const s = info ? (doc.context.lookup(info.ref) as PDFStream) : null;
    out.push(s && s instanceof PDFRawStream && s.dict.get(PDFName.of("Filter")) === PDFName.of("DCTDecode") ? s.contents : null);
  }
  return out;
}
