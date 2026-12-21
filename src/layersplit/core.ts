/**
 * Open-source layer split, CPU only (ONNX Runtime):
 *   cutout  - BiRefNet: a soft mask (0-255) of the characters on a page.
 *   inpaint - LaMa (big-lama, exported to ONNX): fills a masked hole from its surroundings.
 * A session is created for one call and released straight after, so the process stays small
 * between jobs. The caller runs one call at a time.
 */
import type { InferenceSession, Tensor } from "onnxruntime-node";
import { resize, type RGBA } from "../server/image";

type Ort = typeof import("onnxruntime-node");
let ortP: Promise<Ort> | null = null;
const ort = () => (ortP ??= import("onnxruntime-node"));

export interface ModelPaths { birefnet: string; lama: string }
export interface RunOpts { threads?: number }

async function session(path: string, o: RunOpts): Promise<InferenceSession> {
  const { InferenceSession } = await ort();
  return InferenceSession.create(path, {
    executionProviders: ["cpu"],
    intraOpNumThreads: o.threads ?? 2,
    interOpNumThreads: 1,
    graphOptimizationLevel: "all",
    // the memory arena keeps the peak allocation around; off = memory goes back after each call
    enableCpuMemArena: false,
    enableMemPattern: false,
  });
}

async function run(path: string, o: RunOpts, feeds: (T: typeof Tensor, names: readonly string[]) => Record<string, Tensor>): Promise<Tensor> {
  const { Tensor: T } = await ort();
  const s = await session(path, o);
  try {
    const out = await s.run(feeds(T, s.inputNames));
    return out[s.outputNames[s.outputNames.length - 1]];
  } finally {
    await s.release();
  }
}

const BIREFNET_SIZE = 1024;
/** Longest edge LaMa works at (about 1 GB of memory at 800 x 400). */
export const LAMA_MAX_EDGE = 800;
const MEAN = [0.485, 0.456, 0.406], STD = [0.229, 0.224, 0.225];

/** BiRefNet soft mask of the foreground (the characters), at the image's own size. */
export async function cutout(img: RGBA, model: string, o: RunOpts = {}): Promise<Uint8Array> {
  const S = BIREFNET_SIZE, N = S * S;
  const small = resize(img, S, S);
  const x = new Float32Array(3 * N);
  for (let i = 0; i < N; i++) for (let c = 0; c < 3; c++) x[c * N + i] = (small.data[i * 4 + c] / 255 - MEAN[c]) / STD[c];
  const y = await run(model, o, (T, names) => ({ [names[0]]: new T("float32", x, [1, 3, S, S]) }));
  const logits = y.data as Float32Array; // [1,1,S,S], the last (finest) output
  const p = new Float32Array(N);
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < N; i++) { const v = 1 / (1 + Math.exp(-logits[i])); p[i] = v; if (v < lo) lo = v; if (v > hi) hi = v; }
  const span = hi - lo || 1;
  const m: RGBA = { width: S, height: S, data: new Uint8Array(N * 4) };
  for (let i = 0; i < N; i++) { const v = Math.round(((p[i] - lo) / span) * 255); m.data[i * 4] = m.data[i * 4 + 1] = m.data[i * 4 + 2] = v; m.data[i * 4 + 3] = 255; }
  const big = resize(m, img.width, img.height);
  const a = new Uint8Array(img.width * img.height);
  for (let i = 0; i < a.length; i++) a[i] = big.data[i * 4];
  return a;
}

/**
 * LaMa fill of `hole` (1 = fill, 0 = keep). The model sees the image at `scale` (0.5 gives big
 * holes more structure, as IOPaint does); pixels outside the hole are always the original ones.
 */
export async function inpaint(img: RGBA, hole: Uint8Array, model: string, o: RunOpts & { scale?: number } = {}): Promise<RGBA> {
  // LaMa's memory grows with the pixel count (full size 1568x784 needs ~6 GB, half size ~1 GB),
  // so the long edge the model sees is capped.
  const scale = Math.min(o.scale ?? 1, LAMA_MAX_EDGE / Math.max(img.width, img.height));
  const W = Math.max(8, Math.round(img.width * scale)), H = Math.max(8, Math.round(img.height * scale));
  const PW = Math.ceil(W / 8) * 8, PH = Math.ceil(H / 8) * 8;
  const small = resize(img, W, H);
  const mImg: RGBA = { width: img.width, height: img.height, data: new Uint8Array(img.width * img.height * 4) };
  for (let i = 0; i < hole.length; i++) mImg.data[i * 4] = hole[i] ? 255 : 0;
  const mSmall = resize(mImg, W, H);
  const NP = PW * PH;
  const x = new Float32Array(3 * NP), m = new Float32Array(NP);
  for (let yy = 0; yy < PH; yy++) {
    const sy = yy < H ? yy : 2 * H - 1 - yy; // mirror the padding
    for (let xx = 0; xx < PW; xx++) {
      const sx = xx < W ? xx : 2 * W - 1 - xx;
      const si = sy * W + sx, di = yy * PW + xx;
      for (let c = 0; c < 3; c++) x[c * NP + di] = small.data[si * 4 + c] / 255;
      m[di] = mSmall.data[si * 4] > 0 ? 1 : 0;
    }
  }
  const y = await run(model, o, (T, names) => ({ [names[0]]: new T("float32", x, [1, 3, PH, PW]), [names[1]]: new T("float32", m, [1, 1, PH, PW]) }));
  const out = y.data as Float32Array;
  const fill: RGBA = { width: W, height: H, data: new Uint8Array(W * H * 4) };
  for (let yy = 0; yy < H; yy++) for (let xx = 0; xx < W; xx++) {
    const si = yy * PW + xx, di = (yy * W + xx) * 4;
    for (let c = 0; c < 3; c++) fill.data[di + c] = Math.max(0, Math.min(255, Math.round(out[c * NP + si] * 255)));
    fill.data[di + 3] = 255;
  }
  const up = resize(fill, img.width, img.height);
  const res: RGBA = { width: img.width, height: img.height, data: new Uint8Array(img.data) };
  for (let i = 0; i < hole.length; i++) if (hole[i]) { const p = i * 4; res.data[p] = up.data[p]; res.data[p + 1] = up.data[p + 1]; res.data[p + 2] = up.data[p + 2]; res.data[p + 3] = 255; }
  return res;
}
