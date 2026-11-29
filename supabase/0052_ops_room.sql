-- 0052 — Ops room: briefs → agent deliberation → signed blueprint → track work.
-- ---------------------------------------------------------------------------
-- ops_brief    one row per brief: tracks, assembled agents, deliberation cursor
--              (round / turn_index / end_round), blueprint + version, Slack
--              thread, sign-off, execution parent task.
-- ops_message  the persisted conversation (agents, Tosin, system notes). Unique
--              indexes make a retried job unable to post the same turn twice.
-- ops_usage    daily LLM-call counter behind OPS_DAILY_LLM_CALLS.
-- Service role only: RLS on, no policies. Additive.
-- Rollback (db-backups/rollback-0045-0048.sql, section 0052):
--   drop table if exists public.ops_message; drop table if exists public.ops_brief;
--   drop table if exists public.ops_usage;

create table if not exists public.ops_brief (
  id                uuid primary key default gen_random_uuid(),
  title             text,
  brief_text        text not null,
  source            text not null default 'slack',
  source_ref        text,
  requested_by      text,
  tracks            text[] not null default '{}',
  agents            text[] not null default '{}',
  status            text not null default 'deliberating'
                    check (status in ('deliberating','compiling','blueprint_pending','changes_requested',
                                      'signed','in_progress','completed','rejected','failed','cancelled')),
  round             int not null default 1,
  turn_index        int not null default 0,
  end_round         int not null default 3,
  revision          int not null default 0,
  change_notes      jsonb not null default '[]'::jsonb,
  mention_replies   int not null default 0,
  llm_calls         int not null default 0,
  channel           text,
  thread_ts         text,
  blueprint         jsonb,
  blueprint_version int not null default 0,
  blueprint_ts      text,
  notion_page_id    text,
  parent_task_id    uuid,
  last_job_id       uuid,
  signed_by         text,
  signed_at         timestamptz,
  decided_note      text,
  stuck_alerted_at  timestamptz,
  reminded_at       timestamptz,
  last_activity_at  timestamptz not null default now(),
  completed_at      timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index if not exists ops_brief_thread_idx on public.ops_brief (channel, thread_ts);
create index if not exists ops_brief_status_idx on public.ops_brief (status, last_activity_at);
alter table public.ops_brief enable row level security;
revoke all on public.ops_brief from anon, authenticated;

create table if not exists public.ops_message (
  id         uuid primary key default gen_random_uuid(),
  brief_id   uuid not null references public.ops_brief(id) on delete cascade,
  round      int not null default 0,
  revision   int not null default 0,
  agent_id   text not null,
  role       text not null check (role in ('agent','human','system')),
  kind       text not null,
  text       text not null default '',
  reply_to   uuid,
  task_id    uuid,
  slack_ts   text,
  created_at timestamptz not null default now()
);
create index if not exists ops_message_brief_idx on public.ops_message (brief_id, created_at);
create unique index if not exists ops_message_turn_once  on public.ops_message (brief_id, round, agent_id) where kind = 'turn';
create unique index if not exists ops_message_reply_once on public.ops_message (brief_id, reply_to, agent_id) where kind = 'reply';
create unique index if not exists ops_message_work_once  on public.ops_message (brief_id, task_id) where kind = 'work';
alter table public.ops_message enable row level security;
revoke all on public.ops_message from anon, authenticated;

create table if not exists public.ops_usage (
  day        date primary key,
  llm_calls  int not null default 0,
  updated_at timestamptz not null default now()
);
alter table public.ops_usage enable row level security;
revoke all on public.ops_usage from anon, authenticated;
