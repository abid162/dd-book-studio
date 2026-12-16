# Going live (MOCK_MODE=false)

What is already connected:
- **n8n**: workflow "DD Book Studio - webhooks" (`KIsVQLtHlnlUd9wo`) on cleartwo.app.n8n.cloud with
  `dd-generate`, `dd-code`, `dd-qc`, `dd-store`. Inputs/outputs are Supabase storage paths; results are
  PATCHed into the `jobs` table with the "DD StoryBook" Supabase credential. Uses the "OpenAi DonateDirectly"
  credential (gpt-image-2.6-sunburst for images, gpt-6.2-astra for coding and QC).
- **Supabase storage** (`pipeline-assets/studio/`): page layers, originals and gen inputs for all 16 child
  pages, the 6 brand refs and the boy cover. `config/pages.json` points at these paths.

One-time steps (owner only):
1. Supabase SQL editor (project `gssqvpaechyhqojmvzob`): run `supabase/schema.sql`.
2. Supabase Storage: upload the boy book PDF to `pipeline-assets/studio/source/book-one.pdf`.
3. n8n: create a credential of type **Header Auth**, name `DD Studio webhook secret`,
   header name `X-DD-Secret`, value = a long random string. Then the four webhooks get this auth and the
   workflow is published.
4. Netlify env vars: see `.env.example`. `MOCK_MODE=false`, `N8N_WEBHOOK_SECRET` = the same random string,
   `SUPABASE_SERVICE_KEY` = Supabase → Project settings → API keys → service_role (secret).
5. Deploy, log in, create the character, run one page first, then the full book.
