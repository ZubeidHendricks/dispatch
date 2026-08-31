-- Dispatch — Phase 1 schema.
-- Every tenant-owned row carries org_id. Scoping is enforced in the query layer
-- AND by RLS below; the agent's tools never accept an org_id as an argument.

create extension if not exists "pgcrypto";

-- ---------------------------------------------------------------- tenancy --

create table organizations (
  id            uuid primary key default gen_random_uuid(),
  clerk_org_id  text unique not null,
  name          text not null,
  plan          text not null default 'beta',
  created_at    timestamptz not null default now()
);

create table brands (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references organizations(id) on delete cascade,
  name        text not null,
  vertical    text,
  created_at  timestamptz not null default now(),
  unique (org_id, name)
);

create table ad_accounts (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references organizations(id) on delete cascade,
  brand_id         uuid not null references brands(id) on delete cascade,
  meta_act_id      text not null,              -- 'act_123456789'
  name             text,
  currency         text,
  timezone_name    text,
  status           text not null default 'active',   -- active | paused | error
  disabled_reason  text,
  last_sync_at     timestamptz,
  created_at       timestamptz not null default now(),
  unique (org_id, meta_act_id)
);

-- Ciphertext only. Never select this column into anything the model can read.
create table meta_credentials (
  ad_account_id    uuid primary key references ad_accounts(id) on delete cascade,
  org_id           uuid not null references organizations(id) on delete cascade,
  ciphertext       bytea not null,
  iv               bytea not null,
  auth_tag         bytea not null,
  scopes           text[] not null default '{}',
  expires_at       timestamptz,
  needs_reconnect  boolean not null default false,
  updated_at       timestamptz not null default now()
);

-- ------------------------------------------------------------ ad entities --

create type entity_level as enum ('campaign', 'adset', 'ad');

create table entities (
  org_id            uuid not null references organizations(id) on delete cascade,
  ad_account_id     uuid not null references ad_accounts(id) on delete cascade,
  level             entity_level not null,
  entity_id         text not null,
  name              text not null,
  parent_id         text,
  status            text,
  effective_status  text,
  objective         text,
  created_time      timestamptz,
  updated_at        timestamptz not null default now(),
  primary key (ad_account_id, level, entity_id)
);

create index entities_parent_idx on entities (ad_account_id, parent_id);

-- Narrow fact table. Stays cheap to scan; everything derived is computed at read.
create table insights_daily (
  org_id            uuid not null references organizations(id) on delete cascade,
  ad_account_id     uuid not null references ad_accounts(id) on delete cascade,
  level             entity_level not null,
  entity_id         text not null,
  date              date not null,
  spend             numeric(14,4) not null default 0,
  impressions       bigint not null default 0,
  clicks            bigint not null default 0,
  reach             bigint not null default 0,
  conversions       numeric(14,4) not null default 0,
  conversion_value  numeric(14,4) not null default 0,
  currency          text,
  primary key (ad_account_id, level, entity_id, date)
);

create index insights_account_date_idx on insights_daily (ad_account_id, level, date desc);

create table creatives (
  org_id         uuid not null references organizations(id) on delete cascade,
  ad_account_id  uuid not null references ad_accounts(id) on delete cascade,
  ad_id          text not null,
  thumb_url      text,
  format         text,
  phash          text,
  body_hash      text,
  primary key (ad_account_id, ad_id)
);

-- ----------------------------------------------------------------- memos ----

-- Closed enum. Closing the set is what makes week-over-week diffing possible.
create type finding_kind as enum (
  'cruising', 'turbulence', 'rip_current', 'scale', 'consolidate', 'fatigue'
);

create table memos (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid not null references organizations(id) on delete cascade,
  brand_id       uuid not null references brands(id) on delete cascade,
  period_start   date not null,
  period_end     date not null,
  status         text not null default 'pending',  -- pending | ready | failed
  model          text,
  effort         text,
  content_md     text,
  error          text,
  input_tokens   integer,
  output_tokens  integer,
  created_at     timestamptz not null default now(),
  unique (brand_id, period_start, period_end)
);

