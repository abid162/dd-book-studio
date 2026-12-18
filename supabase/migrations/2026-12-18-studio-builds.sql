-- Run once in the Supabase SQL editor before installing this release.
-- Characters built from a photo move from pipeline-runs/builds/index.json to this table.
-- Existing builds are imported automatically from storage the first time the new release runs.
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
alter table studio_builds enable row level security;
