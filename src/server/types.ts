import { z } from "zod";

export const PAGE_STEPS = [
  "pending", "generate", "review_gen", "composite", "review_comp", "qc",
  "final", "review_final", "fallback", "done", "needs_human",
] as const;
export type PageStep = (typeof PAGE_STEPS)[number];

export const RUN_STATUSES = ["draft", "running", "paused", "done", "failed"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const JOB_KINDS = ["generate", "code", "qc", "store"] as const;
export type JobKind = (typeof JOB_KINDS)[number];
export const JOB_STATUSES = ["queued", "sent", "running", "done", "error"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export interface Character {
  id: string;
  slug: string;
  display_name: string;
  pronoun: "she" | "he";
  description: string;
  ref_full_path: string;
  ref_outfit_path: string;
  created_at: string;
}

export interface Run {
  id: string;
  name: string;
  book: string;
  character_id: string | null;
  status: RunStatus;
  claude_model: string;
  pages: number[];
  cost_usd: number;
  created_at: string;
}

export interface PageRun {
  id: string;
  run_id: string;
  page: number;
  step: PageStep;
  attempt: number;
  current_gen_path: string | null;
  current_comp_path: string | null;
  current_qc_path: string | null;
  current_final_path: string | null;
  final_approved: boolean;
  notes: string | null;
  updated_at: string;
}

export const JobResultSchema = z.object({
  outputs: z.array(z.object({ path: z.string(), kind: z.string().optional() })).default([]),
  text: z.string().optional(),
  error: z.string().optional(),
});
export type JobResult = z.infer<typeof JobResultSchema>;

export interface Job {
  id: string;
  run_id: string | null;
  page: number | null;
  kind: JobKind;
  job_name: string;
  payload: Record<string, unknown>;
  status: JobStatus;
  result: JobResult | null;
  sent_at: string | null;
  finished_at: string | null;
  created_at: string;
}

export interface AgentLog {
  id: number;
  run_id: string | null;
  page: number | null;
  role: "claude" | "system" | "human";
  message: string;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cost_usd: number | null;
  created_at: string;
}

// ---------- page config (config/pages.json) ----------
export const FRONT_NOTES = ["default", "hole_walls_front", "body_off_bottom", "keep_water", "sapling_front"] as const;
export const IMAGE_SIZES = ["1024x1024", "1024x1536", "1536x1024", "2048x1024"] as const;
export type ImageSize = (typeof IMAGE_SIZES)[number];

export const PageMapSchema = z.object({
  size: z.enum(IMAGE_SIZES),
  x0: z.number(), y0: z.number(), w: z.number(), h: z.number(),
  s: z.number(), ox: z.number(), oy: z.number(),
  page_w: z.number().int().positive(), page_h: z.number().int().positive(),
});

export const PageConfigSchema = z.object({
  page: z.number().int().min(1).max(20),
  original: z.string(),
  plate: z.string(),
  child: z.string(),
  gen_input: z.string(),
  map: PageMapSchema,
  group: z.boolean().default(false),
  pose: z.string(),
  scene: z.string(),
  orig_desc: z.string(),
  front_note: z.enum(FRONT_NOTES).default("default"),
  cut_off_bottom: z.boolean().default(false),
  /**
   * Where the page's working layers come from. "canva": the files above (made once in Canva).
   * "open": made by the layer-split worker from the original (BiRefNet cut-out, LaMa background);
   * plate, child and gen_input then point to pipeline-runs/layers/..., and the finished page's
   * front copy in the PDF gets a fresh BiRefNet cut-out of the characters.
   */
  layers: z.enum(["canva", "open"]).default("canva"),
});
export type PageConfig = z.infer<typeof PageConfigSchema>;

export const BookConfigSchema = z.object({
  book: z.string(),
  source_pdf: z.string(),
  brand_refs: z.array(z.string()).length(6),
  unchanged_pages: z.array(z.number().int()),
  pages: z.array(PageConfigSchema),
  cover: z.object({ page: z.number().int(), image: z.string(), pose: z.string() }),
});
export type BookConfig = z.infer<typeof BookConfigSchema>;

/** Pages that show the child (cover excluded). */
export const CHILD_PAGES = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 16, 17, 18, 19];
export const COVER_PAGE = 1;
export const DEFAULT_RUN_PAGES = [COVER_PAGE, ...CHILD_PAGES];
export const TOTAL_PAGES = 20;
