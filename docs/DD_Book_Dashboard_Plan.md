# DD Book Studio: build plan for a Netlify dashboard

**Purpose:** a temporary web dashboard on Netlify that does what "Claude as head agent" did in chat for the Donate Directly picture book "The Well ___ Built" (Book One): replace the boy with a new child character on every page, check each result, retry, and assemble the finished PDF.

**Who builds what**
- **You (the coding Claude):** build the whole app from scratch from this plan: frontend, Netlify Functions, Claude agent logic, job queue, PDF assembly, and a full **mock mode** so everything can be run and tested without company systems.
- **Company side (done separately, not by you):** n8n webhook changes, Supabase tables and buckets, real environment values, and the page config data (`config/pages.json`). You have **no access** to Cleartwo's Supabase, Google Drive, Canva or n8n. Code strictly against the contracts in this file and the mocks.

Do not invent extra integrations (no Google Drive API, no Canva API). The app talks to exactly three outside services: **Anthropic API**, **n8n webhooks**, **Supabase**.

---

## 1. How the pipeline works (what the app automates)

For each page that shows the child (pages 2–12, 14, 16–19, plus cover page 1):

1. **Generate**: an OpenAI image edit (run by n8n) redraws the child's layer with the new character in the exact same pose, on white. Inputs: the page's `gen_input.png` + 2 character reference images. Claude writes the prompt.
2. **Claude review**: Claude looks at the generated image. Wrong pose, crop or outfit → regenerate with a corrected prompt (max 3 tries).
3. **Composite**: an OpenAI Code Interpreter task (run by n8n) cuts the character out and places it on the page using the clean plate. Claude writes the coding instructions from a template + the page's map numbers.
4. **Claude review**: Claude checks the composite (alignment, white fringe, boy leftovers, scale). If bad → a fix Code task with precise instructions (max 2).
5. **QC**: n8n runs a fixed QC prompt (GPT) on the composite and returns a text report.
6. **Final**: an OpenAI image edit at 2048x1024 re-renders the composite for print, using the composite + 2 character refs + 6 brand refs (Moo/Baa medals, bear logos). Claude turns every QC finding into one plain fix sentence and appends it.
7. **Claude review of the final**: outfit correct, "Moo"/"Baa" spelled right, bear logos present, nothing moved, the character doesn't look pasted on. If it looks pasted on → **fallback pass** (template in §8). Max 2 fallbacks, then mark "needs human".
8. **Cover**: one generate call that also changes the title word to the character's name.
9. **Assemble**: replace the page images inside the original PDF (keep its text layer) → downloadable PDF.

Pages 13, 15 and 20 stay unchanged.

---

## 2. Tech stack (use exactly this)

- **Frontend:** Vite + React + TypeScript + Tailwind CSS. React Router. TanStack Query for polling.
- **Backend:** Netlify Functions (TypeScript). Use **Netlify Background Functions** (`-background` suffix, up to 15 min) for agent steps. Use a **Netlify Scheduled Function** (every 1 minute) as the queue dispatcher.
- **Libraries:** `@anthropic-ai/sdk`, `@supabase/supabase-js`, `pdf-lib`, `zod` (validate all inputs/outputs), `jose` (session cookie).
- **Hosting:** Netlify. `netlify.toml` included. Node 20.
- **No secrets in the browser.** The browser only talks to `/.netlify/functions/*`. The service key, Anthropic key and n8n secret live only in function env vars.

---

## 3. Environment variables (`.env.example`)

```
APP_PASSWORD=            # single shared login password
SESSION_SECRET=          # random 32+ chars, signs the session cookie
ANTHROPIC_API_KEY=
CLAUDE_MODEL=claude-opus-5-5          # switchable to claude-sonnet-5-5 in Settings
N8N_BASE_URL=            # e.g. https://cleartwo.app.n8n.cloud/webhook
N8N_WEBHOOK_SECRET=      # sent as header X-DD-Secret on every n8n call
SUPABASE_URL=
SUPABASE_SERVICE_KEY=    # server only
MOCK_MODE=true           # true = no n8n/Supabase calls, use local mocks (see §11)
MAX_PARALLEL_JOBS=3
JOB_SPACING_SECONDS=20
```

