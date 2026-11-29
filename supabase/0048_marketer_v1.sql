-- 0048 — Marketer v1: prospect store, suppression list, Tavily budget log, ICP config.
-- Additive only. Service role only (RLS on, no policies). Rollback:
-- /workspace/db-backups/rollback-0045-0048.sql (section 0048).

-- The Marketer is a runnable agent on the job bus (tasks.agent_id FK → agents).
insert into public.agents (id, display_name, role, status)
values ('marketer', 'Marketer', 'Client Acquisition (prospecting + outreach drafts)', 'idle')
on conflict (id) do nothing;

-- ICP + limits as editable config (one row per key).
create table if not exists public.marketer_config (
  key        text primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.marketer_config enable row level security;

insert into public.marketer_config (key, value) values
('icp', '{
  "version": "tosin-2026-11-28",
  "offer": "Free diagnostic session (FrictionIQ) then a 14-day automation sprint",
  "markets": [
    {"id": "ng", "label": "Nigeria", "cities": ["Lagos", "Abuja"], "weight": 4},
    {"id": "uk", "label": "UK (African-diaspora-led limited companies)", "cities": ["London", "Manchester", "Birmingham"], "weight": 1},
    {"id": "us", "label": "US (African-diaspora-led firms)", "cities": ["Houston", "Atlanta", "New York", "Washington DC"], "weight": 1}
  ],
  "sectors": ["real estate", "logistics", "trade and distribution", "private clinics", "professional services", "hospitality services", "schools (especially high schools)", "manufacturing"],
  "company_size_employees": {"min": 10, "max": 100},
  "decision_makers": ["Founder", "Managing Director", "CEO", "Principal / Proprietor (schools)", "Head of Operations", "Head of Sales"],
  "buying_signals": ["contact is WhatsApp/Instagram-only", "hiring customer support or sales admin", "manual booking/enquiry forms", "slow or no online booking"],
  "channels": ["email_role_based_business_address", "inbound_content", "aria_chat"],
  "research_page": "https://cursor.com/canvas/store-9a18ca55-302e-445f-9285-011657a13086/43a9a912-3461-4b68-a8f2-7809b7c1d309"
}'::jsonb),
('limits', '{
  "go_live_at": null,
  "ramp_days": 14,
  "daily_cap_initial": 10,
  "daily_cap_after_ramp": 20,
  "tavily_daily_credits": 8,
  "max_new_prospects_per_run": 15,
  "max_enrich_per_run": 8,
  "max_pending_drafts": 20
}'::jsonb)
on conflict (key) do nothing;

create table if not exists public.marketer_prospect (
  id                  uuid primary key default gen_random_uuid(),
  domain              text not null unique,
  company_name        text,
  website             text,
  market              text,            -- ng | uk | us
  city                text,
  sector              text,
  contact_email       text,            -- role-based business address only (info@, enquiries@ …)
  contact_source_url  text,            -- public page the address was published on
  source_url          text,            -- search result that surfaced the company
  source_query        text,
  consent_basis       text,            -- lawful basis recorded per contact
  fit_score           integer check (fit_score between 0 and 5),
  fit_reasons         text,
  personalization     text,            -- one public, business-level observation for the opener
  evidence            jsonb not null default '{}'::jsonb,
  status              text not null default 'found'
                      check (status in ('found','qualified','drafted','approved','sent','replied','won','lost','disqualified')),
  lost_reason         text,
  draft_subject       text,
  draft_body          text,
  draft_rejections    integer not null default 0,
  boss_feedback       text,
  approval_task_id    uuid,
  drafted_at          timestamptz,
  approved_at         timestamptz,
  send_claimed_at     timestamptz,
  send_attempts       integer not null default 0,
  next_attempt_at     timestamptz,
  last_error          text,
  sent_at             timestamptz,
  provider_message_id text,
  replied_at          timestamptz,
  reply_inbound_id    uuid,
  reply_sentiment     text,
  lead_id             uuid,
  won_at              timestamptz,
  handoff_job_ids     jsonb,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
alter table public.marketer_prospect enable row level security;
create index if not exists marketer_prospect_status_idx on public.marketer_prospect (status, updated_at);
create index if not exists marketer_prospect_contact_idx on public.marketer_prospect (lower(contact_email));

-- Opt-outs and do-not-contact. value = an email address or a bare domain.
create table if not exists public.marketer_suppression (
  value      text primary key,
  kind       text not null check (kind in ('email','domain')),
  reason     text,
  source     text,
  created_at timestamptz not null default now()
);
alter table public.marketer_suppression enable row level security;

-- One row per Tavily search: daily credit budget + query rotation.
create table if not exists public.marketer_search_log (
  id         uuid primary key default gen_random_uuid(),
  run_date   date not null default (now() at time zone 'utc')::date,
  query      text not null,
  market     text,
  results    integer not null default 0,
  new_prospects integer not null default 0,
  created_at timestamptz not null default now()
);
alter table public.marketer_search_log enable row level security;
create index if not exists marketer_search_log_date_idx on public.marketer_search_log (run_date);

-- Outreach sends share the existing send log (and its 1-per-recipient-per-24h cap).
alter table public.outbound_send_log add column if not exists prospect_id uuid
  references public.marketer_prospect(id) on delete set null;
create index if not exists outbound_send_log_prospect_idx on public.outbound_send_log (prospect_id);
