-- 0053_marketer_followups.sql
-- Marketer: follow-up sequencing (days 3 / 7 / 14), prospect import + manual proposal logging,
-- hard-bounce suppression, per-sector campaigns.
--
-- Purely additive and idempotent (safe to re-run). Nothing here sends mail or changes existing rows'
-- behaviour: until this is applied the new code paths skip themselves ("apply migration 0053").
-- Apply order: THIS MIGRATION FIRST, then deploy the code. See the PR description.

-- ── marketer_prospect: first-touch anchor, sequence state, bounce stamp, import batch ────────
alter table public.marketer_prospect
  add column if not exists first_touch_at       timestamptz,   -- anchor for follow-up days; null = use sent_at
  add column if not exists first_touch_source   text,          -- 'marketer' (we sent it) | 'manual' (Tosin sent it by hand)
  add column if not exists first_touch_mailbox  text,          -- mailbox a manual proposal went from
  add column if not exists sequence_status      text,          -- null/'active' | 'stopped' | 'completed'
  add column if not exists sequence_stop_reason text,          -- replied | declined | unsubscribed | bounced | won | lost | booked | rejected
  add column if not exists bounced_at           timestamptz,
  add column if not exists import_batch         text;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'marketer_prospect_first_touch_source_chk') then
    alter table public.marketer_prospect add constraint marketer_prospect_first_touch_source_chk
      check (first_touch_source is null or first_touch_source in ('marketer','manual'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'marketer_prospect_sequence_status_chk') then
    alter table public.marketer_prospect add constraint marketer_prospect_sequence_status_chk
      check (sequence_status is null or sequence_status in ('active','stopped','completed'));
  end if;
end $$;

create index if not exists marketer_prospect_sequence_idx
  on public.marketer_prospect (status, sequence_status) where status = 'sent';
create index if not exists marketer_prospect_contact_email_idx
  on public.marketer_prospect (lower(contact_email));

-- ── marketer_followup: one row per prospect per step ─────────────────────────────────────────
create table if not exists public.marketer_followup (
  id                  uuid primary key default gen_random_uuid(),
  prospect_id         uuid not null references public.marketer_prospect(id) on delete cascade,
  step                int  not null check (step >= 1),
  due_day             int,                                   -- days after the first touch (3, 7, 14)
  due_at              timestamptz,
  status              text not null default 'drafted'
                      check (status in ('drafted','approved','redraft','sent','skipped','cancelled')),
  skip_reason         text,
  draft_subject       text,
  draft_body          text,
  drafted_at          timestamptz,
  approval_task_id    uuid,
  approved_at         timestamptz,
  auto_approved       boolean not null default false,
  draft_rejections    int not null default 0,
  boss_feedback       text,
  send_claimed_at     timestamptz,
  send_attempts       int not null default 0,
  next_attempt_at     timestamptz,
  last_error          text,
  sent_at             timestamptz,
  provider_message_id text,
  threaded            boolean,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (prospect_id, step)
);
alter table public.marketer_followup enable row level security;   -- service role only, like the other marketer tables
create index if not exists marketer_followup_status_idx on public.marketer_followup (status, next_attempt_at);
create index if not exists marketer_followup_prospect_idx on public.marketer_followup (prospect_id);

-- ── editable config (defaults are also in code, so these rows are optional) ──────────────────
insert into public.marketer_config (key, value) values
('sequence', '{
  "enabled": true,
  "steps_days": [3, 7, 14],
  "auto_send_followups": false,
  "max_pending_followups": 20,
  "max_drafts_per_run": 15,
  "max_overdue_days": 21,
  "enrol_from": null
}'::jsonb),
('campaigns', '{
  "schools": {"sector_match": "school", "daily_cap": 10, "send_days": [1,2,3,4], "window_start_hour": 9, "window_end_hour": 11}
}'::jsonb)
on conflict (key) do nothing;
