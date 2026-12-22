/**
 * Layer-split worker: a small HTTP service that runs the open-source models (BiRefNet cut-out,
 * LaMa fill) on CPU with ONNX Runtime. It runs apart from the dashboard (own systemd unit, own
 * memory limit), does ONE job at a time and frees the model after every job.
 *
 *   GET  /health
 *   POST /cutout           body: PNG/JPEG  -> PNG, grey = character alpha
 *   POST /inpaint?scale=   body: PNG RGBA, alpha 0 = fill this pixel -> PNG
 *
 * Env: LAYERSPLIT_PORT (5177), LAYERSPLIT_HOST (127.0.0.1), LAYERSPLIT_MODELS (dir with
 * birefnet-lite-dc.onnx and big-lama.onnx), LAYERSPLIT_THREADS (2), LAYERSPLIT_SECRET (optional;
 * required as header x-layersplit-secret when set, for a worker on another machine).
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { cutout, inpaint } from "../src/layersplit/core";
import { decodeImage, encodePng } from "../src/server/image";

const PORT = Number(process.env.LAYERSPLIT_PORT || 5177);
const HOST = process.env.LAYERSPLIT_HOST || "127.0.0.1";
const DIR = process.env.LAYERSPLIT_MODELS || "/opt/dd-layersplit/models";
const THREADS = Number(process.env.LAYERSPLIT_THREADS || 2);
const SECRET = process.env.LAYERSPLIT_SECRET || "";
const MODELS = { birefnet: join(DIR, "birefnet-lite-dc.onnx"), lama: join(DIR, "big-lama.onnx") };
const MAX_BODY = 40 * 1024 * 1024;
const MAX_QUEUE = 8;

const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

// ---- one job at a time
let chain: Promise<unknown> = Promise.resolve();
let queued = 0, busy = false, done = 0;
function serial<T>(fn: () => Promise<T>): Promise<T> {
  if (queued >= MAX_QUEUE) return Promise.reject(Object.assign(new Error("queue full"), { status: 503 }));
  queued++;
  const p = chain.then(async () => { queued--; busy = true; try { return await fn(); } finally { busy = false; done++; } });
  chain = p.catch(() => undefined);
  return p;
}

function readBody(req: IncomingMessage): Promise<Uint8Array> {
  return new Promise((res, rej) => {
    const parts: Buffer[] = []; let n = 0;
    req.on("data", (c: Buffer) => { n += c.length; if (n > MAX_BODY) { rej(Object.assign(new Error("body too large"), { status: 413 })); req.destroy(); } else parts.push(c); });
    req.on("end", () => res(new Uint8Array(Buffer.concat(parts))));
    req.on("error", rej);
  });
}

function send(res: ServerResponse, status: number, body: Uint8Array | string, type = "application/json") {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
}

const mb = () => Math.round(process.memoryUsage().rss / 1e6);

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  try {
    if (req.method === "GET" && url.pathname === "/health") {
      return send(res, 200, JSON.stringify({ ok: existsSync(MODELS.birefnet) && existsSync(MODELS.lama), busy, queued, done, rss_mb: mb(), models: { birefnet: existsSync(MODELS.birefnet), lama: existsSync(MODELS.lama) }, threads: THREADS }));
    }
    if (SECRET && req.headers["x-layersplit-secret"] !== SECRET) return send(res, 401, JSON.stringify({ error: "unauthorized" }));
    if (req.method !== "POST") return send(res, 404, JSON.stringify({ error: "not found" }));
    const bytes = await readBody(req);
    if (url.pathname === "/cutout") {
      const out = await serial(async () => {
        const t = Date.now();
        const img = decodeImage(bytes);
        const a = await cutout(img, MODELS.birefnet, { threads: THREADS });
        const grey = { width: img.width, height: img.height, data: new Uint8Array(a.length * 4) };
        for (let i = 0; i < a.length; i++) { grey.data[i * 4] = grey.data[i * 4 + 1] = grey.data[i * 4 + 2] = a[i]; grey.data[i * 4 + 3] = 255; }
        log(`cutout ${img.width}x${img.height} in ${((Date.now() - t) / 1000).toFixed(1)} s, rss ${mb()} MB`);
        return encodePng(grey);
      });
      return send(res, 200, out, "image/png");
    }
    if (url.pathname === "/inpaint") {
      const scale = Math.min(1, Math.max(0.1, Number(url.searchParams.get("scale") || 0.5)));
      const out = await serial(async () => {
        const t = Date.now();
        const img = decodeImage(bytes);
        const hole = new Uint8Array(img.width * img.height);
        for (let i = 0; i < hole.length; i++) hole[i] = img.data[i * 4 + 3] < 128 ? 1 : 0;
        for (let i = 0; i < hole.length; i++) img.data[i * 4 + 3] = 255;
        const filled = await inpaint(img, hole, MODELS.lama, { threads: THREADS, scale });
        log(`inpaint ${img.width}x${img.height} at ${scale} in ${((Date.now() - t) / 1000).toFixed(1)} s, rss ${mb()} MB`);
        return encodePng(filled);
      });
      return send(res, 200, out, "image/png");
    }
    return send(res, 404, JSON.stringify({ error: "not found" }));
  } catch (err) {
    const e = err as Error & { status?: number };
    log("error", e.message);
    if (!res.headersSent) send(res, e.status ?? 500, JSON.stringify({ error: e.message }));
  }
}).listen(PORT, HOST, () => log(`layer-split worker on http://${HOST}:${PORT} (models in ${DIR}, ${THREADS} threads)`));