---

## 4. Supabase: what exists and what you code against

**Do not write migrations that run automatically.** Put the SQL below in `supabase/schema.sql`. The company side will apply it. In mock mode, emulate these tables in memory or in a local JSON file.

### 4.1 Storage buckets (already exist or will be created; never delete or overwrite)
- `book-layers` (read only): `book-one/page-NN/01-clean-plate.png`, `02-child.png`, `original.jpg`, `gen_input.png`.
- `pipeline-assets` (read only, except new character folders):
  - `brand/` holds the 6 brand reference PNGs.
  - `characters/<slug>/ref_full.png` and `ref_outfit.png` hold each character's references.
  - **Never** touch `brand/`, `girl/` or any existing character folder. Only create new `characters/<new-slug>/`.
- `pipeline-runs` (new, read/write): `runs/<run_id>/page-NN/<step>_<attempt>.png|txt`, `runs/<run_id>/book.pdf`.
- `books` (read only): `book-one/source.pdf` is the original boy PDF.

Images in the UI: create **signed URLs** server side (1 hour) and return them to the browser.

### 4.2 Tables (`supabase/schema.sql`)

```sql
create table characters (
  id uuid primary key default gen_random_uuid(),
  slug text unique not null,            -- e.g. zainab-a-hijab
  display_name text not null,           -- as printed on cover, e.g. ZAINAB
  pronoun text not null default 'she',  -- she / he
  description text not null,            -- confirmed look, repeated in every prompt
  ref_full_path text not null,          -- pipeline-assets/characters/<slug>/ref_full.png
  ref_outfit_path text not null,
  created_at timestamptz default now()
);

create table runs (
  id uuid primary key default gen_random_uuid(),
  name text not null,                   -- e.g. "Zainab - hijab edition"
  book text not null default 'book-one',
  character_id uuid references characters(id),
  status text not null default 'draft', -- draft | running | paused | done | failed
  claude_model text not null,
  pages int[] not null,                 -- which pages to process
  cost_usd numeric default 0,
  created_at timestamptz default now()
);

create table page_runs (
  id uuid primary key default gen_random_uuid(),
  run_id uuid references runs(id) on delete cascade,
  page int not null,
  step text not null default 'pending', -- pending | generate | review_gen | composite | review_comp | qc | final | review_final | fallback | done | needs_human
  attempt int not null default 0,
  current_gen_path text, current_comp_path text, current_qc_path text, current_final_path text,
  final_approved boolean default false,
  notes text,                           -- human notes injected into next prompt
  updated_at timestamptz default now(),
  unique (run_id, page)
);

create table jobs (
  id uuid primary key default gen_random_uuid(),
  run_id uuid references runs(id) on delete cascade,
  page int,
  kind text not null,                   -- generate | code | qc | store
  job_name text not null unique,
  payload jsonb not null,
  status text not null default 'queued',-- queued | sent | running | done | error
  result jsonb,                         -- filled by n8n callback: { outputs: [{path, kind}], text?, error? }
  sent_at timestamptz, finished_at timestamptz,
  created_at timestamptz default now()
);

create table agent_log (
  id bigserial primary key,
  run_id uuid references runs(id) on delete cascade,
  page int,
  role text not null,                   -- claude | system | human
  message text not null,
  input_tokens int, output_tokens int, cache_read_tokens int, cost_usd numeric,
  created_at timestamptz default now()
);
```

---

## 5. n8n contract (company side implements; you only call it)

All calls are `POST {N8N_BASE_URL}/<path>` with header `X-DD-Secret: {N8N_WEBHOOK_SECRET}` and a JSON body. **Every call returns immediately** with `{ "accepted": true, "job_name": "..." }`. The work runs async in n8n. When finished, n8n **updates the `jobs` row** (matched by `job_name`) to `status='done'|'error'` and fills `result`. Your app never waits on an HTTP request for a job.

All file inputs and outputs are **Supabase storage paths** like `"book-layers/book-one/page-04/02-child.png"` (bucket name first).

