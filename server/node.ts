/**
 * Self-hosted entry point (Ubuntu server behind nginx). Replaces Netlify:
 *  - serves the built frontend from dist/ (SPA fallback),
 *  - answers /.netlify/functions/<name> with the same handlers Netlify runs, so the frontend is unchanged,
 *  - runs "-background" handlers in this process after answering 202, like Netlify background functions,
 *  - runs the queue dispatcher on a timer instead of Netlify's scheduled function.
 *
 * Env (on top of .env.example): PORT (default 5176), HOST (default 127.0.0.1), PUBLIC_URL,
 * DIST_DIR, DISPATCH_EVERY_SECONDS (default 60, 0 = off).
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { dispatch } from "../src/server/dispatcher";
import { env } from "../src/server/env";

import advanceBackground from "../netlify/functions/advance-background";
import assembleBackground from "../netlify/functions/assemble-background";
import authCheck from "../netlify/functions/auth-check";
import authLogin from "../netlify/functions/auth-login";
import builds from "../netlify/functions/builds";
import characters from "../netlify/functions/characters";
import mockFile from "../netlify/functions/mock-file";
import mockTick from "../netlify/functions/mock-tick";
import credit from "../netlify/functions/credit";
import layers from "../netlify/functions/layers";
import orders from "../netlify/functions/orders";
import pageAction from "../netlify/functions/page-action";
import runs from "../netlify/functions/runs";
import settings from "../netlify/functions/settings";
import signedUrl from "../netlify/functions/signed-url";

type Handler = (req: Request) => Promise<Response | void> | Response | void;

const PORT = Number(process.env.PORT || 5176);
const HOST = process.env.HOST || "127.0.0.1";
process.env.INTERNAL_URL ||= `http://127.0.0.1:${PORT}`;

const DIST = resolve(process.env.DIST_DIR || join(process.cwd(), "dist"));
const MAX_BODY = 12 * 1024 * 1024; // JSON only; files go straight to Supabase via signed URLs
const DISPATCH_EVERY_S = Number(process.env.DISPATCH_EVERY_SECONDS ?? 60);

const HANDLERS: Record<string, Handler> = {
  "advance-background": advanceBackground,
  "assemble-background": assembleBackground,
  "auth-check": authCheck,
  "auth-login": authLogin,
  builds,
  characters,
  credit,
  layers,
  orders,
  "page-action": pageAction,
  runs,
  settings,
  "signed-url": signedUrl,
};
const MOCK_ONLY: Record<string, Handler> = { "mock-file": mockFile, "mock-tick": mockTick };

const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);
const logErr = (...a: unknown[]) => console.error(new Date().toISOString(), ...a);

// ---------------------------------------------------------------- background work
const inFlight = new Set<Promise<unknown>>();
function runInBackground(name: string, p: Promise<unknown>) {
  const tracked = p.catch((e) => logErr(`${name} failed:`, e)).finally(() => inFlight.delete(tracked));
  inFlight.add(tracked);
}

// ---------------------------------------------------------------- login throttle
// The site is plain http on a public IP: slow down password guessing (per client IP).
const attempts = new Map<string, { n: number; since: number }>();
const WINDOW_MS = 15 * 60_000;
const MAX_ATTEMPTS = 10;
function loginBlocked(ip: string) {
  const a = attempts.get(ip);
  if (!a || Date.now() - a.since > WINDOW_MS) return false;
  return a.n >= MAX_ATTEMPTS;
}
function noteLogin(ip: string, ok: boolean) {
  if (ok) { attempts.delete(ip); return; }
  const a = attempts.get(ip);
  if (!a || Date.now() - a.since > WINDOW_MS) attempts.set(ip, { n: 1, since: Date.now() });
  else a.n++;
}
setInterval(() => { for (const [k, v] of attempts) if (Date.now() - v.since > WINDOW_MS) attempts.delete(k); }, WINDOW_MS).unref();

// ---------------------------------------------------------------- helpers
const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "same-origin",
};

function send(res: ServerResponse, status: number, body: string | Buffer, headers: Record<string, string> = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8", ...headers });
  res.end(body);
}

function clientIp(req: IncomingMessage) {
  const fwd = req.headers["x-real-ip"];
  return (Array.isArray(fwd) ? fwd[0] : fwd) || req.socket.remoteAddress || "?";
}

async function readBody(req: IncomingMessage, max = MAX_BODY): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

function toRequest(req: IncomingMessage, body: Buffer | undefined): Request {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const x of v) headers.append(k, x);
    else headers.set(k, v);
  }
  // Build from a fixed origin: paths like "//?x" must not be read as a host name.
  return new Request(`http://127.0.0.1:${PORT}${req.url ?? "/"}`, {
    method: req.method,
    headers,
    body: body && body.length ? new Uint8Array(body) : undefined,
  });
}

async function writeResponse(res: ServerResponse, r: Response) {
  const headers: Record<string, string | string[]> = { ...SECURITY_HEADERS };
  r.headers.forEach((v, k) => { if (k !== "set-cookie") headers[k] = v; });
  const cookies = r.headers.getSetCookie();
  if (cookies.length) headers["set-cookie"] = cookies;
  res.writeHead(r.status, headers);
  res.end(Buffer.from(await r.arrayBuffer()));
}

// ---------------------------------------------------------------- functions
async function handleFunction(name: string, req: IncomingMessage, res: ServerResponse) {
  const handler = HANDLERS[name] ?? (env().MOCK_MODE ? MOCK_ONLY[name] : undefined);
  if (!handler) return send(res, 404, "not found");

  const ip = clientIp(req);
  const isLogin = name === "auth-login" && req.method === "POST";
  if (isLogin && loginBlocked(ip)) {
    return send(res, 429, JSON.stringify({ error: "Too many attempts. Try again in 15 minutes." }), { "content-type": "application/json" });
  }

  const body = ["GET", "HEAD"].includes(req.method ?? "GET") ? undefined : await readBody(req, name === "mock-file" || name === "orders" || name === "builds" ? 45 * 1024 * 1024 : MAX_BODY);
  const request = toRequest(req, body);

  if (name.endsWith("-background")) {
    send(res, 202, "");
    runInBackground(name, Promise.resolve(handler(request)));
    return;
  }
  const r = await handler(request);
  if (isLogin && r) noteLogin(ip, r.status < 400);
  if (!r) return send(res, 204, "");
  await writeResponse(res, r);
}

// ---------------------------------------------------------------- static files
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8",
  ".map": "application/json",
};

function serveStatic(pathname: string, req: IncomingMessage, res: ServerResponse) {
  let rel: string;
  try { rel = decodeURIComponent(pathname); } catch { return send(res, 400, "bad path"); }
  let file = resolve(DIST, "." + rel);
  if (file !== DIST && !file.startsWith(DIST + sep)) return send(res, 404, "not found");
  // Dotfiles are never served.
  if (rel.split("/").some((seg) => seg.startsWith("."))) return send(res, 404, "not found");
  const isFile = existsSync(file) && statSync(file).isFile();
  if (!isFile) {
    // SPA fallback for app routes; real missing assets stay 404.
    if (extname(rel)) return send(res, 404, "not found");
    file = join(DIST, "index.html");
    if (!existsSync(file)) return send(res, 503, "frontend not built (dist/index.html missing)");
  }
  const immutable = file.startsWith(join(DIST, "assets") + sep);
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    "content-type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
    "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
  });
  if (req.method === "HEAD") return res.end();
  createReadStream(file).on("error", () => res.destroy()).pipe(res);
}

// ---------------------------------------------------------------- server
const server = createServer(async (req, res) => {
  const started = Date.now();
  try {
    const url = req.url ?? "/";
    const pathname = url.split("?")[0] || "/";
    if (pathname === "/healthz") {
      return send(res, 200, JSON.stringify({ ok: true, mock: env().MOCK_MODE, inflight: inFlight.size, dispatcher: lastDispatch }), { "content-type": "application/json", "cache-control": "no-store" });
    }
    const fn = /^\/\.netlify\/functions\/([\w-]+)\/?$/.exec(pathname);
    if (fn) await handleFunction(fn[1], req, res);
    // Stable public path for the shop's order webhook (same handler).
    else if (/^\/api\/orders\/?$/.test(pathname)) await handleFunction("orders", req, res);
    else if (req.method === "GET" || req.method === "HEAD") serveStatic(pathname, req, res);
    else send(res, 405, "method not allowed");
  } catch (err) {
    const status = (err as { status?: number }).status ?? 500;
    if (status >= 500) logErr("request failed", req.method, req.url, err);
    if (!res.headersSent) send(res, status, JSON.stringify({ error: status >= 500 ? "server error" : (err as Error).message }), { "content-type": "application/json" });
    else res.destroy();
  } finally {
    const ms = Date.now() - started;
    if (ms > 5000) log(`slow ${req.method} ${req.url} ${ms}ms`);
  }
});
server.requestTimeout = 120_000;
server.headersTimeout = 30_000;

// ---------------------------------------------------------------- dispatcher timer
let dispatching = false;
let lastDispatch: { at: string; ok: boolean; sent?: number; advanced?: number; error?: string } | null = null;
async function tick() {
  if (dispatching) return; // never overlap
  dispatching = true;
  try {
    const r = await dispatch({ allowSleep: true, budgetMs: Math.max(5_000, DISPATCH_EVERY_S * 1000 - 10_000) });
    lastDispatch = { at: new Date().toISOString(), ok: true, sent: r.sent.length, advanced: r.advanced.length };
    if (r.sent.length || r.advanced.length || r.timedOut.length) log("dispatch", JSON.stringify(r));
  } catch (err) {
    lastDispatch = { at: new Date().toISOString(), ok: false, error: (err as Error).message };
    logErr("dispatch failed:", err);
  } finally {
    dispatching = false;
  }
}

// One bad request or job must never take the whole process down.
process.on("unhandledRejection", (e) => logErr("unhandledRejection:", e));
process.on("uncaughtException", (e) => logErr("uncaughtException:", e));

let timer: NodeJS.Timeout | undefined;
server.listen(PORT, HOST, () => {
  const e = env();
  log(`DD Book Studio on http://${HOST}:${PORT} (mock=${e.MOCK_MODE}, public=${e.PUBLIC_URL || "-"}, dist=${DIST})`);
  if (!existsSync(join(DIST, "index.html"))) logErr(`warning: ${DIST}/index.html missing, run npm run build`);
  if (DISPATCH_EVERY_S > 0) {
    timer = setInterval(tick, DISPATCH_EVERY_S * 1000);
    setTimeout(tick, 5_000).unref();
  } else log("dispatcher timer off (DISPATCH_EVERY_SECONDS=0)");
});

async function shutdown(sig: string) {
  log(`${sig}: stopping (background tasks in flight: ${inFlight.size})`);
  if (timer) clearInterval(timer);
  server.close();
  // Give running page steps a moment; anything cut off is picked up again by the dispatcher's recovery.
  await Promise.race([Promise.allSettled([...inFlight]), new Promise((r) => setTimeout(r, 20_000))]);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
