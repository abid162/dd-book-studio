import { authed, body, json } from "../../src/server/http";
import { HttpError } from "../../src/server/services";
import { ensurePageLayers, layerSplitUrl, layerStatus, openLayerPages } from "../../src/server/layers";
import { storage } from "../../src/server/storage";

/** Last error per page from a "Split again" started here (in-process, self-hosted). */
const lastError = new Map<number, string>();
const busy = new Set<number>();

async function workerHealth() {
  const url = layerSplitUrl();
  if (!url) return { url: "mock", ok: true, detail: "mock mode (no worker)" };
  try {
    const r = await fetch(`${url}/health`, { signal: AbortSignal.timeout(4000) });
    const h = (await r.json()) as { ok: boolean; busy: boolean; queued: number; models: Record<string, boolean> };
    return { url, ok: !!h.ok, detail: h.ok ? (h.busy ? `busy, ${h.queued} waiting` : "ready") : `models missing: ${Object.entries(h.models).filter(([, v]) => !v).map(([k]) => k).join(", ")}` };
  } catch (e) {
    return { url, ok: false, detail: `not reachable (${(e as Error).message})` };
  }
}

export default authed(async (req) => {
  if (req.method === "GET") {
    const pages = await Promise.all(openLayerPages().map(async (page) => {
      const s = await layerStatus(page);
      const urls = s.ready ? await storage().signedUrls([s.paths.child, s.paths.plate, s.paths.gen_input]) : {};
      return {
        page, ready: s.ready, meta: s.meta, splitting: busy.has(page), error: lastError.get(page) ?? null,
        urls: s.ready ? { characters: urls[s.paths.child], plate: urls[s.paths.plate], gen_input: urls[s.paths.gen_input] } : null,
      };
    }));
    return json({ worker: await workerHealth(), pages });
  }
  if (req.method === "POST") {
    const { page } = await body<{ page: number }>(req);
    if (!openLayerPages().includes(page)) throw new HttpError(400, `Page ${page} does not use open-source layers (config/pages.json)`);
    if (busy.has(page)) return json({ started: false, splitting: true }, 202);
    busy.add(page); lastError.delete(page);
    ensurePageLayers(page, true)
      .catch((e) => lastError.set(page, (e as Error).message))
      .finally(() => busy.delete(page));
    return json({ started: true }, 202);
  }
  throw new HttpError(405, "GET or POST");
});
