/** HTTP-facing operations for characters built from a photo (dashboard and shop orders). */
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { env } from "./env";
import { storage } from "./storage";
import { decodeImage, isJpeg, isPng } from "./image";
import { HttpError } from "./services";
import { TEMPLATE_KINDS } from "./settings";
import {
  advanceBuild, buildPaths, buyerAction, createBuild, findBuildByOrder, getBuild, listBuilds, photoUploadPath, restartBuild, type Build,
} from "./character-build";

const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const Kind = z.enum(TEMPLATE_KINDS);
const Name = z.string().trim().min(1).max(24).regex(/^[\p{L} '\-]+$/u, "letters, spaces, apostrophes and dashes only");

/** A photo must be a real PNG/JPEG we can decode, big enough to show a face. */
async function checkPhoto(path: string) {
  if (!(await storage().exists(path))) throw new HttpError(400, `Upload missing: ${path}`);
  const bytes = await storage().download(path);
  if (bytes.length > MAX_PHOTO_BYTES) throw new HttpError(400, "Photo is larger than 8 MB.");
  if (!isPng(bytes) && !isJpeg(bytes)) throw new HttpError(400, "Photos must be JPEG or PNG.");
  const img = decodeImage(bytes);
  if (Math.min(img.width, img.height) < 400) throw new HttpError(400, "Photo is too small (at least 400 px on the short side).");
}

// ---------------------------------------------------------------- dashboard
export async function photoUploadUrls(countRaw: unknown, extRaw: unknown) {
  const count = z.number().int().min(1).max(2).parse(countRaw ?? 1);
  const ext = z.enum(["jpg", "png"]).parse(extRaw ?? "jpg");
  const out = [];
  for (let k = 1; k <= count; k++) out.push(await storage().signedUploadUrl(photoUploadPath(k, ext)));
  return { uploads: out };
}

const NewBuildSchema = z.object({
  name: Name,
  kind: Kind,
  photo_paths: z.array(z.string().startsWith("pipeline-runs/builds/uploads/")).min(1).max(2),
});

export async function startBuildFromDashboard(input: unknown) {
  const d = NewBuildSchema.parse(input);
  for (const p of d.photo_paths) await checkPhoto(p);
  const b = await createBuild({ name: d.name, kind: d.kind, photos: d.photo_paths, source: "dashboard" });
  void advanceBuild(b.id);
  return b;
}

export async function buildView(id: string) {
  const b = await getBuild(id);
  if (!b) throw new HttpError(404, "Build not found");
  const urls = await storage().signedUrls(buildPaths(b), 3600);
  return { build: b, urls };
}

export async function buildAction(input: unknown) {
  const d = z.object({ id: z.string(), action: z.enum(["confirm", "retry", "restart"]), note: z.string().max(300).nullish() }).parse(input);
  try {
    if (d.action === "restart") return await restartBuild(d.id);
    return await buyerAction(d.id, d.action, d.note);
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
  /** base64 (optionally a data: URL) JPEG or PNG; 1 or 2 photos */
  photos: z.array(z.string().min(100)).min(1).max(2),
  consent: z.literal(true),
});

export async function createOrder(input: unknown) {
  const d = OrderSchema.parse(input);
  const existing = await findBuildByOrder(d.order_ref);
  if (existing && existing.status !== "failed") throw new HttpError(409, `Order ${d.order_ref} already has a character (${existing.status}).`);
  const paths: string[] = [];
  for (let k = 0; k < d.photos.length; k++) {
    const bytes = new Uint8Array(Buffer.from(d.photos[k].replace(/^data:image\/\w+;base64,/, ""), "base64"));
    if (!isPng(bytes) && !isJpeg(bytes)) throw new HttpError(400, `Photo ${k + 1} is not a JPEG or PNG.`);
    const path = photoUploadPath(k + 1, isPng(bytes) ? "png" : "jpg");
    await storage().upload(path, bytes, isPng(bytes) ? "image/png" : "image/jpeg");
    await checkPhoto(path);
    paths.push(path);
  }
  const b = await createBuild({ name: d.child_name, kind: d.kind, photos: paths, source: "order", order_ref: d.order_ref });
  void advanceBuild(b.id);
  return orderStatus(b);
}

/** What the shop may show the buyer: status, a reason if the photo was rejected, and preview images. */
export async function orderStatus(b: Build) {
  const preview = [b.portrait, b.ref_full, ...b.probes.map((p) => p.path)].filter((x): x is string => !!x);
  const urls = preview.length ? await storage().signedUrls(preview, 3600) : {};
  return {
    order_ref: b.order_ref,
    status: b.status,
    step: b.step,
    needs_new_photo: b.status === "failed" && /^Photo not usable/.test(b.error ?? ""),
    message: b.status === "failed" ? b.error : null,
    can_retry: b.status === "awaiting_buyer",
    preview: preview.map((p) => urls[p]).filter(Boolean),
    run_id: b.run_id,
  };
}

export async function orderByRef(ref: string) {
  const b = await findBuildByOrder(ref);
  if (!b) throw new HttpError(404, "Order not found");
  return b;
}
