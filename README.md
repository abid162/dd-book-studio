# DD Book Studio

Temporary Netlify dashboard that replaces the boy in the Donate Directly picture book
**"The Well ___ Built" (Book One)** with a new child character on every page, has Claude check
each result, retries, and assembles the finished PDF. Built from `docs/DD_Book_Dashboard_Plan.md`.

The app talks to exactly three outside services: **Anthropic API**, **n8n webhooks**, **Supabase**.
Everything can run without them in **mock mode**.

**Production runs self-hosted** on the Ubuntu server behind nginx (one Node process, see
[`docs/SELF_HOSTING.md`](docs/SELF_HOSTING.md)). The Netlify setup below still works for local dev.

## Stack

Vite + React + TypeScript + Tailwind, React Router, TanStack Query (polling) ·
Netlify Functions (TypeScript): normal, **background** (`advance-background`, `assemble-background`)
and **scheduled** (`dispatcher`, every minute) · `@anthropic-ai/sdk`, `@supabase/supabase-js`,
`pdf-lib`, `zod`, `jose` · `pngjs` + `jpeg-js` for pure-JS image work (no native deps) · Node 20.

## Quick start (mock mode)

```bash
npm install
npm i -g netlify-cli            # once
cp .env.example .env            # set APP_PASSWORD and SESSION_SECRET (32+ chars); keep MOCK_MODE=true
npm run dev                     # embeds prompts, seeds mock-storage/ if missing, runs `netlify dev`
```

Open http://localhost:8888 and log in with `APP_PASSWORD`.

### Run a full mock book end to end

1. **Characters → New character**: display name `ZAINAB`, slug `zainab-a-hijab`, pronoun, a
   description, and any two PNGs. Within a few seconds `refs` turns `done` (the mock `dd-store` job
   copied them into `mock-storage/pipeline-assets/characters/zainab-a-hijab/`).
2. **Runs → New run**: pick the character, keep all pages (cover + 16 child pages), Create, **Start**.
3. Leave the run page open. `netlify dev` does not fire scheduled functions, so in mock mode the
   page calls `/.netlify/functions/mock-tick` every 4 s (finishes due mock n8n jobs + runs the
   dispatcher). Pages move pending → generate → composite → qc → final → done by themselves.
   About 10% of mock jobs fail (retried once as `_v2`) and ~20% of mock reviews reject, so some
   pages retry and a few may land in **needs human**: use Approve / Retry with notes / Run fallback /
   Mark done / Reset on the card.
4. **Assemble PDF** → contact sheet of all 20 pages → download
   `The Well Zainab Built - <run name>.pdf`. The text layer of the source PDF is untouched.

Headless version of the same (used as the acceptance test, no Netlify CLI needed):

```bash
npm run mock:e2e      # temp mock dir, fast timings, runs the §13 checklist, exits non-zero on failure
```

Mock knobs (env): `MOCK_N8N_MIN_S`/`MOCK_N8N_MAX_S` (5/20), `MOCK_N8N_ERROR_RATE` (0.1),
`MOCK_CLAUDE_ACCEPT_RATE` (0.8), `MOCK_ROOT` (cwd). With `ANTHROPIC_API_KEY` set, mock mode still
calls the real Claude API (on the placeholder images); leave it empty for the Claude mock.

## Environment variables

See `.env.example`. Server-only: nothing is exposed to the browser (the browser only calls
`/.netlify/functions/*`). After `npm run build`, `npm run check:secrets` greps `dist/` for the
values of the secret variables.

## How it works

- **State machine per page** (`src/server/state-machine.ts`): `pending → generate → review_gen →
  composite → review_comp → qc → final → review_final → (fallback) → done | needs_human`.
  Claude is called only at decision points, each as a short independent call with a cached system
  prompt and cached reference images (`src/server/claude.ts`). Every call is logged to `agent_log`
  with tokens and cost (prices in `src/lib/pricing.ts`, editable in Settings).
- **Open-source layers** (`docs/LAYER_SPLIT.md`): pages with `"layers": "open"` in
  `config/pages.json` (page 5) get their characters layer from BiRefNet and their background from
  LaMa on the server (`dd-layersplit` worker) instead of the Canva files, and the PDF's front copy of
  the art gets a fresh cut-out of the finished page's characters, so they stand in front of the
  lettering.