| path | body | n8n does | `result` written to `jobs` |
|---|---|---|---|
| `dd-generate` | `{ job_name, run_id, page, size: "1024x1024"\|"1024x1536"\|"1536x1024"\|"2048x1024", input_paths: [..up to 9], prompt, output_prefix }` | OpenAI `/v1/images/edits` with the images in order | `{ outputs: [{ path: "<output_prefix>.png", kind: "image" }] }` |
| `dd-code` | `{ job_name, run_id, page, input_paths: [5 paths], instructions, model: "gpt-6.2-astra", effort: "high", output_prefix }` | OpenAI Code Interpreter task. Files are uploaded under their original file names. | `{ outputs: [{path: "...composite.png"}, {path: "...check.png"}, {path: "...log.txt"}], text: "<model's final message>" }` |
| `dd-qc` | `{ job_name, run_id, page, input_paths: [composite], output_prefix }` | Hardcoded QC prompt (GPT-6.2 Astra, high effort) | `{ outputs: [{ path: "...qc.txt" }], text: "<full QC report>" }` |
| `dd-store` | `{ job_name, files: [{ from_path, to_path }] }` | Copies files inside Supabase storage (used for character refs) | `{ outputs: [...] }` |

Your code must:
- Build `job_name` as `<runShort>_p<NN>_<step>_v<attempt>` (runShort = first 6 chars of run id).
- Treat `status='error'` as a failed attempt. Retry once with a new job name (`_v<attempt+1>`). For `dd-code`, shorten the instructions on retry (drop the "check your own result" paragraph).
- Mark a job as `error` itself if it stays `sent` longer than 15 min (`dd-code`) or 5 min (others).

### 5.1 Queue dispatcher (scheduled function, every minute)
- Count jobs with `status in ('sent','running')`. While that count < `MAX_PARALLEL_JOBS`, take the oldest `queued` job, POST it to n8n, set `status='sent', sent_at=now()`.
- Wait `JOB_SPACING_SECONDS` between sends (the Drive/OpenAI side rate-limits). Within one invocation send at most 3.
- After dispatching, call `advance()` (§6) for every page whose newest job just changed to `done`/`error`.

---

## 6. The agent: state machine + Claude at decision points

Do **not** build one long free-running chat. That re-sends a huge context every turn and costs 3–5× more. Build a **deterministic state machine per page**. It calls Claude only at the decision points below, each as a **short, independent Messages API call** with:
- a cached system prompt (`cache_control: {type: "ephemeral"}` on the system block and the character/brand reference images), and
- only the images and text that step needs.

`advance(run_id, page)` runs in a background function. It reads `page_runs.step` and does one transition:

| step | action | next step |
|---|---|---|
| `pending` | Claude **writes the generate prompt** (tool `write_generate_prompt`) → enqueue `dd-generate` | `generate` |
| `generate` (job done) | Claude **reviews** the generated image vs the gen_input + refs (tool `review_image`) | accept → `composite`; reject (attempt < 3) → re-enqueue with revised prompt; else `needs_human` |
| `composite` | build code instructions from the template (§8.2) + map json; Claude may add page-specific notes (tool `write_code_notes`) → enqueue `dd-code` | `review_comp` on done |
| `review_comp` | Claude reviews the composite + the original page (tool `review_image`) | accept → enqueue `dd-qc` → `qc`; reject → enqueue fix `dd-code` with Claude's fix instructions (max 2); else `needs_human` |
| `qc` (done) | Claude **converts the QC report into fix sentences** (tool `qc_to_fixes`). It ignores pure resolution/print-size notes and rewrites "curls" etc. to match the character. → build final prompt (§8.3) → enqueue `dd-generate` size 2048x1024 | `final` |
| `final` (done) | Claude **reviews the final** (tool `review_final`): outfit, medals spelled "Moo"/"Baa", bear logos, nothing moved, pasted-on look | accept → `done` (`final_approved=true`); `pasted_on` → `fallback`; other defect → re-run final with one extra fix sentence (max 2) |
| `fallback` | enqueue fallback generate (§8.4) on the current final | back to `final` review (max 2 fallbacks, then `needs_human`) |

