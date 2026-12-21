/** HTTP-facing operations for characters built from a photo (dashboard and shop orders). */
import { timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { z } from "zod";
import { env } from "./env";
import { storage } from "./storage";
import { db } from "./db";
import { COVER_PAGE } from "./types";
import { PHOTO_FORMATS_LABEL, photoToPng, sniffPhoto } from "./photo-formats";
import { HttpError } from "./services";
import { TEMPLATE_KINDS } from "./settings";
import {
  advanceBuild, buildPaths, reviewAction, createBuild, createTemplateBuild, findBuildByOrder, getBuild, listBuilds, photoUploadPath, restartBuild, type Build,
} from "./character-build";

/** Per photo, before conversion. Phones' full-size JPEG/HEIC files are 2-12 MB. */
export const MAX_PHOTO_BYTES = 15 * 1024 * 1024;
/** Below this nothing can be recovered; between this and ENHANCE_BELOW (400) the build enhances the photo first. */
const MIN_SHORT_SIDE = 150;
const Kind = z.enum(TEMPLATE_KINDS);
const Name = z.string().trim().min(1).max(24).regex(/^[\p{L} '\-]+$/u, "letters, spaces, apostrophes and dashes only");
/** base64, optionally as a data: URL */
const Photo = z.string().min(100).max(Math.ceil((MAX_PHOTO_BYTES * 4) / 3) + 200);

/**
 * Takes a buyer photo in any supported format (sniffed from the bytes), converts it to an upright PNG
 * and stores only that. The original file is never stored.
 */
const fromBase64 = (p: string): Uint8Array => new Uint8Array(Buffer.from(p.replace(/^data:[^,]*;base64,/, ""), "base64"));

async function intakePhotos(photos: Uint8Array[]): Promise<string[]> {
  const paths: string[] = [];
  for (let k = 0; k < photos.length; k++) {
    const bytes = photos[k];
    const label = photos.length > 1 ? `Photo ${k + 1}` : "The photo";
    if (bytes.length > MAX_PHOTO_BYTES) throw new HttpError(400, `${label} is larger than ${MAX_PHOTO_BYTES / 1024 / 1024} MB.`);
    if (!sniffPhoto(bytes)) throw new HttpError(400, `${label} is not a supported image. Use ${PHOTO_FORMATS_LABEL}.`);
    let png: Awaited<ReturnType<typeof photoToPng>>;
    try { png = await photoToPng(bytes); } catch (err) { throw new HttpError(400, `${label}: ${(err as Error).message}`); }
    if (Math.min(png.width, png.height) < MIN_SHORT_SIDE) throw new HttpError(400, `${label} is too small (at least ${MIN_SHORT_SIDE} px on the short side).`);
    const path = photoUploadPath(k + 1);
    await storage().upload(path, png.png, "image/png");
    paths.push(path);
  }
  return paths;
}

// ---------------------------------------------------------------- dashboard
const NewBuildSchema = z.object({
  name: Name,
  kind: Kind,
  photos: z.array(Photo).min(1).max(2),
});

export async function startBuildFromDashboard(input: unknown) {
  const d = NewBuildSchema.parse(input);
  const photos = await intakePhotos(d.photos.map(fromBase64));
  const b = await createBuild({ name: d.name, kind: d.kind, photos, source: "dashboard" });
  void advanceBuild(b.id);
  return b;
}

export async function buildView(id: string) {
  const b = await getBuild(id);
  if (!b) throw new HttpError(404, "Build not found");
  const urls = await storage().signedUrls(buildPaths(b), 3600);
  return { build: b, urls };
}

export async function makeTemplate(input: unknown) {
  const d = z.object({ kind: Kind }).parse(input);
  try { return await createTemplateBuild(d.kind); } catch (err) { throw new HttpError(400, (err as Error).message); }
}

export async function buildAction(input: unknown) {
  const d = z.object({ id: z.string(), action: z.enum(["confirm", "retry", "restart"]), note: z.string().max(300).nullish() }).parse(input);
  try {
    if (d.action === "restart") return await restartBuild(d.id);
    return await reviewAction(d.id, d.action, d.note);
  } catch (err) {
    throw new HttpError(400, (err as Error).message);
  }
}

export { listBuilds };

// ---------------------------------------------------------------- shop orders
export function checkOrderSecret(req: Request) {
  const want = env().ORDER_API_SECRET;
  if (!want) throw new HttpError(503, "Order API is off (ORDER_API_SECRET not set).");
  const got = req.headers.get("x-dd-order-secret") ?? "";
  const a = Buffer.from(got), b = Buffer.from(want);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new HttpError(401, "unauthorized");
}

const OrderSchema = z.object({
  order_ref: z.string().trim().min(1).max(80).regex(/^[\w.\-#]+$/),
  child_name: Name,
  kind: Kind,
  /** base64 (optionally a data: URL): JPEG, PNG, HEIC/HEIF, WebP or AVIF */
  photos: z.array(Photo).max(2).default([]),
  /** or public https links to the same files (e.g. the shop's own upload storage); fetched once at intake */
  photo_urls: z.array(z.string().trim().url().max(2000)).max(2).default([]),
  consent: z.literal(true),
}).refine((d) => d.photos.length + d.photo_urls.length >= 1 && d.photos.length + d.photo_urls.length <= 2, {
  message: "send 1 or 2 photos in total (photos and/or photo_urls)", path: ["photos"],
});

// ---------------------------------------------------------------- photo links
/** Addresses a photo link may never point at (this server, its LAN, cloud metadata). */
const PRIVATE = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]] as const) PRIVATE.addSubnet(net, bits, "ipv4");
// No "::ffff:0:0/96" rule: Node's BlockList checks every IPv4 address against it too, which would block them all.
// IPv4-mapped IPv6 addresses are unwrapped in isPrivateAddress instead.
for (const [net, bits] of [["::", 127], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) PRIVATE.addSubnet(net, bits, "ipv6");

/** True for loopback, LAN, link-local, CGNAT, multicast and other non-public addresses. */
export function isPrivateAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return isPrivateAddress(mapped[1]);
  const family = isIP(address);
  if (!family) return true;
  return PRIVATE.check(address, family === 6 ? "ipv6" : "ipv4");
}
const FETCH_TIMEOUT_MS = 20_000;

async function assertPublicHost(url: URL) {
  // MOCK_MODE tests serve fixtures from a local http server.
  if (env().MOCK_MODE) return;
  if (url.protocol !== "https:") throw new Error("the link must start with https://");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addrs = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host, { all: true });
  if (!addrs.length) throw new Error("the host does not resolve");
  for (const a of addrs) if (isPrivateAddress(a.address)) throw new Error(`the link points at a private address (${a.address})`);
}

/** Downloads one buyer photo from a public https link (max 3 redirects, MAX_PHOTO_BYTES, 20 s). */
async function fetchPhoto(raw: string): Promise<Uint8Array> {
  let url = new URL(raw);
  const deadline = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  for (let hop = 0; hop <= 3; hop++) {
    await assertPublicHost(url);
    const r = await fetch(url, { redirect: "manual", signal: deadline, headers: { accept: "image/*" } });
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) {
      await r.body?.cancel();
      url = new URL(r.headers.get("location")!, url);
      continue;
    }
    if (!r.ok || !r.body) throw new Error(`the link answered HTTP ${r.status}`);
    if (Number(r.headers.get("content-length") ?? 0) > MAX_PHOTO_BYTES) throw new Error(`larger than ${MAX_PHOTO_BYTES / 1024 / 1024} MB`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const c of r.body as unknown as AsyncIterable<Uint8Array>) {
      size += c.length;
      if (size > MAX_PHOTO_BYTES) throw new Error(`larger than ${MAX_PHOTO_BYTES / 1024 / 1024} MB`);
      chunks.push(c);
    }
    return new Uint8Array(Buffer.concat(chunks));
  }
  throw new Error("too many redirects");
}

