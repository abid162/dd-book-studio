/**
 * Open-source layers end to end, on a real page: makes page 5's layers with the layer-split
 * worker (LAYERSPLIT_URL, or the mock stand-in), the front mask of a "finished" page, and
 * assembles that page into the PDF the layered way.
 *   npx tsx scripts/layersplit-e2e.ts <page art .png/.jpg> <book .pdf> <out dir> [page]
 * Writes characters.png, plate.png, gen_input.png, front.png and book.pdf to <out dir>.
 */
export {};
import { mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
const [art, pdf, out, pageArg] = process.argv.slice(2);
const page = Number(pageArg || 5);
process.env.MOCK_MODE = "true";
process.env.MOCK_ROOT = join(out, "mock-root");
rmSync(process.env.MOCK_ROOT, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const { pageConfig, openLayerPaths } = await import("../src/server/config");
const { mockWrite, storage } = await import("../src/server/storage");
const { decodeImage, encodePng, encodeJpeg, resize } = await import("../src/server/image");
const { ensurePageLayers, ensureFrontMask, layerSplitUrl } = await import("../src/server/layers");
const { assemblePdf } = await import("../src/lib/pdfAssemble");
const { splitMasks } = await import("../src/server/pdf");

const pc = pageConfig(page);
if (pc.layers !== "open") throw new Error(`page ${page} is not set to open-source layers`);
// the page art at the size the pipeline's original has (page_w x page_h)
const original = resize(decodeImage(new Uint8Array(readFileSync(art))), pc.map.page_w, pc.map.page_h);
mockWrite(pc.original, encodeJpeg(original, 95));

console.log(`worker: ${layerSplitUrl() || "mock"}`);
let t = Date.now();
const meta = await ensurePageLayers(page, true);
console.log(`layers made in ${(Date.now() - t) / 1000} s`, meta);
const p = openLayerPaths(page);
for (const [name, path] of [["characters", p.child], ["plate", p.plate], ["gen_input", p.gen_input]] as const)
  writeFileSync(join(out, `${name}.png`), await storage().download(path));

// a "finished" page: the original itself stands in for the final render
const finalPath = `pipeline-runs/runs/e2e/page-${page}_final_locked.png`;
mockWrite(finalPath, encodePng(original));
t = Date.now();
const fm = await ensureFrontMask(page, finalPath);
console.log(`front mask in ${(Date.now() - t) / 1000} s -> ${fm}`);
const front = decodeImage(await storage().download(fm!));
writeFileSync(join(out, "front.png"), encodePng(front));

const res = await assemblePdf(new Uint8Array(readFileSync(pdf)), [{
  page, layered: true,
  makeJpeg: async (w, h) => encodeJpeg(resize(original, w, h), 93),
  makeMasks: async (w, h) => splitMasks(resize(front, w, h)),
}]);
writeFileSync(join(out, "book.pdf"), res.bytes);
console.log("assembled", { replaced: res.replaced, masks_rebuilt: res.masks_rebuilt, skipped: res.skipped });
