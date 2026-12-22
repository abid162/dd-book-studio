import raw from "../../config/pages.json";
import { env } from "./env";
import { BookConfigSchema, CHILD_PAGES, type BookConfig, type PageConfig } from "./types";

let cached: BookConfig | null = null;

const pad = (n: number) => String(n).padStart(2, "0");

/** Placeholder config for a child page that is not in config/pages.json (MOCK_MODE only). */
export function mockPageConfig(page: number): PageConfig {
  const p = `book-layers/book-one/page-${pad(page)}`;
  const notes: Record<number, PageConfig["front_note"]> = { 8: "hole_walls_front", 11: "body_off_bottom", 16: "body_off_bottom", 17: "keep_water", 19: "keep_water", 18: "sapling_front" };
  return {
    page,
    original: `${p}/original.jpg`,
    plate: `${p}/01-clean-plate.png`,
    child: `${p}/02-child.png`,
    gen_input: `${p}/gen_input.png`,
    map: { size: "1536x1024", x0: 400, y0: 120, w: 500, h: 560, s: 1.6, ox: 368, oy: 64, page_w: 1452, page_h: 728 },
    group: false,
    pose: `MOCK pose for page ${page}: standing, facing right, looking at the bear`,
    scene: `MOCK scene for page ${page}: the child stands with the bear and Moo in the village.`,
    orig_desc: `MOCK: the boy stands in the middle of page ${page}.`,
    front_note: notes[page] ?? "default",
    cut_off_bottom: page === 11 || page === 16,
    layers: "canva",
  };
}

export function bookConfig(): BookConfig {
  if (cached) return cached;
  const cfg = BookConfigSchema.parse(raw);
  if (env().MOCK_MODE) {
    const have = new Set(cfg.pages.map((p) => p.page));
    for (const n of CHILD_PAGES) if (!have.has(n)) cfg.pages.push(mockPageConfig(n));
    cfg.pages.sort((a, b) => a.page - b.page);
  }
  cached = cfg;
  return cfg;
}

export function pageConfig(page: number): PageConfig {
  const pc = bookConfig().pages.find((p) => p.page === page);
  if (!pc) throw new Error(`Page ${page} is not in config/pages.json`);
  return pc.layers === "open" ? { ...pc, ...openLayerPaths(page) } : pc;
}

/** Storage paths of a page's layers made by the layer-split worker (layers: "open"). */
export function openLayerPaths(page: number) {
  const dir = `pipeline-runs/layers/${bookConfig().book}/page-${pad(page)}`;
  return { plate: `${dir}/plate.png`, child: `${dir}/characters.png`, gen_input: `${dir}/gen_input.png`, meta: `${dir}/split.json`, dir };
}

/** Pages whose layers come from the layer-split worker. */
export function openLayerPages(): number[] {
  return bookConfig().pages.filter((p) => p.layers === "open").map((p) => p.page);
}

export { pad };
