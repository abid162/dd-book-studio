/**
 * Storage paths are always "<bucket>/<key>", e.g. "book-layers/book-one/page-04/02-child.png".
 * Real mode: Supabase Storage. MOCK_MODE: local folder mock-storage/ with the same layout.
 *
 * Safety: the app itself only ever WRITES under pipeline-runs/. New character folders in
 * pipeline-assets/characters/<slug>/ are created by the n8n dd-store job, never by the app.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { env } from "./env";
import { supabase } from "./db";

export const WRITABLE_PREFIX = "pipeline-runs/";

export function splitPath(path: string): { bucket: string; key: string } {
  const clean = path.replace(/^\/+/, "");
  const i = clean.indexOf("/");
  if (i <= 0) throw new Error(`Bad storage path: ${path}`);
  const key = clean.slice(i + 1);
  if (key.split("/").some((s) => s === ".." || s === "")) throw new Error(`Bad storage path: ${path}`);
  return { bucket: clean.slice(0, i), key };
}

export function assertWritable(path: string) {
  if (!path.startsWith(WRITABLE_PREFIX)) throw new Error(`Refusing to write outside ${WRITABLE_PREFIX}: ${path}`);
}

export interface SignedUpload { url: string; method: "PUT"; headers: Record<string, string>; path: string }

export interface Storage {
  download(path: string): Promise<Uint8Array>;
  upload(path: string, bytes: Uint8Array, contentType: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  signedUrl(path: string, seconds?: number): Promise<string>;
  signedUrls(paths: string[], seconds?: number): Promise<Record<string, string>>;
  signedUploadUrl(path: string): Promise<SignedUpload>;
  /** Delete files (only under pipeline-runs/). Missing files are ignored. */
  remove(paths: string[]): Promise<void>;
}

