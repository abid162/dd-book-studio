/**
 * PDF assembly (§9). Replaces the image XObject(s) of each page in the ORIGINAL PDF with a
 * new JPEG stream (same Width x Height, /DCTDecode, /DeviceRGB, 8 bpc, no /DecodeParms).
 * Pages are not rebuilt, so the text layer stays untouched. Runs in the browser and in Node.
 */
import { decodePDFRawStream, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream } from "pdf-lib";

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
  const bpc = (sm.dict.lookup(PDFName.of("BitsPerComponent")) as PDFNumber | undefined)?.asNumber() ?? 8;
  const filter = sm.dict.get(PDFName.of("Filter"));
  if (bpc !== 8) return `soft mask has ${bpc} bits per component`;
  if (filter && filter !== PDFName.of("FlateDecode")) return `soft mask filter ${String(filter)} not supported`;
  if (sm.dict.get(PDFName.of("DecodeParms"))) return "soft mask uses a predictor";
  const oldMask = filter ? decodePDFRawStream(sm).decode() : sm.contents;
  if (oldMask.length < w * h) return "soft mask data too short";
  const m = masks(w, h);
  if (!m) return "no child masks for this page";
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = Math.max(Math.round(oldMask[i] * (1 - m.old[i] / 255)), m.front[i]);
  const dict = sm.dict.clone(doc.context);
  dict.delete(PDFName.of("Filter"));
  dict.delete(PDFName.of("DecodeParms"));
  dict.delete(PDFName.of("Length"));
  const stream = doc.context.flateStream(out, {});
  for (const [k, v] of dict.entries()) stream.dict.set(k, v);
  doc.context.assign(smRef, stream);
  return null;
}

/**
 * @param makeJpeg called with the target pixel size; returns JPEG bytes (quality 0.93) of the final.
 * @param makeMasks optional: the child masks of a locked final, used to rebuild soft masks.
 */
export async function assemblePdf(
  source: Uint8Array,
  finals: Array<{
    page: number;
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
    for (const info of layers) {
      const hasSMask = (doc.context.lookup(info.ref) as PDFStream).dict.get(PDFName.of("SMask")) instanceof PDFRef;
      replaceImageStream(doc, info, jpeg);
      if (!hasSMask || !f.makeMasks) continue;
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
