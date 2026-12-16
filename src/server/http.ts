import { SignJWT, jwtVerify } from "jose";
import { ZodError } from "zod";
import { env } from "./env";
import { HttpError } from "./services";

export const COOKIE = "dd_session";
const WEEK = 7 * 24 * 3600;

function key() {
  const s = env().SESSION_SECRET;
  if (s.length < 32) throw new HttpError(500, "SESSION_SECRET must be set (32+ chars)");
  return new TextEncoder().encode(s);
}

export async function sessionCookie(): Promise<string> {
  const jwt = await new SignJWT({ sub: "dd-user" }).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime(`${WEEK}s`).sign(key());
  const secure = env().PUBLIC_URL.startsWith("https://") ? "; Secure" : "";
  return `${COOKIE}=${jwt}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${WEEK}${secure}`;
}
export const clearCookie = () => `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;

function readCookie(req: Request, name: string) {
  const raw = req.headers.get("cookie") ?? "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

export async function isAuthed(req: Request): Promise<boolean> {
  const tok = readCookie(req, COOKIE);
  if (!tok) return false;
  try { await jwtVerify(tok, key()); return true; } catch { return false; }
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
}

/** Wrap a handler: require the session cookie, map errors to JSON responses. */
export function authed(handler: (req: Request) => Promise<Response>, opts: { public?: boolean } = {}) {
  return async (req: Request): Promise<Response> => {
    try {
      if (!opts.public && !(await isAuthed(req))) return json({ error: "unauthorized" }, 401);
      return await handler(req);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      if (err instanceof ZodError) return json({ error: "invalid input", issues: err.issues }, 400);
      console.error(err);
      return json({ error: (err as Error).message ?? "server error" }, 500);
    }
  };
}

export async function body<T = unknown>(req: Request): Promise<T> {
  try { return (await req.json()) as T; } catch { throw new HttpError(400, "invalid JSON body"); }
}
