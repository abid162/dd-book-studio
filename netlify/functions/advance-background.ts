/**
 * Background function (up to 15 min): one page's state transitions incl. Claude calls.
 * Invoked by the dispatcher / run actions with an HMAC header, or by a logged-in user.
 */
import { advance } from "../../src/server/state-machine";
import { isAuthed } from "../../src/server/http";
import { verifyInternalSig } from "../../src/server/trigger";

export default async (req: Request) => {
  const raw = await req.text();
  if (!verifyInternalSig(raw, req.headers.get("x-dd-internal")) && !(await isAuthed(req))) {
    console.warn("advance-background: unauthorized");
    return;
  }
  const { run_id, page } = JSON.parse(raw) as { run_id: string; page: number };
  await advance(run_id, Number(page));
};