Claude tools are defined with JSON schemas and **forced tool use** (`tool_choice: {type:"tool", name: ...}`) so outputs are always structured:
- `write_generate_prompt` → `{ prompt: string }`
- `review_image` → `{ verdict: "accept"|"reject", problems: string[], revised_prompt_or_fix?: string }`
- `write_code_notes` → `{ extra_notes: string }`
- `qc_to_fixes` → `{ fixes: string[] }`
- `review_final` → `{ verdict: "accept"|"pasted_on"|"defect", fix_sentence?: string, reason: string }`

Images go to Claude as base64 `image` blocks. Downscale to max 1568 px on the long edge before sending, to save tokens. Log every call to `agent_log` with token usage and computed cost. Keep the prices in `src/lib/pricing.ts`, editable in Settings.

**Human override on every page:** buttons for Approve, Retry step with my notes, Run fallback, Mark done, Reset page. Human notes go into the next prompt as "Also: <notes>".

### 6.1 Claude system prompt (store in `prompts/system.md`)
```
You are the art director and head agent for a premium 3D-animated children's picture book
("The Well ___ Built", Donate Directly). You write prompts for an image model, coding
instructions for a compositing engineer, and you judge every image strictly.
Quality bar: print-ready, the new child must look like they were in the original render:
same pose, gaze, size, scene light, rim light, contact shadows, soft edges, no white fringe,
no leftovers of the original boy (curly brown hair, denim jacket, cargo trousers, blue shoes).
Brand rules: Moo the bull wears a round yellow-orange medal reading "Moo"; Baa the sheep a
round yellow medal reading "Baa"; the bear's yellow hat and vest carry the blue Donate
Directly "D" arrow logo. Only characters present on the page get their medal/logo.
Avoid overcorrection words ("much larger"); use "about 10%", "slightly".
Always state gaze direction and pose explicitly. Never send original book images as
character references. Answer only through the provided tool.
```

---

## 7. Page config (`config/pages.json`)

Create the schema and a **sample with 2 pages** of placeholder values. The company side will provide the full real file.

```json
{
  "book": "book-one",
  "source_pdf": "books/book-one/source.pdf",
  "brand_refs": ["pipeline-assets/brand/moo_1.png","pipeline-assets/brand/moo_2.png","pipeline-assets/brand/baa_1.png","pipeline-assets/brand/baa_2.png","pipeline-assets/brand/bear_hat.png","pipeline-assets/brand/bear_vest.png"],
  "unchanged_pages": [13, 15, 20],
  "pages": [
    {
      "page": 4,
      "original": "book-layers/book-one/page-04/original.jpg",
      "plate": "book-layers/book-one/page-04/01-clean-plate.png",
      "child": "book-layers/book-one/page-04/02-child.png",
      "gen_input": "book-layers/book-one/page-04/gen_input.png",
      "map": { "size": "1536x1024", "x0": 0, "y0": 0, "w": 0, "h": 0, "s": 1.0, "ox": 0, "oy": 0, "page_w": 1452, "page_h": 728 },
      "group": false,
      "pose": "sitting on the bench, chin resting in both hands, looking worried to the left",
      "scene": "The bear sits on a wooden bench reading a letter sadly, the child sits next to him with chin in hands looking worried, and Moo leans over them from behind.",
      "orig_desc": "The boy sits on the bench next to the bear with his chin in his hands.",
      "front_note": "default",
      "cut_off_bottom": false
    }
  ],
  "cover": { "page": 1, "image": "pipeline-assets/covers/book-one-boy.png", "pose": "digging with a shovel" }
}
```

`front_note` values: `default`, `hole_walls_front` (p8), `body_off_bottom` (p11, p16), `keep_water` (p17, p19), `sapling_front` (p18). Map them to the sentences in §8.2.

---

## 8. Prompt templates (`prompts/*.md`, `{{mustache}}` placeholders, keep the wording exactly)

