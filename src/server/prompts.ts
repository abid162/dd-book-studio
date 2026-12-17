/**
 * Fills the templates in /prompts (embedded at build time). Template wording is kept exactly;
 * code only substitutes {{placeholders}}.
 */
import { PROMPTS } from "./generated/prompts";
import type { Character, PageConfig } from "./types";

export const SYSTEM_PROMPT = PROMPTS.system;

export function fill(template: string, vars: Record<string, string | number>): string {
  const out = template.replace(/\{\{(\w+)\}\}/g, (m, k: string) => {
    if (!(k in vars)) throw new Error(`Template variable missing: ${k}`);
    return String(vars[k]);
  });
  return out;
}

const basename = (p: string) => p.split("/").pop()!;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function charWords(c: Pick<Character, "pronoun">) {
  const she = c.pronoun === "she";
  return {
    char_noun: she ? "girl" : "boy",
    pronoun: she ? "she" : "he",
    Pronoun: she ? "She" : "He",
    possessive: she ? "her" : "his",
    pronoun_obj: she ? "her" : "him",
  };
}

export const CROP_RULE = "The whole body fits inside the area the boy occupies.";
export const CROP_RULE_CUT = "The body is cut off at the bottom edge in the same place.";
export const GROUP_SENTENCE = "Image 1 shows a group (the boy with Moo/the riders). Replace only the boy; keep every other character pixel-identical.";

export const FRONT_NOTE_SENTENCES: Record<PageConfig["front_note"], string> = {
  default: "If anything in the original sits in front of the boy inside the old alpha area (pixels where the original equals the clean plate), keep it in front of the {{char_noun}}.",
  hole_walls_front: "The dirt hole walls are in front of the character: re-apply them on top after placing the cut-out.",
  body_off_bottom: "The body must continue off the bottom edge of the page exactly like the boy's.",
  keep_water: "Keep all water spray and splashes from the original that are outside the old alpha area.",
  sapling_front: "The sapling, soil mound and water stream stay in front of the character.",
};

/** n8n's dd-code request (OpenAI) answers a generic 400 on non-ASCII text, so code instructions go out as plain ASCII. */
const ASCII_MAP: Record<string, string> = {
  "\u2013": "-", "\u2014": "-", "\u2012": "-", "\u2212": "-", "\u2010": "-", "\u2011": "-",
  "\u2018": "'", "\u2019": "'", "\u201A": "'", "\u201C": '"', "\u201D": '"', "\u201E": '"',
  "\u2026": "...", "\u00B0": " deg", "\u00D7": "x", "\u2192": "->", "\u2190": "<-", "\u2022": "-",
  "\u00A0": " ", "\u2009": " ", "\u200B": "", "\u2248": "~", "\u00B1": "+/-", "\u2264": "<=", "\u2265": ">=",
};
export function toAscii(text: string) {
  return text
    .replace(/[^\x00-\x7F]/g, (ch) => ASCII_MAP[ch] ?? ch)
    .normalize("NFKD")
    .replace(/[^\x00-\x7F]/g, "");
}

export function withNotes(text: string, notes?: string | null) {
  const n = notes?.trim();
  return n ? `${text} Also: ${n}` : text;
}

export function generatePrompt(pc: PageConfig, c: Character, poseDetail: string, notes?: string | null) {
  const w = charWords(c);
  let p = fill(PROMPTS.generate, {
    orig_child: "boy",
    char_noun: w.char_noun,
    pose_detail: poseDetail.trim().replace(/\.$/, ""),
    Pronoun: w.Pronoun,
    description: c.description.trim(),
    crop_rule: pc.cut_off_bottom ? CROP_RULE_CUT : CROP_RULE,
  });
  if (pc.group) p = `${p} ${GROUP_SENTENCE}`;
  return withNotes(p, notes);
}

export interface CompositeFiles { original: string; plate: string; child: string; gen_input: string; gen: string }

export function compositeInstructions(
  pc: PageConfig, c: Character, files: CompositeFiles, extraNotes: string, opts: { short?: boolean } = {},
) {
  const w = charWords(c);
  const NN = String(pc.page).padStart(2, "0");
  let t = fill(PROMPTS.composite, {
    original_name: basename(files.original),
    plate_name: basename(files.plate),
    child_name: basename(files.child),
    gen_input_name: basename(files.gen_input),
    gen_name: basename(files.gen),
    W: pc.map.page_w,
    H: pc.map.page_h,
    orig_desc: pc.orig_desc,
    size: pc.map.size,
    x0: pc.map.x0, y0: pc.map.y0, w: pc.map.w, h: pc.map.h, s: pc.map.s, ox: pc.map.ox, oy: pc.map.oy,
    char_noun: w.char_noun,
    pronoun: w.pronoun,
    front_note_sentence: fill(FRONT_NOTE_SENTENCES[pc.front_note], { char_noun: w.char_noun }),
    extra_notes: extraNotes.trim() ? extraNotes.trim() : "",
    NN,
  });
  // keep layout tidy when there are no extra notes
  t = t.replace(/\n\n(Save \/mnt\/data)/, "\n$1").replace(/seams\.\n\nSave/, "seams.\nSave");
  if (opts.short) t = shortenForRetry(t);
  return t;
}

