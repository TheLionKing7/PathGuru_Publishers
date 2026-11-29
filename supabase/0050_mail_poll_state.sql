-- 0050 — Zoho inbox poller state (replaces Make Scenario A)
-- ---------------------------------------------------------------------------
-- One row per mail source. The poller in backend/skills/emailTransport.js keeps
-- its cursor here (newest receivedTime it has queued) plus the last error and
-- when it last alerted, so a missing OAuth scope alerts once a day, not every
-- two minutes. Service-role only: RLS on, no policies.
-- Additive. Rollback: drop table if exists public.mail_poll_state;

create table if not exists public.mail_poll_state (
  source            text primary key,
  last_received_ms  bigint,
  last_polled_at    timestamptz,
  last_error        text,
  last_alert_at     timestamptz,
  updated_at        timestamptz not null default now()
);

alter table public.mail_poll_state enable row level security;
revoke all on public.mail_poll_state from anon, authenticated;

comment on table public.mail_poll_state is
  'Cursor + health for the Zoho Mail inbox poller (EMAIL_INBOUND=zoho). Service role only.';
