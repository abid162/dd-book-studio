import { z } from "zod";
import { DEFAULT_PRICES, MODELS } from "../lib/pricing";
import { env } from "./env";
import { storage } from "./storage";

const PriceSchema = z.object({ input: z.number().min(0), output: z.number().min(0), cache_read: z.number().min(0), cache_write: z.number().min(0) });

export const TEMPLATE_KINDS = ["boy", "girl", "girl_hijab"] as const;
export type TemplateKind = (typeof TEMPLATE_KINDS)[number];

export const BuildSettingsSchema = z.object({
  /** Character slugs of the three locked outfit templates. */
  templates: z.object({ boy: z.string(), girl: z.string(), girl_hijab: z.string() }),
  /** Image candidates per round (portrait and body). */
  candidates: z.number().int().min(1).max(4),
  /** Portrait rounds before taking the best result. */
  rounds: z.number().int().min(1).max(6),
  /** Each of likeness, style and quality must reach this (0-10). */
  min_score: z.number().min(0).max(10),
  /** Pages rendered (generate step only) to check that the likeness holds at other angles. */
  probe_pages: z.array(z.number().int()).max(4),
  /** Start the 16-page run automatically once the character is ready. */
  auto_start_run: z.boolean(),
  /** The studio approves each character before the run starts (the buyer has no say). Turn off once the flow is trusted. */
  studio_review: z.boolean(),
  /** "Try again" rounds the studio can ask for from the review step. */
  review_retries: z.number().int().min(0).max(5),
  /** Days after a build finishes before the uploaded photos are deleted. */
  photo_retention_days: z.number().int().min(1).max(365),
});
export type BuildSettings = z.infer<typeof BuildSettingsSchema>;
export const DEFAULT_BUILD: BuildSettings = {
  templates: { boy: "boy", girl: "zainab", girl_hijab: "zainab-hijab" },
  candidates: 2, rounds: 3, min_score: 7, probe_pages: [11, 18],
  auto_start_run: true, studio_review: true, review_retries: 3, photo_retention_days: 30,
};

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
  /** Character from a photo (e-orders). */
  build: BuildSettingsSchema.default(DEFAULT_BUILD),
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
    build: { ...DEFAULT_BUILD, templates: { ...DEFAULT_BUILD.templates } },
  };
}

let cache: { at: number; s: Settings } | null = null;

export async function getSettings(): Promise<Settings> {
  if (cache && Date.now() - cache.at < 10_000) return cache.s;
  let s = defaultSettings();
  try {
    if (await storage().exists(SETTINGS_PATH)) {
      const raw = JSON.parse(new TextDecoder().decode(await storage().download(SETTINGS_PATH)));
      s = SettingsSchema.parse({ ...s, ...raw, limits: { ...s.limits, ...(raw.limits ?? {}) }, prices: { ...s.prices, ...(raw.prices ?? {}) }, build: { ...s.build, ...(raw.build ?? {}), templates: { ...s.build.templates, ...(raw.build?.templates ?? {}) } } });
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
