/**
 * Shop orders (server to server, header X-DD-Order-Secret = ORDER_API_SECRET).
 * POST { order_ref, child_name, kind: "boy"|"girl"|"girl_hijab", photos: [base64], consent: true } -> order status
 * GET  ?ref=<order_ref>                                                                 -> order status
 */
import { authed, body, json } from "../../src/server/http";
import { HttpError } from "../../src/server/services";
import { checkOrderSecret, createOrder, orderByRef, orderStatus } from "../../src/server/build-api";

export default authed(async (req) => {
  checkOrderSecret(req);
  if (req.method === "GET") return json(await orderStatus(await orderByRef(new URL(req.url).searchParams.get("ref") ?? "")));
  if (req.method === "POST") {
    return json(await createOrder(await body<Record<string, unknown>>(req)), 201);
  }
  throw new HttpError(405, "GET or POST");
}, { public: true });