export function contentTypeFor(path: string) {
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
  if (path.endsWith(".pdf")) return "application/pdf";
  if (path.endsWith(".txt")) return "text/plain; charset=utf-8";
  if (path.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

// ---------------------------------------------------------------- mock (local folder)
export function mockRoot() { return join(env().MOCK_ROOT, "mock-storage"); }
export function mockFsPath(path: string) {
  const { bucket, key } = splitPath(path);
  const p = normalize(join(mockRoot(), bucket, key));
  if (!p.startsWith(mockRoot())) throw new Error("path escape");
  return p;
}
function mockSecret() { return env().SESSION_SECRET || "mock-secret"; }
export function mockSign(path: string, exp: number, op: "get" | "put") {
  return createHmac("sha256", mockSecret()).update(`${op}:${path}:${exp}`).digest("hex");
}
export function mockVerify(path: string, exp: number, op: "get" | "put", sig: string) {
  if (!sig || exp < Date.now() / 1000) return false;
  const a = Buffer.from(mockSign(path, exp, op));
  const b = Buffer.from(sig);
  return a.length === b.length && timingSafeEqual(a, b);
}
/** Low-level mock writer (also used by the n8n mock for read-only buckets, like n8n would). */
export function mockWrite(path: string, bytes: Uint8Array) {
  const p = mockFsPath(path);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, bytes);
}
export function mockCopy(from: string, to: string) {
  const p = mockFsPath(to);
  mkdirSync(dirname(p), { recursive: true });
  copyFileSync(mockFsPath(from), p);
}

class MockStorage implements Storage {
  async download(path: string) {
    const p = mockFsPath(path);
    if (!existsSync(p)) throw new Error(`Not found in mock storage: ${path}`);
    return new Uint8Array(readFileSync(p));
  }
  async upload(path: string, bytes: Uint8Array) { assertWritable(path); mockWrite(path, bytes); }
  async remove(paths: string[]) {
    for (const path of paths) {
      assertWritable(path);
      const p = mockFsPath(path);
      if (existsSync(p)) rmSync(p);
    }
  }
  async exists(path: string) { return existsSync(mockFsPath(path)); }
  async signedUrl(path: string, seconds = 3600) {
    const exp = Math.floor(Date.now() / 1000) + seconds;
    return `/.netlify/functions/mock-file?path=${encodeURIComponent(path)}&exp=${exp}&sig=${mockSign(path, exp, "get")}`;
  }
  async signedUrls(paths: string[], seconds = 3600) {
    const out: Record<string, string> = {};
    for (const p of paths) out[p] = await this.signedUrl(p, seconds);
    return out;
  }
  async signedUploadUrl(path: string) {
    assertWritable(path);
    const exp = Math.floor(Date.now() / 1000) + 900;
    return {
      url: `/.netlify/functions/mock-file?path=${encodeURIComponent(path)}&exp=${exp}&sig=${mockSign(path, exp, "put")}`,
      method: "PUT" as const, headers: {}, path,
    };
  }
}

// ---------------------------------------------------------------- Supabase
class SupabaseStorage implements Storage {
  async download(path: string) {
    const { bucket, key } = splitPath(path);
    const { data, error } = await supabase().storage.from(bucket).download(key);
    if (error || !data) throw new Error(`download ${path}: ${error?.message}`);
    return new Uint8Array(await data.arrayBuffer());
  }
  async upload(path: string, bytes: Uint8Array, contentType: string) {
    assertWritable(path);
    const { bucket, key } = splitPath(path);
    const { error } = await supabase().storage.from(bucket).upload(key, bytes, {
      contentType, upsert: true,
      // state files (settings, caches) are rewritten in place: never let Supabase's CDN serve an old copy
      cacheControl: contentType === "application/json" ? "0" : "3600",
    });
    if (error) throw new Error(`upload ${path}: ${error.message}`);
  }
  async remove(paths: string[]) {
    const byBucket = new Map<string, string[]>();
    for (const p of paths) {
      assertWritable(p);
      const { bucket, key } = splitPath(p);
      byBucket.set(bucket, [...(byBucket.get(bucket) ?? []), key]);
    }
    for (const [bucket, keys] of byBucket) {
      const { error } = await supabase().storage.from(bucket).remove(keys);
      if (error) throw new Error(`remove ${bucket}: ${error.message}`);
    }
  }
  async exists(path: string) {
    const { bucket, key } = splitPath(path);
    const dir = key.split("/").slice(0, -1).join("/");
    const name = key.split("/").pop()!;
    const { data } = await supabase().storage.from(bucket).list(dir, { search: name });
    return !!data?.some((f) => f.name === name);
  }
  async signedUrl(path: string, seconds = 3600) {
    const { bucket, key } = splitPath(path);
    const { data, error } = await supabase().storage.from(bucket).createSignedUrl(key, seconds);
    if (error || !data) throw new Error(`signedUrl ${path}: ${error?.message}`);
    return data.signedUrl;
  }
  async signedUrls(paths: string[], seconds = 3600) {
    const out: Record<string, string> = {};
    const byBucket = new Map<string, string[]>();
    for (const p of paths) {
      const { bucket, key } = splitPath(p);
      byBucket.set(bucket, [...(byBucket.get(bucket) ?? []), key]);
    }
    for (const [bucket, keys] of byBucket) {
      const { data, error } = await supabase().storage.from(bucket).createSignedUrls(keys, seconds);
      if (error) throw new Error(`signedUrls ${bucket}: ${error.message}`);
      for (const d of data ?? []) if (d.path && d.signedUrl) out[`${bucket}/${d.path}`] = d.signedUrl;
    }
    return out;
  }
  async signedUploadUrl(path: string) {
    assertWritable(path);
    const { bucket, key } = splitPath(path);
    const { data, error } = await supabase().storage.from(bucket).createSignedUploadUrl(key, { upsert: true });
    if (error || !data) throw new Error(`signedUploadUrl ${path}: ${error?.message}`);
    return { url: data.signedUrl, method: "PUT" as const, headers: { "x-upsert": "true" }, path };
  }
}

let inst: Storage | null = null;
export function storage(): Storage {
  inst ??= env().MOCK_MODE ? new MockStorage() : new SupabaseStorage();
  return inst;
}
