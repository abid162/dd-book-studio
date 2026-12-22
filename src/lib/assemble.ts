/** Browser PDF assembly: canvas resize (high quality) + JPEG 0.93, then pdf-lib stream replacement. */
import { assemblePdf, type AssembleResult } from "./pdfAssemble";
import { uploadTo } from "./api";

async function loadImage(url: string): Promise<ImageBitmap> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  return createImageBitmap(await res.blob());
}

async function toJpeg(bitmap: ImageBitmap, w: number, h: number): Promise<Uint8Array> {
  const canvas = document.createElement("canvas");
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext("2d")!;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bitmap, 0, 0, w, h);
  const blob: Blob = await new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error("toBlob failed"))), "image/jpeg", 0.93));
  return new Uint8Array(await blob.arrayBuffer());
}

/** R = new character, G = old child layer (written by the server's background lock). */
async function toMasks(url: string, w: number, h: number) {
  const res = await fetch(url);
  if (!res.ok) return null;
  const bitmap = await createImageBitmap(await res.blob(), { colorSpaceConversion: "none", premultiplyAlpha: "none" });
  const canvas = document.createElement("canvas");
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext("2d")!;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  const front = new Uint8Array(w * h), old = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) { front[i] = d[i * 4]; old[i] = d[i * 4 + 1]; }
  return { front, old };
}

export interface Manifest {
  source_pdf_url: string;
  finals: Array<{ page: number; url: string; mask_url?: string; layered?: boolean }>;
  upload: { url: string; method: "PUT"; headers: Record<string, string>; path: string };
  file_name: string;
}

export async function assembleInBrowser(m: Manifest, onProgress?: (msg: string) => void): Promise<AssembleResult & { blob: Blob }> {
  onProgress?.("Downloading the source PDF");
  const src = new Uint8Array(await (await fetch(m.source_pdf_url)).arrayBuffer());
  const result = await assemblePdf(
    src,
    m.finals.map((f) => ({
      page: f.page,
      layered: f.layered,
      makeJpeg: async (w, h) => {
        onProgress?.(`Page ${f.page}: resizing to ${w}x${h}`);
        return toJpeg(await loadImage(f.url), w, h);
      },
      makeMasks: f.mask_url ? async (w, h) => {
        onProgress?.(`Page ${f.page}: rebuilding the front mask`);
        return toMasks(f.mask_url!, w, h);
      } : undefined,
    })),
  );
  const blob = new Blob([result.bytes as BlobPart], { type: "application/pdf" });
  onProgress?.("Uploading book.pdf");
  await uploadTo(m.upload, blob);
  return { ...result, blob };
}
