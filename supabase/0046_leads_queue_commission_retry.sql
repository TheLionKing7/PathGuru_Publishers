-- ═══════════════════════════════════════════════════════════════════════════
-- 0046_leads_queue_commission_retry.sql
--
-- 1. leads: the columns the code already writes/reads.
--    Aria (assistant.js) inserts `track` and `intake_data`; the insert failed on
--    every intake, so 0 leads were ever saved. Nexus / Atlas BD ops select and
--    order by `lead_score`, which never existed (those reads returned nothing).
--      track        text   -- 'bd' | 'automation' | 'digital_media' | …
--      intake_data  jsonb  -- intake questionnaire answers
--      lead_score   int    -- GENERATED from `score` (read-only alias, never drifts)
--
-- 2. webhook_queue: backoff instead of 5 straight retries into the same 429.
--      next_attempt_at  timestamptz  -- not drained before this time
--      rate_limit_hits  int          -- 429 deferrals (do not consume attempts)
--
-- 3. content_commission: a failed draft is a real, retryable state.
--      status gains 'draft_failed' (CHECK re-created with every old value kept)
--      draft_attempts   int
--      next_attempt_at  timestamptz
--      last_error       text
--
-- ── EXISTING ROWS ────────────────────────────────────────────────────────────
-- Additive only. New columns are nullable or NOT NULL DEFAULT 0; lead_score is
-- computed from the existing score. The commission CHECK keeps every existing
-- value (guard: select status, count(*) from content_commission group by 1).
--
-- ── RE-RUN SAFE ──────────────────────────────────────────────────────────────
-- Yes: add column if not exists; drop constraint if exists + add constraint.
-- ═══════════════════════════════════════════════════════════════════════════

alter table public.leads add column if not exists track       text;
alter table public.leads add column if not exists intake_data jsonb;
alter table public.leads add column if not exists lead_score  integer generated always as (score) stored;

alter table public.webhook_queue add column if not exists next_attempt_at timestamptz;
alter table public.webhook_queue add column if not exists rate_limit_hits integer not null default 0;
create index if not exists webhook_queue_pending_due_idx
  on public.webhook_queue (created_at)
  where status = 'pending';

alter table public.content_commission add column if not exists draft_attempts  integer not null default 0;
alter table public.content_commission add column if not exists next_attempt_at timestamptz;
alter table public.content_commission add column if not exists last_error      text;

alter table public.content_commission drop constraint if exists content_commission_status_check;
alter table public.content_commission
  add constraint content_commission_status_check
    check (status in ('intake', 'assessing', 'angle_review', 'researching', 'research_review',
                      'synthesising', 'drafting', 'draft_failed', 'draft_review', 'publishing',
                      'published', 'abandoned'));
