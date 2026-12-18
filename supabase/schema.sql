-- DD Book Studio schema. Paste into the Supabase SQL editor of project gssqvpaechyhqojmvzob and Run. Safe to run twice.
-- Storage buckets: book-layers (ro), pipeline-assets (ro except characters/<new-slug>/), pipeline-runs (rw, new), books (ro).

-- NOTE: this Supabase project already has a `characters` table owned by the old image lab
-- (storybooks-sync). Ours is studio_characters so the two never touch each other.
create table if not exists studio_characters (
  id uuid primary key default gen_random_uuid(),
  slug text unique not null,            -- e.g. zainab-a-hijab
  display_name text not null,           -- as printed on cover, e.g. ZAINAB
  pronoun text not null default 'she',  -- she / he
  description text not null,            -- confirmed look, repeated in every prompt
  ref_full_path text not null,          -- pipeline-assets/characters/<slug>/ref_full.png
  ref_outfit_path text not null,
  created_at timestamptz default now()
);

create table if not exists runs (
  id uuid primary key default gen_random_uuid(),
  name text not null,                   -- e.g. "Zainab - hijab edition"
  book text not null default 'book-one',
  character_id uuid references studio_characters(id),
  status text not null default 'draft', -- draft | running | paused | done | failed
  claude_model text not null,
  pages int[] not null,                 -- which pages to process
  cost_usd numeric default 0,
  created_at timestamptz default now()
);

create table if not exists page_runs (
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

create table if not exists jobs (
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

create table if not exists agent_log (
  id bigserial primary key,
  run_id uuid references runs(id) on delete cascade,
  page int,
  role text not null,                   -- claude | system | human
  message text not null,
  input_tokens int, output_tokens int, cache_read_tokens int, cost_usd numeric,
  created_at timestamptz default now()
);

-- Characters built from a photo: one row per build, the whole build state in data.
create table if not exists studio_builds (
  id uuid primary key,
  name text not null,
  kind text not null,
  status text not null,
  step text not null,
  order_ref text,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  finished_at timestamptz,
  photos_deleted boolean not null default false,
  data jsonb not null
);
create index if not exists studio_builds_status_idx on studio_builds (status, created_at);
create index if not exists studio_builds_order_idx on studio_builds (order_ref);

-- Only the server (service key) and n8n (service key) touch these tables: RLS on, no public policies.
alter table studio_characters enable row level security;
alter table runs enable row level security;
alter table page_runs enable row level security;
alter table jobs enable row level security;
alter table agent_log enable row level security;
alter table studio_builds enable row level security;

create index if not exists jobs_status_idx on jobs (status, created_at);
create index if not exists jobs_run_page_idx on jobs (run_id, page, created_at);
create index if not exists agent_log_run_idx on agent_log (run_id, created_at);

-- Private bucket for run outputs (the app only ever writes here).
insert into storage.buckets (id, name, public) values ('pipeline-runs', 'pipeline-runs', false)
on conflict (id) do nothing;
