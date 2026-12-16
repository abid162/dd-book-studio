-- DD Book Studio schema. Apply manually (company side). Not run automatically.
-- Storage buckets: book-layers (ro), pipeline-assets (ro except characters/<new-slug>/), pipeline-runs (rw, new), books (ro).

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