- **Background lock.** The final render is a full-page image edit, and the image model redraws
  the whole page (slight zoom and shift, new clouds and trees, sometimes behind the text). After
  every final/fallback render, `src/server/lock.ts` rebuilds the page in code: pixels outside the
  swapped area come from the original page, the old layer's area from the composite, and only the
  new character from the render, aligned to the page by a scale + shift search. If the render
  cannot be aligned, the final is re-run, then the character is taken from the composite. Output:
  `<render>_locked.png` plus `<render>_locked_masks.png` (R = new character, G = old child layer).
- **Story text stays clear.** `src/server/textBoxes.ts` reads the body-text boxes from the source
  PDF (pdf.js; big lettering like DIG is ignored). The generate prompt names that area, a
  generated layer that reaches into it is rejected before review, and the lock never lets the
  render change pixels behind the text.
- **Characters in front of lettering (pages 5, 7).** Assembly rebuilds the soft mask of the
  overlay copy from the masks file: the old child's shape is removed, the new character added.
- **No approvals.** Claude sees the original page at every step (prompt, layer review, composite
  notes and review, QC fixes, final review) and writes a must-keep checklist of everything the
  child holds or touches (e.g. the page 5 balloon). Every failure is remembered in the job's
  `_meta.mem` and shown to later prompts and reviews. When a stage runs out of tries the page
  starts a new round from a fresh prompt (`limits.page_cycles`); a composite fault that is really
  in the generated layer goes straight back to generation. After the last round the page finishes
  with its latest result. Only repeated n8n job errors (`limits.job_retries`) put a page in
  `needs_human`. "Force accept" in the page menu is a manual override.
- **Out of credit** (`src/server/credit.ts`): a payment error from Claude or n8n never stops a page. It opens
  one hold for the whole studio: pages and photo builds keep their step, failed jobs go back to `queued`
  under the same name, and only `dd-store` copies are sent. Credit is tested after 1 minute, then at growing
  gaps up to 10 minutes (a one-word Claude request, and one held job as a trial for n8n), and everything
  carries on by itself. The dashboard shows a banner with **Check now**. n8n reports any 403 as "Forbidden",
  which can also be a content block, so that only counts when two pages or builds hit it in a row.
  Test: `npm run mock:credit`.
- **Jobs** go into the `jobs` table as `queued`. The **dispatcher** (scheduled, every minute) sends
  at most 3 per invocation, never more than `MAX_PARALLEL_JOBS` in flight and at least
  `JOB_SPACING_SECONDS` apart, times out stuck jobs (15 min `dd-code`, 5 min others), and kicks
  `advance-background` for pages whose newest job finished. n8n writes results straight into the
  `jobs` row; the app never waits on an HTTP request for a job.
- Job names: `<runShort>_p<NN>_<step>_v<n>` with step tags `gen`, `cover`, `comp`, `compfix`, `qc`,
  `final`, `fallback`. Outputs: `pipeline-runs/runs/<run_id>/page-NN/<tag>_<n>…`.
- **Prompts** live in `/prompts/*.md` (wording exactly as in the plan) and are embedded at build
  time by `scripts/embed-prompts.mjs` into `src/server/generated/prompts.ts`.
- **PDF assembly** (`src/lib/pdfAssemble.ts`, shared by browser and server): finds the page's
  image XObject, resizes the final to its Width×Height, JPEG q0.93, replaces only that stream
  (`/DCTDecode`, `/DeviceRGB`, 8 bpc, no `/DecodeParms`). Browser assembly is the default;
  `assemble-background` does the same server-side.

### Note on Claude tool use

The plan asks for forced tool use (`tool_choice: {type: "tool"}`). The current models
(`claude-opus-5-5`, `claude-sonnet-5-5`) reject forced `tool_choice` with a 400, so each call offers
exactly **one** tool with `strict: true`, uses `tool_choice: auto` plus an explicit instruction, and
re-prompts once if no valid tool call comes back. Outputs are validated with zod either way, so the
results are always structured. Calls use adaptive thinking (the default), `output_config.effort`
from Settings (default `medium`) and server-side refusal fallbacks (`fallbacks: "default"`).

### Characters from a photo (e-orders)

A buyer uploads a photo of their child and picks **Boy**, **Girl** or **Girl with hijab** (never guessed
from the photo). `src/server/character-build.ts` turns it into a normal character, so the page pipeline
runs unchanged:

