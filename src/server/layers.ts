/**
 * Open-source page layers (pages with layers: "open" in config/pages.json).
 *
 * Instead of the Canva-made files, the page's working layers are made from its original art by
 * the layer-split worker (server/layersplit.ts): BiRefNet cuts out the characters, LaMa fills
 * their area for the working background (plate), and gen_input is the cut-out on white. They are
 * made once per page and kept in pipeline-runs/layers/<book>/page-NN/.
 *
 * In the PDF the page stays three layers: the art, the book's own live text on top of it, and the
 * copy of the art drawn in front of the lettering, whose mask is a BiRefNet cut-out of the
 * characters on the finished page (frontMaskFor).
 */
import { bookConfig, openLayerPages, openLayerPaths, pageConfig } from "./config";
import { decodeImage, encodePng, type RGBA } from "./image";
import { storage } from "./storage";
import { env } from "./env";
import { frontMaskImage, genInputFrom, splitPage, type SplitModels } from "../layersplit/split";

export function layerSplitUrl() {
  return (process.env.LAYERSPLIT_URL || (env().MOCK_MODE ? "" : "http://127.0.0.1:5177")).replace(/\/+$/, "");
}

/** Calls the worker; in MOCK_MODE without a worker URL, a cheap stand-in so the e2e runs anywhere. */
export function splitModels(): SplitModels {
  const url = layerSplitUrl();
  if (!url) return mockModels;
  const headers: Record<string, string> = { "content-type": "application/octet-stream" };
  if (process.env.LAYERSPLIT_SECRET) headers["x-layersplit-secret"] = process.env.LAYERSPLIT_SECRET;
  const post = async (path: string, body: Uint8Array) => {
    let res: Response;
    try {
      res = await fetch(`${url}${path}`, { method: "POST", headers, body: body as BodyInit, signal: AbortSignal.timeout(10 * 60_000) });
    } catch (e) {
      throw new Error(`Layer-split worker not reachable at ${url} (${(e as Error).message}). Is the dd-layersplit service running?`);
    }
    if (!res.ok) throw new Error(`Layer-split worker ${path} failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    return decodeImage(new Uint8Array(await res.arrayBuffer()));
  };
  return {
    async cutout(img) {
      const g = await post("/cutout", encodePng(img));
      const a = new Uint8Array(img.width * img.height);
      for (let i = 0; i < a.length; i++) a[i] = g.data[i * 4];
      return a;
    },
    async inpaint(img, hole, scale) {
      const rgba = new Uint8Array(img.data);
      for (let i = 0; i < hole.length; i++) rgba[i * 4 + 3] = hole[i] ? 0 : 255;
      return post(`/inpaint?scale=${scale}`, encodePng({ width: img.width, height: img.height, data: rgba }));
    },
  };
}

/** Mock: everything that is not near-white sky counts as character; holes get the image's mean colour. */
const mockModels: SplitModels = {
  async cutout(img) {
    const a = new Uint8Array(img.width * img.height);
    const cx = img.width * 0.62, cy = img.height * 0.5, rx = img.width * 0.2, ry = img.height * 0.4;
    for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
      const d = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
      a[y * img.width + x] = d < 1 ? 255 : 0;
    }
    return a;
  },
  async inpaint(img, hole) {
    const out = new Uint8Array(img.data);
    for (let i = 0; i < hole.length; i++) if (hole[i]) { out[i * 4] = 120; out[i * 4 + 1] = 170; out[i * 4 + 2] = 90; }
    return { ...img, data: out };
  },
};

export interface SplitMeta { page: number; made_at: string; source: string; width: number; height: number; seconds: number; worker: string }

export async function layerStatus(page: number): Promise<{ page: number; ready: boolean; meta: SplitMeta | null; paths: ReturnType<typeof openLayerPaths> }> {
  const paths = openLayerPaths(page);
  const st = storage();
  if (!(await st.exists(paths.meta))) return { page, ready: false, meta: null, paths };
  const meta = JSON.parse(new TextDecoder().decode(await st.download(paths.meta))) as SplitMeta;
  return { page, ready: true, meta, paths };
}

const running = new Map<number, Promise<SplitMeta>>();

/** Make the page's layers if they are not there yet (or always, with force). One page at a time. */
export async function ensurePageLayers(page: number, force = false): Promise<SplitMeta | null> {
  if (!openLayerPages().includes(page)) return null;
  if (!force) {
    const s = await layerStatus(page);
    if (s.ready) return s.meta;
  }
  const inFlight = running.get(page);
  if (inFlight) return inFlight;
  const p = makePageLayers(page).finally(() => running.delete(page));
  running.set(page, p);
  return p;
}

async function makePageLayers(page: number): Promise<SplitMeta> {
  const pc = pageConfig(page);
  const paths = openLayerPaths(page);
  const st = storage();
  const t = Date.now();
  const art = decodeImage(await st.download(pc.original));
  const { characters, plate } = await splitPage(art, splitModels());
  await st.upload(paths.child, encodePng(characters), "image/png");
  await st.upload(paths.plate, encodePng(plate), "image/png");
  await st.upload(paths.gen_input, encodePng(genInputFrom(characters, pc.map)), "image/png");
  const meta: SplitMeta = { page, made_at: new Date().toISOString(), source: pc.original, width: art.width, height: art.height, seconds: Math.round((Date.now() - t) / 100) / 10, worker: layerSplitUrl() || "mock" };
  await st.upload(paths.meta, new TextEncoder().encode(JSON.stringify(meta, null, 2)), "application/json");
  return meta;
}

/** Where the front mask of a finished page is kept: next to the final. */
export function frontMaskPath(finalPath: string) {
  return finalPath.replace(/\.(png|jpe?g|webp)$/i, "") + "_front.png";
}

/**
 * Mask for the PDF's front copy of an "open" page: R = BiRefNet cut-out of the finished page's
 * characters, G = 255 (the old mask is replaced, not patched). Made once, then reused.
 */
export async function ensureFrontMask(page: number, finalPath: string): Promise<string | null> {
  if (!openLayerPages().includes(page)) return null;
  const path = frontMaskPath(finalPath);
  const st = storage();
  if (await st.exists(path)) return path;
  const img: RGBA = decodeImage(await st.download(finalPath));
  const alpha = await splitModels().cutout(img);
  await st.upload(path, encodePng(frontMaskImage(alpha, img.width, img.height)), "image/png");
  return path;
}

export { openLayerPages, bookConfig };
