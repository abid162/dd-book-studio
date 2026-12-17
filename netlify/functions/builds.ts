/**
 * Characters built from a photo (dashboard).
 * GET            -> { builds }            list
 * GET ?id=<id>   -> { build, urls }       one build with signed image URLs
 * POST { action: "upload-urls", count, ext }                  -> signed upload URLs for the photos
 * POST { action: "create", name, kind, photo_paths }          -> { build }
 * POST { action: "confirm" | "retry" | "restart", id, note? } -> { build }
 */
import { authed, body, json } from "../../src/server/http";
import { HttpError } from "../../src/server/services";
import { buildAction, buildView, listBuilds, photoUploadUrls, startBuildFromDashboard } from "../../src/server/build-api";

export default authed(async (req) => {
  if (req.method === "GET") {
    const id = new URL(req.url).searchParams.get("id");
    return json(id ? await buildView(id) : { builds: await listBuilds() });
  }
  if (req.method === "POST") {
    const b = await body<Record<string, unknown>>(req);
    if (b.action === "upload-urls") return json(await photoUploadUrls(b.count, b.ext));
    if (b.action === "create") return json({ build: await startBuildFromDashboard(b) }, 201);
    return json({ build: await buildAction(b) });
  }
  throw new HttpError(405, "GET or POST");
});
