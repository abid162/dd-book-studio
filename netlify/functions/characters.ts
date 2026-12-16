import { authed, body, json } from "../../src/server/http";
import { characterUploadUrls, createCharacter, HttpError, listCharacters } from "../../src/server/services";

export default authed(async (req) => {
  if (req.method === "GET") return json({ characters: await listCharacters() });
  if (req.method === "POST") {
    const b = await body<Record<string, unknown>>(req);
    if (b.action === "upload-urls") return json(await characterUploadUrls(b.slug));
    return json({ character: await createCharacter(b) }, 201);
  }
  throw new HttpError(405, "GET or POST");
});
