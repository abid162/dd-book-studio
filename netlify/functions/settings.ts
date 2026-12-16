import { authed, body, json } from "../../src/server/http";
import { getSettings, saveSettings } from "../../src/server/settings";
import { HttpError } from "../../src/server/services";

export default authed(async (req) => {
  if (req.method === "GET") return json({ settings: await getSettings() });
  if (req.method === "POST") return json({ settings: await saveSettings(await body(req)) });
  throw new HttpError(405, "GET or POST");
});
