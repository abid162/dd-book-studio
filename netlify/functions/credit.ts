/**
 * GET                    -> { hold }   null, or why and since when work is waiting for credit
 * POST {action: "check"} -> { hold }   test now instead of at the next check time
 */
import { authed, body, json } from "../../src/server/http";
import { checkCredit, creditHold } from "../../src/server/credit";
import { HttpError } from "../../src/server/services";

export default authed(async (req) => {
  if (req.method === "POST") {
    const b = await body<{ action?: string }>(req);
    if (b.action !== "check") throw new HttpError(400, "bad action");
    await checkCredit({ force: true });
  } else if (req.method !== "GET") throw new HttpError(405, "GET or POST");
  const h = await creditHold();
  return json({ hold: h && { since: h.since, needs: h.needs, reason: h.reason, last_check_at: h.last_check_at, next_check_at: h.next_check_at, testing: !!h.trial } });
});