create table memo_findings (
  id          uuid primary key default gen_random_uuid(),
  memo_id     uuid not null references memos(id) on delete cascade,
  org_id      uuid not null references organizations(id) on delete cascade,
  kind        finding_kind not null,
  severity    smallint not null check (severity between 1 and 3),
  headline    text not null,
  entity_ref  text not null,
  evidence    jsonb not null default '{}'::jsonb,
  citation    jsonb not null    -- {level, entity_id, metric, window, value}
);

create index memo_findings_memo_idx on memo_findings (memo_id);

-- ------------------------------------------------------- pending connects ----

-- Holds the exchanged token between the OAuth callback and the account picker.
-- The alternative is a live Meta credential in a cookie or a hidden form field,
-- which puts it in the browser and in logs. Rows are short-lived and swept by
-- the nightly cron.
create table pending_connections (
  id                uuid primary key default gen_random_uuid(),
  org_id            uuid not null references organizations(id) on delete cascade,
  ciphertext        bytea not null,
  iv                bytea not null,
  auth_tag          bytea not null,
  expires_at        timestamptz not null,
  token_expires_at  timestamptz,
  discovered        jsonb not null default '[]'::jsonb,
  created_at        timestamptz not null default now()
);

create index pending_connections_expiry_idx on pending_connections (expires_at);

-- ------------------------------------------------------------ operations ----

create table sync_runs (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references organizations(id) on delete cascade,
  ad_account_id    uuid not null references ad_accounts(id) on delete cascade,
  workflow_run_id  text,
  status           text not null default 'running',  -- running | ok | failed
  api_calls        integer not null default 0,
  rows_upserted    integer not null default 0,
  error            text,
  started_at       timestamptz not null default now(),
  finished_at      timestamptz
);

create index sync_runs_account_idx on sync_runs (ad_account_id, started_at desc);

-- Rate governor. Postgres-backed because serverless has no shared memory:
-- an in-process bucket silently lets every concurrent lambda spend the same quota.
create table api_budget (
  bucket_key   text not null,      -- 'app' | 'act_123456789'
  window_start timestamptz not null,
  calls        integer not null default 0,
  primary key (bucket_key, window_start)
);

-- ------------------------------------------------------------------- RLS ----
-- Belt and braces: the query layer always filters by org_id, and RLS catches
-- the day someone forgets. Set with: select set_config('app.org_id', $1, true)
--
-- DEPLOYMENT: the app MUST connect as a role that is neither superuser nor the
-- owner of these tables, and does not hold BYPASSRLS. All three bypass RLS
-- outright, force-enabled or not — verified locally: as superuser every tenant's
-- rows stayed visible despite these policies. Managed Postgres hands you an
-- owner role by default, so this is a step you have to take deliberately:
--
--   create role dispatch_app login password '...';
--   grant usage on schema public to dispatch_app;
--   grant select, insert, update, delete on all tables in schema public to dispatch_app;
--   alter default privileges in schema public
--     grant select, insert, update, delete on tables to dispatch_app;
--
-- nullif() below makes an unscoped query return zero rows instead of throwing
-- on ''::uuid — fail closed, but cleanly.

alter table brands            enable row level security;
alter table ad_accounts       enable row level security;
alter table meta_credentials  enable row level security;
alter table entities          enable row level security;
alter table insights_daily    enable row level security;
alter table creatives         enable row level security;
alter table memos             enable row level security;
alter table memo_findings     enable row level security;
alter table sync_runs         enable row level security;
alter table pending_connections enable row level security;

do $$
declare t text;
begin
  foreach t in array array[
    'brands','ad_accounts','meta_credentials','entities','insights_daily',
    'creatives','memos','memo_findings','sync_runs','pending_connections'
  ] loop
    -- %I quotes the identifier, so '%I_tenant' would emit "brands"_tenant.
    -- Build the policy name first, then pass it through %I intact.
    execute format(
      'create policy %I on %I using (org_id = nullif(current_setting(''app.org_id'', true), '''')::uuid)',
      t || '_tenant', t
    );
    -- Postgres exempts a table's OWNER from its own RLS policies unless forced.
    -- Managed Postgres hands you an owner role by default, so without this the
    -- policies above are decoration: every query sees every tenant's rows.
    execute format('alter table %I force row level security', t);
  end loop;
end $$;
