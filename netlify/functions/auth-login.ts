import { timingSafeEqual } from "node:crypto";
import { authed, body, clearCookie, json, sessionCookie } from "../../src/server/http";
import { env } from "../../src/server/env";
import { HttpError } from "../../src/server/services";

export default authed(async (req) => {
  if (req.method === "DELETE") return json({ ok: true }, 200, { "set-cookie": clearCookie() });
  if (req.method !== "POST") throw new HttpError(405, "POST only");
  const { password } = await body<{ password?: string }>(req);
  const expected = env().APP_PASSWORD;
  if (!expected) throw new HttpError(500, "APP_PASSWORD is not set");
  const a = Buffer.from(String(password ?? ""));
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    await new Promise((r) => setTimeout(r, 500));
    throw new HttpError(401, "Wrong password");
  }
  return json({ ok: true }, 200, { "set-cookie": await sessionCookie() });
}, { public: true });
