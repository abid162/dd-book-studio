/**
 * Shop orders (server to server, header X-DD-Order-Secret = ORDER_API_SECRET).
 * POST { order_ref, child_name, kind: "boy"|"girl"|"girl_hijab", photos: [base64], consent: true } -> order status
 * GET  ?ref=<order_ref>                                                                 -> order status
 * POST { action: "confirm" | "retry", order_ref, note? }                                -> order status (buyer confirmation)
 */
import { authed, body, json } from "../../src/server/http";
import { HttpError } from "../../src/server/services";
import { buildAction, checkOrderSecret, createOrder, orderByRef, orderStatus } from "../../src/server/build-api";

export default authed(async (req) => {
  checkOrderSecret(req);
  if (req.method === "GET") return json(await orderStatus(await orderByRef(new URL(req.url).searchParams.get("ref") ?? "")));
  if (req.method === "POST") {
    const b = await body<Record<string, unknown>>(req);
    if (b.action === "confirm" || b.action === "retry") {
      const build = await orderByRef(String(b.order_ref ?? ""));
      return json(await orderStatus(await buildAction({ id: build.id, action: b.action, note: b.note })));
    }
    return json(await createOrder(b), 201);
  }
  throw new HttpError(405, "GET or POST");
}, { public: true });
