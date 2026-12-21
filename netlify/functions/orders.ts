/**
 * Shop orders (server to server, header X-DD-Order-Secret = ORDER_API_SECRET).
 * POST { order_ref, child_name, kind: "boy"|"girl"|"girl_hijab", photos?: [base64], photo_urls?: [https], consent: true }
 *      -> 201 order status (new build) | 200 order status with duplicate: true (same order_ref already running or done)
 * GET  ?ref=<order_ref> -> order status
 * Also served at /api/orders by the self-hosted server. Spec for the shop: docs/ORDER_WEBHOOK.md
 */
import { authed, body, json } from "../../src/server/http";
import { HttpError } from "../../src/server/services";
import { checkOrderSecret, createOrder, orderByRef, orderStatus } from "../../src/server/build-api";

export default authed(async (req) => {
  checkOrderSecret(req);
  if (req.method === "GET") return json(await orderStatus(await orderByRef(new URL(req.url).searchParams.get("ref") ?? "")));
  if (req.method === "POST") {
    const r = await createOrder(await body<Record<string, unknown>>(req));
    return json(r.body, r.code);
  }
  throw new HttpError(405, "GET or POST");
}, { public: true });
