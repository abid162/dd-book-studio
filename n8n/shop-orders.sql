-- Shop order inbox for the n8n "DD shop orders" workflow (run once in the Supabase SQL editor).
-- n8n saves every order here before forwarding it to the studio, so nothing is lost while the
-- studio server is down or being moved; the workflow's replay timer resends rows in status 'retry'.

create table if not exists public.shop_orders (
  order_ref        text primary key,
  child_name       text not null,
  kind             text not null check (kind in ('boy', 'girl', 'girl_hijab')),
  photo_urls       jsonb not null default '[]'::jsonb,
  extra            jsonb not null default '{}'::jsonb,   -- other fields the shop sent (email, items...)
  status           text not null default 'received'
                   check (status in ('received', 'accepted', 'rejected', 'retry', 'gave_up')),
  attempts         integer not null default 0,
  last_code        integer,                               -- studio HTTP status (0 = unreachable)
  last_error       text,
  studio_response  jsonb,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index if not exists shop_orders_status_idx on public.shop_orders (status, updated_at);

-- v3 (open webhook): the private token behind each order's status link, and the sender's IP for rate limits.
-- Safe to run again on a table made by the first version.
alter table public.shop_orders add column if not exists status_token text;
alter table public.shop_orders add column if not exists client_ip text;
create index if not exists shop_orders_created_idx on public.shop_orders (created_at);

-- v4: the customer's order details, sent on the same URL after they saw the avatar and cover.
alter table public.shop_orders add column if not exists details jsonb;
alter table public.shop_orders add column if not exists shop_order_id text;
alter table public.shop_orders add column if not exists details_at timestamptz;

-- Only the service key (n8n) may touch it.
alter table public.shop_orders enable row level security;

-- Private bucket for photos the shop sends as base64; n8n turns them into signed links for the studio.
insert into storage.buckets (id, name, public, file_size_limit)
values ('shop-orders', 'shop-orders', false, 15728640)
on conflict (id) do nothing;

-- Replay a failed order by hand:   update public.shop_orders set status = 'retry' where order_ref = 'WEB-10045';
