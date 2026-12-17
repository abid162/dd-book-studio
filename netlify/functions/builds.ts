/**
 * Characters built from a photo (dashboard).
 * GET            -> { builds }            list
 * GET ?id=<id>   -> { build, urls }       one build with signed image URLs
 * POST { action: "create", name, kind, photos: [base64] }     -> { build }  (JPEG, PNG, HEIC/HEIF, WebP, AVIF; converted to PNG)
 * POST { action: "make-template", kind: "boy" }               -> { build }  (the boy template, made from the book)
 * POST { action: "confirm" | "retry" | "restart", id, note? } -> { build }
 */
import { authed, body, json } from "../../src/server/http";
import { HttpError } from "../../src/server/services";
import { buildAction, buildView, listBuilds, makeTemplate, startBuildFromDashboard } from "../../src/server/build-api";

export default authed(async (req) => {
  if (req.method === "GET") {
    const id = new URL(req.url).searchParams.get("id");
    return json(id ? await buildView(id) : { builds: await listBuilds() });
  }
  if (req.method === "POST") {
    const b = await body<Record<string, unknown>>(req);
    if (b.action === "create") return json({ build: await startBuildFromDashboard(b) }, 201);
    if (b.action === "make-template") return json({ build: await makeTemplate(b) }, 201);
    return json({ build: await buildAction(b) });
  }
  throw new HttpError(405, "GET or POST");
});
