/** MOCK_MODE only: serves / accepts files in mock-storage/ via signed (HMAC) URLs. */
import { existsSync, readFileSync } from "node:fs";
import { env } from "../../src/server/env";
import { assertWritable, contentTypeFor, mockFsPath, mockVerify, mockWrite } from "../../src/server/storage";

export default async (req: Request) => {
  if (!env().MOCK_MODE) return new Response("not found", { status: 404 });
  const u = new URL(req.url);
  const path = u.searchParams.get("path") ?? "";
  const exp = Number(u.searchParams.get("exp"));
  const sig = u.searchParams.get("sig") ?? "";
  try {
    if (req.method === "PUT") {
      if (!mockVerify(path, exp, "put", sig)) return new Response("bad signature", { status: 403 });
      assertWritable(path);
      mockWrite(path, new Uint8Array(await req.arrayBuffer()));
      return new Response(JSON.stringify({ ok: true, path }), { headers: { "content-type": "application/json" } });
    }
    if (!mockVerify(path, exp, "get", sig)) return new Response("bad signature", { status: 403 });
    const p = mockFsPath(path);
    if (!existsSync(p)) return new Response("not found", { status: 404 });
    return new Response(readFileSync(p), { headers: { "content-type": contentTypeFor(path), "cache-control": "private, max-age=3600" } });
  } catch (err) {
    return new Response((err as Error).message, { status: 400 });
  }
};