async function orderPhotos(d: { photos: string[]; photo_urls: string[] }): Promise<Uint8Array[]> {
  const out: Uint8Array[] = d.photos.map(fromBase64);
  for (let k = 0; k < d.photo_urls.length; k++) {
    try {
      out.push(await fetchPhoto(d.photo_urls[k]));
    } catch (err) {
      const e = err as Error;
      const why = e.name === "TimeoutError" || e.name === "AbortError" ? "the download timed out" : e.message;
      throw new HttpError(400, `Photo link ${k + 1} could not be downloaded: ${why}.`);
    }
  }
  return out;
}

// ---------------------------------------------------------------- create (idempotent per order_ref)
/** One create at a time per order_ref, so a webhook retry that lands mid-upload cannot start a second build. */
const creating = new Map<string, Promise<unknown>>();

/**
 * Starts the build for an order. Sending the same order_ref again is safe: while the earlier build is
 * running or done it is returned unchanged (200, duplicate: true) and nothing new starts. Only a failed
 * build is replaced, which is how the shop sends a new photo after needs_new_photo.
 */
export async function createOrder(input: unknown): Promise<{ code: 200 | 201; body: Awaited<ReturnType<typeof orderStatus>> & { duplicate: boolean } }> {
  const d = OrderSchema.parse(input);
  const key = d.order_ref.toLowerCase();
  while (creating.has(key)) await creating.get(key)!.catch(() => undefined);
  const p = (async () => {
    const existing = await findBuildByOrder(d.order_ref);
    if (existing && existing.status !== "failed") return { code: 200 as const, body: { ...(await orderStatus(existing)), duplicate: true } };
    const paths = await intakePhotos(await orderPhotos(d));
    const b = await createBuild({ name: d.child_name, kind: d.kind, photos: paths, source: "order", order_ref: d.order_ref });
    void advanceBuild(b.id);
    return { code: 201 as const, body: { ...(await orderStatus(b)), duplicate: false } };
  })();
  creating.set(key, p);
  try { return await p; } finally { creating.delete(key); }
}

