// §13: no secret may appear in the browser bundle. Greps dist/ for the values (from .env and
// process.env) of every server-only variable.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
const SECRET_VARS = ["APP_PASSWORD", "SESSION_SECRET", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", "N8N_WEBHOOK_SECRET", "SUPABASE_SERVICE_KEY", "N8N_BASE_URL", "SUPABASE_URL"];
const values = new Map();
if (existsSync(".env")) for (const line of readFileSync(".env", "utf8").split("\n")) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*([^#\n]*)/.exec(line);
  if (m && SECRET_VARS.includes(m[1]) && m[2].trim()) values.set(m[1], m[2].trim());
}
for (const k of SECRET_VARS) if (process.env[k]) values.set(k, process.env[k]);
const files = [];
const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); statSync(p).isDirectory() ? walk(p) : files.push(p); } };
if (!existsSync("dist")) { console.error("dist/ missing: run npm run build first"); process.exit(2); }
walk("dist");
let bad = 0;
for (const f of files) {
  const txt = readFileSync(f, "utf8");
  for (const [k, v] of values) if (v.length >= 6 && txt.includes(v)) { console.error(`LEAK: value of ${k} found in ${f}`); bad++; }
  for (const k of ["SUPABASE_SERVICE_KEY", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", "N8N_WEBHOOK_SECRET", "SESSION_SECRET"]) if (txt.includes(k)) { console.error(`reference to ${k} in ${f}`); bad++; }
}
console.log(bad ? `${bad} problem(s)` : `OK: checked ${files.length} files against ${values.size} secret values`);
process.exit(bad ? 1 : 0);
