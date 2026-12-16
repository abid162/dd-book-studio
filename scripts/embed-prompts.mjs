// Embeds prompts/*.md into src/server/generated/prompts.ts so Netlify Functions
// never depend on runtime file paths. Run automatically by `npm run build` / `npm run dev`.
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(root, "prompts");
const out = {};
for (const f of readdirSync(dir).filter((f) => f.endsWith(".md"))) {
  out[f.replace(/\.md$/, "")] = readFileSync(join(dir, f), "utf8").replace(/\s+$/, "");
}
mkdirSync(join(root, "src/server/generated"), { recursive: true });
writeFileSync(
  join(root, "src/server/generated/prompts.ts"),
  "// AUTO-GENERATED from /prompts by scripts/embed-prompts.mjs. Do not edit.\nexport const PROMPTS = " +
    JSON.stringify(out, null, 2) +
    " as const;\n",
);
console.log("embedded prompts:", Object.keys(out).join(", "));