1. **Photo check** (Claude `analyze_photo`): exactly one child, face clearly visible. A bad photo stops
   here with a message for the buyer. Claude writes a head-only likeness sheet; skin and hair colours are
   **measured from the photo pixels** in code.
2. **Template**: the locked outfit template for the kind (Settings, default slugs `boy`, `zainab`,
   `zainab-hijab`). The boy has no ready-made template: **Make the boy template from the book** (From
   photos page) draws the book's own boy from the page 6 layer, standing like the girl template, plus his
   outfit reference, and saves it as `boy` once you approve it. Claude locates each template's head zone once (`locate_head`), cached in `pipeline-runs/templates/`.
3. **Portrait** (dd-generate, N candidates): photo + template -> head-and-shoulders in the book's style.
   Claude scores likeness / style / quality (`judge_character`) and retries with fixes.
4. **Body** (dd-generate): template full body + portrait. `headswap.ts` aligns the render to the template
   and pastes the template back outside the head zone (plus recoloured hands and long hair), so the outfit
   is the template's own pixels. The outfit reference is the template's file.
5. **Test pages** (`probe_pages`, generate step only): the likeness must hold at other angles, otherwise
   the portrait is rebuilt once.
6. **Studio review** (`studio_review`, on for now): you approve the character or ask for another try
   with a note, from the From photos page. The buyer has no say. Turn it off once the flow is trusted.
   Then the character is stored (dd-store) and the run starts.

Photos may be JPEG, PNG, HEIC/HEIF, WebP or AVIF (up to 15 MB, at least 150 px on the short side; photos under 400 px get one image-model enhancement pass, no retries, before the photo check). The
format is read from the bytes, and every photo is converted once at intake (`photo-formats.ts`,
WebAssembly decoders bundled into the server) to an upright PNG of at most 2048 px; the original file is
never stored. The real photo is only sent to the analyze and portrait steps. If OpenAI refuses the photo, portraits are
made from the likeness sheet alone and the build is flagged. Buyer photos are deleted
`photo_retention_days` after the build finishes. Build state is JSON in `pipeline-runs/builds/` (no schema
change). Dashboard: **From photos**. Shop: `POST /.netlify/functions/orders` with header
`X-DD-Order-Secret` and `{ order_ref, child_name, kind, photos: [base64 of any supported format], consent: true }`; `GET ?ref=`
returns the status (and whether a new photo is needed). The self-hosted server also serves it at `/api/orders`; it accepts `photo_urls` (https links) instead of base64 and is idempotent per `order_ref`. Spec for the shop team: [docs/ORDER_WEBHOOK.md](docs/ORDER_WEBHOOK.md). Test: `npm run mock:photo`.

## Files

```
netlify/functions/   auth-login auth-check characters runs page-action advance-background
                     dispatcher (scheduled) signed-url settings assemble-background
                     mock-file mock-tick (MOCK_MODE only)
src/server/          db.ts (Supabase | JSON) storage.ts (Supabase | mock-storage/) n8n.ts claude.ts
                     prompts.ts pricing.ts settings.ts state-machine.ts dispatcher.ts services.ts mocks/
src/                 React app: pages/ components/ lib/api.ts lib/pdfAssemble.ts
prompts/             system generate composite final fallback cover
config/pages.json    sample (pages 4 and 8); real file supplied by the company side
supabase/schema.sql  apply manually; nothing runs migrations automatically
```

## Handover (company side, not built here)

1. Add the 4 n8n webhooks (`dd-generate`, `dd-code`, `dd-qc`, `dd-store`) with the `X-DD-Secret`
   check, Supabase-path inputs/outputs and the `jobs` table update (`status`, `result`,
   ideally `finished_at`).
2. Apply `supabase/schema.sql`, create the `pipeline-runs` bucket, copy layers and brand refs.
3. Supply the real `config/pages.json` and env values.
4. Set `MOCK_MODE=false` on Netlify and run one page end to end before a full book.

## Known limits

- The story text uses a `[Child]` placeholder and the embedded font is a subset, so the name can't be
  typed into the text without the original Fagun Book font file. The text is left as is.
- Settings are stored as `pipeline-runs/settings.json` (the schema has no settings table).
- With `JOB_SPACING_SECONDS=20` the dispatcher can send at most 2 jobs per minute (a scheduled
  function has ~30 s), so a full book takes a while; that is the intended rate limit.
- Mock mode writes to the local disk, so it is meant for `netlify dev`, not a deployed site.
