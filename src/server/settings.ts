import { z } from "zod";
import { DEFAULT_PRICES, MODELS } from "../lib/pricing";
import { env } from "./env";
import { storage } from "./storage";

const PriceSchema = z.object({ input: z.number().min(0), output: z.number().min(0), cache_read: z.number().min(0), cache_write: z.number().min(0) });

export const SettingsSchema = z.object({
  claude_model: z.string().min(1),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
  prices: z.record(z.string(), PriceSchema),
  max_parallel_jobs: z.number().int().min(1).max(20),
  job_spacing_seconds: z.number().min(0).max(600),
  limits: z.object({
    generate_tries: z.number().int().min(1).max(10),
    comp_fixes: z.number().int().min(0).max(10),
    final_reruns: z.number().int().min(0).max(10),
    fallbacks: z.number().int().min(0).max(10),
    /** Full restarts of a page (fresh generate prompt, carrying what failed before) before it settles for its best result. */
    page_cycles: z.number().int().min(1).max(10).default(3),
    /** Re-sends of a job that errored in n8n. */
    job_retries: z.number().int().min(0).max(10).default(3),
  }),
});
export type Settings = z.infer<typeof SettingsSchema>;

export const SETTINGS_PATH = "pipeline-runs/settings.json";

export function defaultSettings(): Settings {
  const e = env();
  return {
    claude_model: e.CLAUDE_MODEL,
    effort: "medium",
    prices: { ...DEFAULT_PRICES },
    max_parallel_jobs: e.MAX_PARALLEL_JOBS,
    job_spacing_seconds: e.JOB_SPACING_SECONDS,
    limits: { generate_tries: 3, comp_fixes: 3, final_reruns: 2, fallbacks: 2, page_cycles: 3, job_retries: 3 },
  };
}

let cache: { at: number; s: Settings } | null = null;

export async function getSettings(): Promise<Settings> {
  if (cache && Date.now() - cache.at < 10_000) return cache.s;
  let s = defaultSettings();
  try {
    if (await storage().exists(SETTINGS_PATH)) {
      const raw = JSON.parse(new TextDecoder().decode(await storage().download(SETTINGS_PATH)));
      s = SettingsSchema.parse({ ...s, ...raw, limits: { ...s.limits, ...(raw.limits ?? {}) }, prices: { ...s.prices, ...(raw.prices ?? {}) } });
    }
  } catch (err) {
    console.warn("settings: using defaults:", (err as Error).message);
  }
  cache = { at: Date.now(), s };
  return s;
}

export async function saveSettings(input: unknown): Promise<Settings> {
  const s = SettingsSchema.parse(input);
  await storage().upload(SETTINGS_PATH, new TextEncoder().encode(JSON.stringify(s, null, 2)), "application/json");
  cache = { at: Date.now(), s };
  return s;
}

export { MODELS };
