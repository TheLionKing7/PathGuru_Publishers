-- 0051 — Nexus-owned one-way Supabase -> Notion mirror (GuruCMS oversight board)
-- ---------------------------------------------------------------------------
-- notion_sync_state : one row per mirrored record. Remembers the Notion page id
--                     and a hash of the last properties written, so each 15-min
--                     pass only PATCHes rows that changed (idempotent, rate-limit
--                     friendly) and never creates a second page for one record.
-- notion_sync_run   : one row per sync pass. Pulse reads it to alert Slack when
--                     the mirror stops running or keeps failing.
-- Service-role only: RLS on, no policies. Additive.
-- Rollback:
--   drop table if exists public.notion_sync_run;
--   drop table if exists public.notion_sync_state;

create table if not exists public.notion_sync_state (
  entity          text        not null,
  source_id       text        not null,
  notion_page_id  text,
  content_hash    text,
  synced_at       timestamptz,
  last_error      text,
  last_error_at   timestamptz,
  error_count     integer     not null default 0,
  updated_at      timestamptz not null default now(),
  primary key (entity, source_id)
);

create index if not exists notion_sync_state_error_idx
  on public.notion_sync_state (last_error_at desc)
  where last_error_at is not null;

create table if not exists public.notion_sync_run (
  id           uuid        primary key default gen_random_uuid(),
  started_at   timestamptz not null default now(),
  finished_at  timestamptz,
  status       text        not null default 'running'
                           check (status in ('running','ok','partial','failed','skipped')),
  created      integer     not null default 0,
  updated      integer     not null default 0,
  unchanged    integer     not null default 0,
  failed       integer     not null default 0,
  detail       jsonb       not null default '{}'::jsonb,
  error        text
);

create index if not exists notion_sync_run_started_idx on public.notion_sync_run (started_at desc);

alter table public.notion_sync_state enable row level security;
alter table public.notion_sync_run   enable row level security;
revoke all on public.notion_sync_state from anon, authenticated;
revoke all on public.notion_sync_run   from anon, authenticated;

comment on table public.notion_sync_state is
  'Supabase->Notion mirror state per record (page id + last hash). Owned by Nexus notionSync. Service role only.';
comment on table public.notion_sync_run is
  'One row per Nexus Notion sync pass; Pulse alerts on failures/staleness. Service role only.';