### 8.1 Generate (Claude fills `{{pose_detail}}`; the rest is filled by code)
```
Image 1 shows a {{orig_child}} from a 3D-animated children's picture book on a plain white background. Replace the {{orig_child}} with the {{char_noun}} from images 2 and 3, keeping exactly the same pose, position, size, crop, camera angle and lighting as in image 1: {{pose_detail}}. {{Pronoun}} must match images 2 and 3 exactly: {{description}}. Keep the same 3D animated render style as image 1. Pure plain white background, no ground shadow, no other objects, no text. {{crop_rule}}
```
- `crop_rule` is "The whole body fits inside the area the boy occupies." or, if `cut_off_bottom`, "The body is cut off at the bottom edge in the same place."
- For `group` pages: "Image 1 shows a group (the boy with Moo/the riders). Replace only the boy; keep every other character pixel-identical."

### 8.2 Composite (Code task instructions)
```
You are the compositing engineer on a premium children's picture book. Use the Python tool. Do all the work in code and check your own result by looking at zoomed crops before you finish.

Files in /mnt/data (find them by name):
1. {{original_name}} - the ORIGINAL page, {{W}}x{{H}}. {{orig_desc}}
2. {{plate_name}} - the same page rebuilt by Canva with the child's layer removed. {{W}}x{{H}}.
3. {{child_name}} - transparent PNG, {{W}}x{{H}}: only the layer that contains the boy, in its exact position. Its alpha is the area to replace.
4. {{gen_input_name}} - {{size}} white canvas made from file 3: the layer's alpha bounding box (x0={{x0}}, y0={{y0}}, w={{w}}, h={{h}} on the page) was scaled by s={{s}} and pasted at offset ({{ox}},{{oy}}) on white.
5. {{gen_name}} - AI-generated replacement of file 4 (use its real size): the same layer with the {{char_noun}} instead of the boy, on white. Verify and correct the alignment.

Task:
- Cut the new layer out of file 5 cleanly: remove the white background including enclosed gaps, soft anti-aliased edges, no white fringe (decontaminate edge colours). Keep white parts of the subject (eye whites, laces, soles, flowers).
- Find the transform from file 5 to file 4, then map it onto the page using the scale/offset above.
- Start from the ORIGINAL page (file 1). Replace only the old layer's area (alpha of file 3, slightly expanded) with pixels from the clean plate (file 2), then place the new cut-out on top.
- {{front_note_sentence}}
- No leftovers of the boy anywhere (curly brown hair, denim jacket, cargo trousers, blue shoes).
- Natural contact: soft contact shadows where {{pronoun}} touches the ground or a surface, no seams.
{{extra_notes}}
Save /mnt/data/out_p{{NN}}_composite.png at exactly {{W}}x{{H}} and /mnt/data/out_p{{NN}}_check.png (2x crop of the head). In your final message list what you did and any issues.
```
Front-note sentences:
- `default`: "If anything in the original sits in front of the boy inside the old alpha area (pixels where the original equals the clean plate), keep it in front of the {{char_noun}}."
- `hole_walls_front`: "The dirt hole walls are in front of the character: re-apply them on top after placing the cut-out."
- `body_off_bottom`: "The body must continue off the bottom edge of the page exactly like the boy's."
- `keep_water`: "Keep all water spray and splashes from the original that are outside the old alpha area."
- `sapling_front`: "The sapling, soil mound and water stream stay in front of the character."

### 8.3 Final
```
Image 1 is a finished page of a 3D-animated children's picture book. Re-render image 1 as a clean, print-quality final illustration. This is a finishing pass, not a redesign.

Keep EVERYTHING in image 1 exactly as it is: the same composition, framing, camera, every character's position, pose, size and expression, the background, props, colours and lighting. Do not add, remove, move or restyle anything. Do not add any text.

Fix only technical finishing problems: clean up any cut-out edges, white or pale fringes around hair and outlines, jagged or stair-stepped contours, blurry patches and blending seams, so every character sits naturally in the scene with consistent lighting, contact shadows and soft anti-aliased edges.

The {{char_noun}} must match images 2 and 3 exactly ({{description}}). Do not change {{possessive}} clothes.

Brand details must be reproduced exactly as in the references wherever these characters appear in image 1: Moo the bull wears the round yellow-orange medal with the word "Moo" (images 4 and 5); Baa the sheep wears the round yellow medal with the word "Baa" (images 6 and 7); the bear's yellow hat and yellow vest carry the blue Donate Directly "D" arrow logo (images 8 and 9). Spell "Moo" and "Baa" exactly. Only show a character's medal or logo if that character is in image 1.

This page: {{scene}}{{fixes_clause}}
```
- `fixes_clause` = ` Also fix these QC findings: ` + fixes joined with `; ` + `.` (empty if there are no fixes).
- Input order is fixed: `[composite, ref_full, ref_outfit, ...6 brand refs]`.

