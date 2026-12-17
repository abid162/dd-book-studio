import { assemblePdf } from "../lib/pdfAssemble";
import { bookConfig } from "./config";
import { db } from "./db";
import { decodeImage, encodeJpeg, resize, type RGBA } from "./image";
import { storage } from "./storage";
import { logEvent, maskPathFor } from "./state-machine";

/** Server-side variant of the browser assembly (pure JS resize + JPEG q93). */
export async function assembleServerSide(runId: string) {
  const prs = (await db().listPageRuns(runId)).filter((p) => p.final_approved && p.current_final_path);
  const source = await storage().download(bookConfig().source_pdf);
  const res = await assemblePdf(
    source,
    prs.map((p) => ({
      page: p.page,
      makeJpeg: async (w, h) => encodeJpeg(resize(decodeImage(await storage().download(p.current_final_path!)), w, h), 93),
      makeMasks: async (w, h) => {
        const mp = maskPathFor(p.current_final_path!);
        if (!mp || !(await storage().exists(mp))) return null;
        return splitMasks(resize(decodeImage(await storage().download(mp)), w, h));
      },
    })),
  );
  const out = `pipeline-runs/runs/${runId}/book.pdf`;
  await storage().upload(out, res.bytes, "application/pdf");
  await logEvent(runId, null, `Assembled PDF (${res.pageCount} pages, replaced ${res.replaced.join(", ") || "none"}${res.masks_rebuilt.length ? `, front masks rebuilt on ${res.masks_rebuilt.join(", ")}` : ""}${res.skipped.length ? `, skipped ${res.skipped.map((s) => `${s.page}: ${s.reason}`).join("; ")}` : ""}) -> ${out}`);
  return { ...res, path: out };
}

/** R channel = new character, G channel = old child layer (see lock.ts). */
export function splitMasks(img: RGBA) {
  const n = img.width * img.height, front = new Uint8Array(n), old = new Uint8Array(n);
  for (let i = 0; i < n; i++) { front[i] = img.data[i * 4]; old[i] = img.data[i * 4 + 1]; }
  return { front, old };
}
