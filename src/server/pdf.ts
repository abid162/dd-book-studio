import { assemblePdf } from "../lib/pdfAssemble";
import { bookConfig } from "./config";
import { db } from "./db";
import { decodeImage, encodeJpeg, resize } from "./image";
import { storage } from "./storage";
import { logEvent } from "./state-machine";

/** Server-side variant of the browser assembly (pure JS resize + JPEG q93). */
export async function assembleServerSide(runId: string) {
  const prs = (await db().listPageRuns(runId)).filter((p) => p.final_approved && p.current_final_path);
  const source = await storage().download(bookConfig().source_pdf);
  const res = await assemblePdf(
    source,
    prs.map((p) => ({
      page: p.page,
      makeJpeg: async (w, h) => encodeJpeg(resize(decodeImage(await storage().download(p.current_final_path!)), w, h), 93),
    })),
  );
  const out = `pipeline-runs/runs/${runId}/book.pdf`;
  await storage().upload(out, res.bytes, "application/pdf");
  await logEvent(runId, null, `Assembled PDF (${res.pageCount} pages, replaced ${res.replaced.join(", ") || "none"}${res.skipped.length ? `, skipped ${res.skipped.map((s) => `${s.page}: ${s.reason}`).join("; ")}` : ""}) -> ${out}`);
  return { ...res, path: out };
}