### 8.4 Fallback (pasted-on look)
```
Image 1 is a finished picture-book page. THE ONE THING TO FIX: the {{char_noun}} looks pasted onto the scene. Re-render only the {{char_noun}}, in exactly the same spot, pose and outfit (images 2 and 3), with the scene's warm golden light coming from the same direction as on the other characters, a soft rim light, warm bounce light from the ground, a cast shadow matching the direction and softness of the other characters' shadows, contact shadows under the shoes, and the same render softness as the other characters.{{size_clause}} Keep everything else in image 1 pixel-identical. No text.
```
`size_clause` = " Make {{pronoun_obj}} about 10% larger, keeping the feet on the same ground line." Add it only when Claude's review said "reads too small".

### 8.5 Cover
```
Image 1 is the book cover. Keep everything exactly as it is. Replace the child with the {{char_noun}} from images 2 and 3 in the same pose ({{cover_pose}}): {{description}}. Change ONLY the middle word of the title to "{{NAME}}", spelled {{SPELLED}} (letter by letter), in the same lettering style, colour, outline, size and position. "The Well" and "Built" stay unchanged. No other text.
```
Size `1024x1024`. Inputs: `[cover, ref_full, ref_outfit, ...brand refs]`. Claude reviews the spelling letter by letter before accepting.

---

## 9. PDF assembly (in the browser with pdf-lib, or a function)

1. Download `source_pdf` and every approved final (signed URLs).
2. For each page n with an approved final: find the single image XObject in page n's resources. Resize the final to that XObject's `Width`×`Height` (canvas, high quality). Encode as JPEG quality 0.93. **Replace the XObject's stream** with the JPEG bytes and set `Filter /DCTDecode`, `ColorSpace /DeviceRGB`, `BitsPerComponent 8`. Remove `DecodeParms`. Do **not** rebuild the page: the text layer must stay untouched.
3. Pages without a final keep their original image.
4. Save → upload to `pipeline-runs/runs/<run_id>/book.pdf` → offer download as `The Well <Name> Built - <run name>.pdf`.
5. Show a contact sheet (thumbnails of all 20 pages) before download.

Known limit, to show in the UI: the story text uses a `[Child]` placeholder, and the embedded font is a subset, so the name cannot be typed into the text without the original Fagun Book font file. The text is left as is.

---

## 10. UI screens

1. **Login:** a password field, compared against `APP_PASSWORD`. Sets an httpOnly signed cookie (7 days). Every function checks it.
2. **Characters**
   - list of characters
   - "New character" form: display name (as printed, e.g. ZAINAB), slug, pronoun, description (multi-line, shown in every prompt), upload Full-body and Outfit images (PNG, plain background)
   - on save: upload to `pipeline-runs/uploads/...`, then a `dd-store` job copies them to `pipeline-assets/characters/<slug>/`. Block slugs that already exist and the slugs `girl` and `brand`.
3. **Runs**
   - list of runs with status, progress (x/17 pages approved) and cost so far
   - "New run": name, character, Claude model, which pages (default: all child pages + cover)
4. **Run detail (main screen)**
   - grid of page cards, each showing: step badge, attempt count, thumbnails (generated → composite → final), and the QC report (collapsible)
   - Claude's last verdict and reason, and the per-page cost
   - human buttons (§6)
   - global buttons: Start / Pause / Resume, Assemble PDF
   - live job panel: queued, sent and running jobs, with age
   - agent log tab: filterable by page
