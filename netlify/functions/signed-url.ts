import { authed, json } from "../../src/server/http";
import { HttpError } from "../../src/server/services";
import { splitPath, storage } from "../../src/server/storage";

const READABLE = ["book-layers", "pipeline-assets", "pipeline-runs", "books"];

/** GET ?path=<bucket/key>  -> { url } (1 hour) */
export default authed(async (req) => {
  const path = new URL(req.url).searchParams.get("path") ?? "";
  const { bucket } = splitPath(path);
  if (!READABLE.includes(bucket)) throw new HttpError(400, "unknown bucket");
  return json({ url: await storage().signedUrl(path, 3600) });
});
