/** Creates mock-storage/ with placeholder layers, brand refs, cover and a 20-page source PDF. */
import { existsSync } from "node:fs";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { bookConfig, pad } from "../config";
import { blank, encodeJpeg, encodePng, fillRect, placeholder, drawText } from "../image";
import { mockFsPath, mockWrite } from "../storage";
import { CHILD_PAGES, TOTAL_PAGES } from "../types";

const COLORS: Array<[number, number, number]> = [[66, 133, 180], [94, 160, 90], [200, 140, 60], [150, 100, 170], [70, 150, 150], [180, 90, 90]];

export async function seedMockStorage(opts: { ifMissing?: boolean } = {}) {
  const cfg = bookConfig();
  if (opts.ifMissing && existsSync(mockFsPath(cfg.source_pdf))) return false;

  for (const n of CHILD_PAGES) {
    const pc = cfg.pages.find((p) => p.page === n)!;
    const { page_w: W, page_h: H } = pc.map;
    const col = COLORS[n % COLORS.length];
    // original page: scene with a "boy" block
    const original = placeholder(W, H, col, [`PAGE ${pad(n)}`, "ORIGINAL"]);
    fillRect(original, Math.round(W * 0.42), Math.round(H * 0.3), Math.round(W * 0.16), Math.round(H * 0.6), [120, 80, 40]);
    drawText(original, "BOY", Math.round(W * 0.45), Math.round(H * 0.55), 6, [255, 255, 255]);
    mockWrite(pc.original, encodeJpeg(original, 90));
    mockWrite(pc.plate, encodePng(placeholder(W, H, col, [`PAGE ${pad(n)}`, "CLEAN PLATE"])));
    const child = blank(W, H, [0, 0, 0], 0);
    fillRect(child, Math.round(W * 0.42), Math.round(H * 0.3), Math.round(W * 0.16), Math.round(H * 0.6), [120, 80, 40]);
    mockWrite(pc.child, encodePng(child));
    const [gw, gh] = pc.map.size.split("x").map(Number);
    const gen = blank(gw, gh, [255, 255, 255]);
    fillRect(gen, Math.round(gw * 0.35), Math.round(gh * 0.15), Math.round(gw * 0.3), Math.round(gh * 0.75), [120, 80, 40]);
    drawText(gen, `GEN INPUT P${pad(n)}`, 20, 20, 5, [40, 40, 40]);
    mockWrite(pc.gen_input, encodePng(gen));
  }
  const brandNames = ["MOO 1", "MOO 2", "BAA 1", "BAA 2", "BEAR HAT", "BEAR VEST"];
  cfg.brand_refs.forEach((p, i) => mockWrite(p, encodePng(placeholder(512, 512, [230, 180, 40], ["BRAND", brandNames[i]]))));
  mockWrite(cfg.cover.image, encodePng(placeholder(1024, 1024, [60, 110, 160], ["THE WELL", "BOY", "BUILT", "COVER"])));
  // an existing character folder that must never be touched
  mockWrite("pipeline-assets/characters/girl/ref_full.png", encodePng(placeholder(512, 768, [200, 120, 160], ["GIRL", "FULL"])));
  mockWrite("pipeline-assets/characters/girl/ref_outfit.png", encodePng(placeholder(512, 768, [200, 120, 160], ["GIRL", "OUTFIT"])));

  // 20-page source PDF: one image per page + selectable text with the [Child] placeholder
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let n = 1; n <= TOTAL_PAGES; n++) {
    const pc = cfg.pages.find((p) => p.page === n);
    const W = pc?.map.page_w ?? 1452, H = pc?.map.page_h ?? 728;
    const img = pc ? null : placeholder(W, H, n === 1 ? [60, 110, 160] : [120, 120, 120], [`PAGE ${pad(n)}`, n === 1 ? "COVER" : "UNCHANGED"]);
    const bytes = img ? encodeJpeg(img, 85) : new Uint8Array(await (await import("node:fs/promises")).readFile(mockFsPath(pc!.original)));
    const jpg = await doc.embedJpg(bytes);
    const page = doc.addPage([W / 2, H / 2]);
    page.drawImage(jpg, { x: 0, y: 0, width: W / 2, height: H / 2 });
    page.drawText(`Page ${n}. [Child] and the bear went to the well.`, { x: 20, y: 20, size: 14, font, color: rgb(1, 1, 1) });
  }
  mockWrite(cfg.source_pdf, await doc.save());
  return true;
}
