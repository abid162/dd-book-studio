/**
 * PDF assembly (§9). Replaces the single image XObject of each page in the ORIGINAL PDF with a
 * new JPEG stream (same Width x Height, /DCTDecode, /DeviceRGB, 8 bpc, no /DecodeParms).
 * Pages are not rebuilt, so the text layer stays untouched. Runs in the browser and in Node.
 */
import { PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream } from "pdf-lib";

export interface PageImageInfo { page: number; name: string; ref: PDFRef; width: number; height: number }

/** Find the image XObject of a (1-based) page. Picks the largest if there are several. */
export function findPageImage(doc: PDFDocument, pageNumber: number): PageImageInfo | null {
  const page = doc.getPage(pageNumber - 1);
  const resources = page.node.Resources();
  if (!resources) return null;
  const xobjs = resources.lookupMaybe(PDFName.of("XObject"), PDFDict);
  if (!xobjs) return null;
  let best: PageImageInfo | null = null;
  for (const [name, value] of xobjs.entries()) {
    if (!(value instanceof PDFRef)) continue;
    const obj = doc.context.lookup(value);
    if (!(obj instanceof PDFStream)) continue;
    if (obj.dict.get(PDFName.of("Subtype")) !== PDFName.of("Image")) continue;
    const w = (obj.dict.lookup(PDFName.of("Width")) as PDFNumber).asNumber();
    const h = (obj.dict.lookup(PDFName.of("Height")) as PDFNumber).asNumber();
    if (!best || w * h > best.width * best.height) best = { page: pageNumber, name: name.asString(), ref: value, width: w, height: h };
  }
  return best;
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

export interface AssembleResult { bytes: Uint8Array; replaced: number[]; skipped: Array<{ page: number; reason: string }>; pageCount: number }

/**
 * @param makeJpeg called with the target pixel size; returns JPEG bytes (quality 0.93) of the final.
 */
export async function assemblePdf(
  source: Uint8Array,
  finals: Array<{ page: number; makeJpeg: (width: number, height: number) => Promise<Uint8Array> }>,
): Promise<AssembleResult> {
  const doc = await PDFDocument.load(source, { updateMetadata: false });
  const replaced: number[] = [];
  const skipped: AssembleResult["skipped"] = [];
  for (const f of finals) {
    if (f.page < 1 || f.page > doc.getPageCount()) { skipped.push({ page: f.page, reason: "page out of range" }); continue; }
    const info = findPageImage(doc, f.page);
    if (!info) { skipped.push({ page: f.page, reason: "no image XObject on page" }); continue; }
    replaceImageStream(doc, info, await f.makeJpeg(info.width, info.height));
    replaced.push(f.page);
  }
  const bytes = await doc.save({ useObjectStreams: false });
  return { bytes, replaced, skipped, pageCount: doc.getPageCount() };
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