/** How long the image links in an order status stay valid. */
const IMAGE_LINK_SECONDS = 7 * 24 * 3600;
const absolute = (u: string) => (u.startsWith("/") ? env().PUBLIC_URL + u : u);

/**
 * What the shop may show the customer. Images appear in this order, each once it is final:
 *   avatar_url     the child's head-and-shoulders portrait in the book's style (after the studio approves it,
 *                  while studio review is on), character_url the full-body character with the same timing,
 *   cover_url      the book cover with the child, once the cover page is accepted.
 * stage: avatar -> cover -> book -> complete (or failed). Links are signed and valid for 7 days.
 * The studio's review is internal: the shop only sees "running".
 */
export async function orderStatus(b: Build) {
  const failed = b.status === "failed";
  let avatar_url: string | null = null, character_url: string | null = null, cover_url: string | null = null;
  let book_status: string | null = null;
  if (b.status === "done") {
    const paths = [b.portrait, b.ref_full].filter((p): p is string => !!p);
    const urls = paths.length ? await storage().signedUrls(paths, IMAGE_LINK_SECONDS).catch(() => ({} as Record<string, string>)) : {};
    avatar_url = b.portrait && urls[b.portrait] ? absolute(urls[b.portrait]) : null;
    character_url = b.ref_full && urls[b.ref_full] ? absolute(urls[b.ref_full]) : null;
  }
  if (b.run_id) {
    const [run, cover] = await Promise.all([db().getRun(b.run_id), db().getPageRun(b.run_id, COVER_PAGE)]);
    book_status = run?.status ?? null;
    if (cover?.step === "done" && cover.current_final_path) {
      cover_url = absolute(await storage().signedUrl(cover.current_final_path, IMAGE_LINK_SECONDS).catch(() => "")) || null;
    }
  }
  const stage = failed ? "failed"
    : !avatar_url ? "avatar"
    : !cover_url ? "cover"
    : book_status === "done" ? "complete"
    : "book";
  return {
    order_ref: b.order_ref,
    status: b.status === "awaiting_review" ? "running" : b.status,
    stage,
    step: b.step,
    needs_new_photo: failed && /^Photo not usable/.test(b.error ?? ""),
    message: failed ? b.error : null,
    avatar_url,
    character_url,
    cover_url,
    book_status,
    run_id: b.run_id,
  };
}

export async function orderByRef(ref: string) {
  const b = await findBuildByOrder(ref);
  if (!b) throw new HttpError(404, "Order not found");
  return b;
}
