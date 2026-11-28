-- ═══════════════════════════════════════════════════════════════════════════
-- 0047_briefing_run.sql
--
-- Morning and evening briefings exactly once per day each.
-- Two schedulers (the in-process 07:00/18:00 UTC timers and an external caller
-- around 06:00 UTC hitting /api/cron/morning-briefing or the POST briefing
-- route) both generated a briefing, so Tosin got two Notion CEO dashboards and
-- two WhatsApp briefings per period. Every caller now claims (period, UTC date)
-- here first; the primary key makes the second claim fail, so the second
-- caller is a no-op.
--
-- Server-only table: RLS on, no policies → only the service role can touch it.
-- Additive; re-run safe.
-- ═══════════════════════════════════════════════════════════════════════════

create table if not exists public.briefing_run (
  period      text        not null check (period in ('morning', 'evening')),
  slot_date   date        not null,
  source      text,
  status      text        not null default 'running' check (status in ('running', 'done', 'failed')),
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  error       text,
  primary key (period, slot_date)
);

alter table public.briefing_run enable row level security;
revoke all on table public.briefing_run from anon, authenticated;