5. **Compare:** pick a page and see original vs new side by side, plus a slider overlay.
6. **Settings:** Claude model, prices per model (input/output/cache), max parallel jobs, job spacing, retry limits.

Style: clean, light, readable. Status colours: grey pending, blue running, amber needs human, green done, red error.

---

## 11. Mock mode (required: this is how you test without company access)

With `MOCK_MODE=true`:
- **Storage:** a local folder `mock-storage/` with the same bucket/path layout. Generate placeholder PNGs (coloured rectangles with the page number and step written on them) for `book-layers` and `pipeline-assets`. Use a tiny generated 20-page PDF as `books/book-one/source.pdf`, with one image per page and some text, so assembly is testable.
- **Tables:** an in-memory or JSON-file store behind the same repository interface (`src/server/db.ts`). Real mode uses Supabase, mock mode uses JSON. One interface, two implementations.
- **n8n:** a mock that accepts jobs and, after 5–20 random seconds, writes `done` with outputs. Outputs are copies of the input with a label drawn on them; QC text is a canned report with 1–3 findings. About 10% of jobs return `error`, to test retries.
- **Claude:** still use the real Anthropic API if `ANTHROPIC_API_KEY` is set. Otherwise use a mock that returns valid tool outputs: accept 80%, reject 20%.
- Run locally with `netlify dev`. Write a README section: "Run a full mock book end to end".

---

## 12. Project structure

```
/netlify/functions/
  auth-login.ts  auth-check.ts
  characters.ts            (GET list, POST create)
  runs.ts                  (GET list/detail, POST create, POST start|pause|resume)
  page-action.ts           (approve | retry | fallback | mark-done | reset, with notes)
  advance-background.ts    (one state transition for a page)
  dispatcher.ts            (scheduled every minute: queue + timeouts + advance)
  signed-url.ts            (GET signed URL for a storage path)
  assemble-background.ts   (optional server-side PDF assembly)
/src/server/  db.ts  storage.ts  n8n.ts  claude.ts  prompts.ts  pricing.ts  state-machine.ts  mocks/
/src/ (React app)  pages/  components/  lib/api.ts
/prompts/  system.md  generate.md  composite.md  final.md  fallback.md  cover.md
/config/pages.json        (sample; real file supplied later)
/supabase/schema.sql
netlify.toml  .env.example  README.md
```

---

## 13. Acceptance checklist (for you to self-test in mock mode)

- [ ] Login works; every function rejects requests without the cookie.
- [ ] Create a character with 2 images; it appears in the list; duplicate or forbidden slugs are rejected.
- [ ] Create a run for pages [2, 4, 8, 1] and start it; the pages move through all steps to `done` on their own.
- [ ] Never more than `MAX_PARALLEL_JOBS` jobs in `sent`, and at least `JOB_SPACING_SECONDS` between sends.
- [ ] Errored jobs retry once with a `_v2` name; stuck jobs time out.
- [ ] A rejected review causes a regenerate with a revised prompt; after the limit the page goes `needs_human`.
- [ ] The human "Retry with notes" puts the notes into the next prompt (visible in the agent log).
- [ ] Final prompts contain the QC fixes clause and all 9 input paths in the right order.
- [ ] Assemble PDF: 20 pages, replaced images visible, original text still selectable.
- [ ] Cost tracker sums `agent_log` costs per run.
- [ ] No secret appears in the browser bundle (`grep` the build output for the env var values).

---

## 14. Handover notes (do not build these)

The company side will:
1. Add the 4 n8n webhooks (`dd-generate`, `dd-code`, `dd-qc`, `dd-store`) with the secret header check, Supabase-path inputs/outputs, and the `jobs` table callback.
2. Apply `supabase/schema.sql`, create the `pipeline-runs` bucket, and copy the page layers and brand refs into the paths in §4.1.
3. Supply the real `config/pages.json` (map numbers, poses and scenes for all pages) and the real env values.
4. Switch `MOCK_MODE=false` on Netlify and run one page end to end before a full book.
