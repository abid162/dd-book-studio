import { authed, body, json } from "../../src/server/http";
import { HttpError, pageAction } from "../../src/server/services";

/** POST { run_id, page, action: approve|retry|fallback|mark-done|reset, notes? } */
export default authed(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "POST only");
  return json({ page: await pageAction(await body(req)) });
});
