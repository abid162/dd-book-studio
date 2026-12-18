/** HTTP-facing operations for characters built from a photo (dashboard and shop orders). */
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { env } from "./env";
import { storage } from "./storage";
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
async function intakePhotos(photos: string[]): Promise<string[]> {
  const paths: string[] = [];
  for (let k = 0; k < photos.length; k++) {
    const bytes = new Uint8Array(Buffer.from(photos[k].replace(/^data:[^,]*;base64,/, ""), "base64"));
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
  const photos = await intakePhotos(d.photos);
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
  /** base64 (optionally a data: URL): JPEG, PNG, HEIC/HEIF, WebP or AVIF; 1 or 2 photos */
  photos: z.array(Photo).min(1).max(2),
  consent: z.literal(true),
});

export async function createOrder(input: unknown) {
  const d = OrderSchema.parse(input);
  const existing = await findBuildByOrder(d.order_ref);
  if (existing && existing.status !== "failed") throw new HttpError(409, `Order ${d.order_ref} already has a character (${existing.status}).`);
  const paths = await intakePhotos(d.photos);
  const b = await createBuild({ name: d.child_name, kind: d.kind, photos: paths, source: "order", order_ref: d.order_ref });
  void advanceBuild(b.id);
  return orderStatus(b);
}

/** What the shop may show: status and a reason if the photo was rejected (then the buyer sends a new photo). */
export async function orderStatus(b: Build) {
  return {
    order_ref: b.order_ref,
    // the studio's review is internal: the shop only sees "in progress"
    status: b.status === "awaiting_review" ? "running" : b.status,
    step: b.step,
    needs_new_photo: b.status === "failed" && /^Photo not usable/.test(b.error ?? ""),
    message: b.status === "failed" ? b.error : null,
    run_id: b.run_id,
  };
}

export async function orderByRef(ref: string) {
  const b = await findBuildByOrder(ref);
  if (!b) throw new HttpError(404, "Order not found");
  return b;
}