/**
 * OpenAI's coder rejects some compositing notes with a bare 400 ("There was an issue with your request")
 * when they describe the child's body or clothing in detail. Claude's notes must stay in image-editing terms.
 */
export const NEUTRAL_NOTES_RULE =
  "Write in neutral image-editing terms: say 'the character' or 'the new layer' (never girl, boy, child or kid), and give regions as pixel coordinates, layer order and outlines. " +
  "You may name the head, hair, face, hands, arms and shoes when placement needs it. Never mention the torso, chest, hips, thighs, legs, knees, skirt, leggings, trousers, underwear, skin or anything wet on the character; call those areas 'the lower body region' or give coordinates. Plain ASCII only.";

/** OpenAI's generic 400 for a request it refuses (seen when the notes trip its safety filter). */
export function isRequestRefused(err: string) {
  return /There was an issue with your request/i.test(err);
}

/** dd-code retry: drop the "check your own result" part. */
export function shortenForRetry(instructions: string) {
  return instructions.replace(
    " Do all the work in code and check your own result by looking at zoomed crops before you finish.",
    " Do all the work in code.",
  );
}

export function fixInstructions(pc: PageConfig, c: Character, files: CompositeFiles & { composite: string }, fix: string) {
  const NN = String(pc.page).padStart(2, "0");
  const w = charWords(c);
  return [
    "You are the compositing engineer on a premium children's picture book. Use the Python tool. Do all the work in code and check your own result by looking at zoomed crops before you finish.",
    "",
    "Files in /mnt/data (find them by name):",
    `1. ${basename(files.original)} - the ORIGINAL page, ${pc.map.page_w}x${pc.map.page_h}.`,
    `2. ${basename(files.plate)} - the clean plate (child's layer removed).`,
    `3. ${basename(files.child)} - the old child layer; its alpha is the area that was replaced.`,
    `4. ${basename(files.gen)} - the AI-generated ${w.char_noun} on white.`,
    `5. ${basename(files.composite)} - the CURRENT composite that needs fixing.`,
    "",
    `Fix the current composite (file 5). Change only what is needed: ${fix.trim()}`,
    "Keep everything else identical. No leftovers of the boy anywhere (curly brown hair, denim jacket, cargo trousers, blue shoes).",
    `Save /mnt/data/out_p${NN}_composite.png at exactly ${pc.map.page_w}x${pc.map.page_h} and /mnt/data/out_p${NN}_check.png (2x crop of the head). In your final message list what you did and any issues.`,
  ].join("\n");
}

export function finalPrompt(pc: PageConfig, c: Character, fixes: string[], notes?: string | null) {
  const w = charWords(c);
  const clean = fixes.map((f) => f.trim().replace(/[.;]+$/, "")).filter(Boolean);
  const fixes_clause = clean.length ? ` Also fix these QC findings: ${clean.join("; ")}.` : "";
  return withNotes(
    fill(PROMPTS.final, { char_noun: w.char_noun, description: c.description.trim(), possessive: w.possessive, scene: pc.scene, fixes_clause }),
    notes,
  );
}

export function fallbackPrompt(c: Character, readsTooSmall: boolean, notes?: string | null) {
  const w = charWords(c);
  const size_clause = readsTooSmall
    ? fill(" Make {{pronoun_obj}} about 10% larger, keeping the feet on the same ground line.", { pronoun_obj: w.pronoun_obj })
    : "";
  return withNotes(fill(PROMPTS.fallback, { char_noun: w.char_noun, size_clause }), notes);
}

export function coverPrompt(c: Character, coverPose: string, notes?: string | null) {
  const w = charWords(c);
  const NAME = c.display_name.trim().toUpperCase();
  return withNotes(
    fill(PROMPTS.cover, {
      char_noun: w.char_noun, cover_pose: coverPose, description: c.description.trim(),
      NAME, SPELLED: NAME.split("").filter((ch) => ch !== " ").join("-"),
    }),
    notes,
  );
}
