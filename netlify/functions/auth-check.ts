import { authed, isAuthed, json } from "../../src/server/http";
import { env } from "../../src/server/env";

export default authed(async (req) => {
  const ok = await isAuthed(req);
  const e = env();
  return json({ authed: ok, mock: ok ? e.MOCK_MODE : undefined, claude_mock: ok ? !e.ANTHROPIC_API_KEY : undefined }, ok ? 200 : 401);
}, { public: true });
