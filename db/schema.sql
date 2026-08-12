-- Checkpoint (Render edition) — no-login, single-instance schema.

create extension if not exists "pgcrypto";

create table if not exists sites (
  id uuid primary key default gen_random_uuid(),
  domain text not null,
  gtm_container_id text,
  ga4_measurement_id text,
  api_key text not null unique default encode(gen_random_bytes(24), 'hex'),
  status text not null default 'active',
  created_at timestamptz not null default now()
);

create table if not exists allowlisted_domains (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references sites(id) on delete cascade,
  domain text not null,
  unique (site_id, domain)
);

create table if not exists tag_events (
  id bigint generated always as identity primary key,
  site_id uuid not null references sites(id) on delete cascade,
  vendor text not null,
  event_name text not null,
  status text not null,                 -- ok | fail | warn
  http_status int,
  latency_ms int,
  revenue_value numeric,
  currency text,
  consent_state jsonb,
  failure_reason text,
  page_path text,
  session_hash text,
  device_class text,
  lcp_ms int,
  cls numeric,
  inp_ms int,
  console_errors int default 0,
  gtm_loaded boolean,
  created_at timestamptz not null default now()
);
create index if not exists tag_events_site_time_idx on tag_events (site_id, created_at desc);
create index if not exists tag_events_site_vendor_event_idx on tag_events (site_id, vendor, event_name, created_at desc);

create table if not exists script_findings (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references sites(id) on delete cascade,
  finding_type text not null,           -- unknown_domain | missing_sri | csp_violation | console_error | gtm_not_loaded
  domain text,
  page_path text,
  evidence jsonb,
  severity text not null default 'medium',
  created_at timestamptz not null default now()
);
create index if not exists script_findings_site_idx on script_findings(site_id, created_at desc);

create table if not exists tag_baselines (
  site_id uuid not null references sites(id) on delete cascade,
  vendor text not null,
  event_name text not null,
  day_of_week int not null,
  hour_of_day int not null,
  avg_fire_count numeric not null default 0,
  stddev_fire_count numeric not null default 0,
  avg_success_rate numeric not null default 1,
  updated_at timestamptz not null default now(),
  primary key (site_id, vendor, event_name, day_of_week, hour_of_day)
);

create table if not exists gtm_snapshots (
  id bigint generated always as identity primary key,
  site_id uuid not null references sites(id) on delete cascade,
  container_json jsonb not null,
  container_version text,
  fetched_at timestamptz not null default now()
);
create index if not exists gtm_snapshots_site_idx on gtm_snapshots(site_id, fetched_at desc);

create table if not exists gtm_changes (
  id bigint generated always as identity primary key,
  site_id uuid not null references sites(id) on delete cascade,
  change_type text not null,
  entity_name text,
  detail jsonb,
  container_version text,
  detected_at timestamptz not null default now()
);
create index if not exists gtm_changes_site_idx on gtm_changes(site_id, detected_at desc);

create table if not exists script_timings (
  id bigint generated always as identity primary key,
  site_id uuid not null references sites(id) on delete cascade,
  vendor text not null,
  duration_ms int not null,
  page_path text,
  created_at timestamptz not null default now()
);
create index if not exists script_timings_site_idx on script_timings(site_id, vendor, created_at desc);

alter table tag_events add column if not exists is_synthetic boolean not null default false;
alter table sites add column if not exists synthetic_url text;

create table if not exists gtm_oauth_tokens (
  site_id uuid primary key references sites(id) on delete cascade,
  access_token text not null,
  refresh_token text not null,
  expires_at timestamptz not null,
  gtm_account_id text,
  gtm_internal_container_id text,
  gtm_workspace_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists alerts (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references sites(id) on delete cascade,
  vendor text not null,
  event_name text,
  severity text not null default 'critical',   -- critical | warning | info
  rule_type text not null,
  message text not null,
  probable_cause text,
  revenue_at_risk numeric,
  status text not null default 'open',
  dedup_key text not null,
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);
create index if not exists alerts_site_idx on alerts(site_id, created_at desc);
create index if not exists alerts_dedup_idx on alerts(dedup_key, created_at desc);

-- Script detection / heartbeat: updated on every successful ingest, so
-- "not detected" is a simple, cheap check (no heartbeat in 24h) instead of
-- scanning tag_events every time.
alter table sites add column if not exists last_seen_at timestamptz;

-- Registry of every (vendor, event_name) combo ever seen per site — powers
-- "new event/destination detected" (a fresh insert here IS the detection)
-- and "missing event/destination" (an existing row whose last_seen_at falls
-- silent for 48h despite a history of regular activity).
create table if not exists event_registry (
  site_id uuid not null references sites(id) on delete cascade,
  vendor text not null,
  event_name text not null,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  avg_daily_hits numeric not null default 0,
  primary key (site_id, vendor, event_name)
);
create index if not exists event_registry_site_idx on event_registry(site_id, last_seen_at desc);

-- Extra Core Web Vitals fields (FCP, TTFB) alongside the existing LCP/CLS/INP
alter table tag_events add column if not exists fcp_ms int;
alter table tag_events add column if not exists ttfb_ms int;

-- UTM + referrer, captured once per pageview like the other page-level extras
alter table tag_events add column if not exists utm_source text;
alter table tag_events add column if not exists utm_medium text;
alter table tag_events add column if not exists utm_campaign text;
alter table tag_events add column if not exists utm_term text;
alter table tag_events add column if not exists utm_content text;
alter table tag_events add column if not exists referrer_domain text;

alter table tag_events add column if not exists transaction_id text;
alter table tag_events add column if not exists item_id text;
alter table tag_events add column if not exists param_fingerprint text;
alter table tag_events add column if not exists client_created_at timestamptz;
create index if not exists tag_events_dedup_idx on tag_events(site_id, session_hash, vendor, event_name, created_at desc);
create index if not exists tag_events_txn_idx on tag_events(site_id, vendor, transaction_id) where transaction_id is not null;

-- Acknowledge workflow: alerts.status already supports 'open'/'acked'/'resolved'
-- from the original design — just tracking who/when for the UI now.
alter table alerts add column if not exists acknowledged_at timestamptz;
