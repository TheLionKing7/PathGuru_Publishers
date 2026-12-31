-- ============================================================================
-- 0054_agent_command_center.sql
-- GuruCMS Agent Command Center — Phase 1: worker bridge, run ledger, free LLM
-- router quota state, coding-harness lesson store, and Archon registries.
--
-- DRAFT FOR OWNER REVIEW. Do not apply until Tosin signs off.
-- Purely additive and idempotent. Existing rows keep target_runtime = 'render'.
-- Code on master degrades to in-memory router state and no-ops worker/observability
-- paths until this file is applied.
--
-- Hardening (Nov 28 rules): RLS on, anon/authenticated revoked, functions use
-- set search_path = '', views use security_invoker = true.
-- ============================================================================

-- 1. Extend the existing public.tasks handoff bus (backwards-compatible)
alter table public.tasks
  add column if not exists target_runtime        text   not null default 'render',
  add column if not exists required_capabilities text[] not null default '{}';

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'tasks_target_runtime_chk') then
    alter table public.tasks add constraint tasks_target_runtime_chk
      check (target_runtime in ('render','instabox','local_pc','gpu_notebook'));
  end if;
end $$;

create index if not exists tasks_runtime_claim_idx
  on public.tasks (target_runtime, status, next_attempt_at, created_at)
  where runnable;

-- 2. Worker registry
create table if not exists public.cc_workers (
  worker_id         text primary key,
  display_name      text not null,
  runtime           text not null check (runtime in ('render','instabox','local_pc','gpu_notebook')),
  capabilities      text[] not null default '{}',
  token_hash        text not null, -- sha256(worker_secret); the secret itself never lands here
  max_concurrency   integer not null default 2 check (max_concurrency between 1 and 8),
  active_jobs       integer not null default 0,
  status            text not null default 'online' check (status in ('online','draining','suspended','offline')),
  last_heartbeat_at timestamptz not null default now(),
  metadata          jsonb not null default '{}'::jsonb,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

-- 3. Unified run ledger
create table if not exists public.cc_runs (
  id             uuid primary key default gen_random_uuid(),
  task_id        uuid references public.tasks(id) on delete set null,
  worker_id      text references public.cc_workers(worker_id) on delete set null,
  agent_id       text not null,
  task_class     text not null default 'general',
  provider       text,
  model          text,
  tokens_in      integer not null default 0,
  tokens_out     integer not null default 0,
  cost_mills     integer not null default 0, -- hard $0 cap enforced in the router
  duration_ms    integer,
  qa_score       numeric(4,3),
  artifact_urls  jsonb not null default '[]'::jsonb,
  status         text not null check (status in ('running','succeeded','failed','aborted_budget','qa_failed')),
  error          text,
  created_at     timestamptz not null default now(),
  completed_at   timestamptz
);

create index if not exists cc_runs_task_idx on public.cc_runs (task_id);
create index if not exists cc_runs_created_idx on public.cc_runs (created_at desc);

-- 4. Persistent free LLM router quota & cooldown state
create table if not exists public.cc_llm_quota_state (
  provider          text primary key,
  model_id          text not null,
  tier              text not null default 'free' check (tier in ('free','credit_default','paid_disabled')),
  rpm_limit         integer not null default 10,
  rpd_limit         integer not null default 100,
  tpd_limit         integer not null default 200000,
  rpd_used          integer not null default 0,
  tpd_used          integer not null default 0,
  window_date       date not null default (now() at time zone 'utc')::date,
  cooldown_until    timestamptz,
  cooldown_reason   text,
  consecutive_fails integer not null default 0,
  hard_spend_cap_mills integer not null default 0,
  updated_at        timestamptz not null default now()
);

-- Seed known Phase 1 providers. Re-runs leave existing counters alone.
insert into public.cc_llm_quota_state (provider, model_id, tier, rpm_limit, rpd_limit, tpd_limit, hard_spend_cap_mills)
values
  ('grok',       'grok-4.7',                 'credit_default', 60,  500,  500000, 0),
  ('openrouter', 'qwen/qwen3-8b:free',       'free',           20,   50,  200000, 0),
  ('gemini',     'gemini-3.5-flash',         'free',           15,  200,  200000, 0),
  ('groq',       'openai/gpt-oss-120b',      'free',           10,  100,  200000, 0),
  ('ollama',     'llama3.2',                 'free',           30, 1000, 1000000, 0)
on conflict (provider) do nothing;

-- 5. Coding harness memory (schema now; Phase 3 fills it)
create table if not exists public.cc_harness_lessons (
  id              uuid primary key default gen_random_uuid(),
  repo            text not null,
  failure_class   text not null,
  tags            text[] not null default '{}',
  symptom         text not null,
  root_cause      text not null,
  prevention_rule text not null,
  source_run_id   uuid references public.cc_runs(id) on delete set null,
  times_applied   integer not null default 0,
  active          boolean not null default true,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create index if not exists cc_harness_lessons_repo_idx
  on public.cc_harness_lessons (repo, active) where active;

-- 6. Archon datasets & LoRA model registry (schema now; Phase 4 fills it)
create table if not exists public.cc_archon_datasets (
  id              uuid primary key default gen_random_uuid(),
  name            text not null unique,
  source_systems  text[] not null default '{gurucms,sage7}',
  row_count       integer not null default 0,
  redaction_ok    boolean not null default false,
  storage_uri     text not null,
  created_at      timestamptz not null default now()
);

create table if not exists public.cc_archon_models (
  id              uuid primary key default gen_random_uuid(),
  name            text not null unique,
  base_model      text not null,
  dataset_id      uuid references public.cc_archon_datasets(id) on delete set null,
  platform        text not null check (platform in ('kaggle','colab','local')),
  adapter_uri     text not null,
  eval_metrics    jsonb not null default '{}'::jsonb,
  eval_passed     boolean not null default false,
  status          text not null default 'candidate' check (status in ('candidate','approved','active','retired')),
  approved_by     text,
  created_at      timestamptz not null default now()
);

-- 7. Render's in-process runner must never steal InstaBox jobs.
--    Same signature as 0045 so existing callers keep working after apply.
create or replace function public.claim_agent_jobs(p_worker text, p_limit int default 2)
returns setof public.tasks
language sql
set search_path = ''
as $$
  update public.tasks t
     set status       = 'in_progress',
         attempts     = t.attempts + 1,
         claimed_at   = now(),
         heartbeat_at = now(),
         claimed_by   = p_worker,
         started_at   = coalesce(t.started_at, now()),
         updated_at   = now()
   where t.id in (
     select c.id
       from public.tasks c
      where c.runnable
        and c.status = 'pending'
        and coalesce(c.target_runtime, 'render') = 'render'
        and (c.next_attempt_at is null or c.next_attempt_at <= now())
        and (c.due_at is null or c.due_at <= now())
      order by c.priority asc nulls last, c.created_at asc
      limit greatest(1, least(p_limit, 10))
      for update skip locked
   )
  returning t.*;
$$;

-- 8. Runtime-scoped atomic claim for remote workers
create or replace function public.claim_command_jobs(
  p_worker       text,
  p_runtime      text,
  p_capabilities text[] default '{}',
  p_limit        int    default 2
)
returns setof public.tasks
language sql
set search_path = ''
as $$
  update public.tasks t
     set status       = 'in_progress',
         attempts     = t.attempts + 1,
         claimed_at   = now(),
         heartbeat_at = now(),
         claimed_by   = p_worker,
         started_at   = coalesce(t.started_at, now()),
         updated_at   = now()
   where t.id in (
     select c.id
       from public.tasks c
      where c.runnable
        and c.status = 'pending'
        and c.target_runtime = p_runtime
        and c.required_capabilities <@ p_capabilities
        and (c.next_attempt_at is null or c.next_attempt_at <= now())
        and (c.due_at is null or c.due_at <= now())
      order by c.priority asc nulls last, c.created_at asc
      limit greatest(1, least(p_limit, 5))
      for update skip locked
   )
  returning t.*;
$$;

revoke execute on function public.claim_agent_jobs(text, int) from public, anon, authenticated;
grant  execute on function public.claim_agent_jobs(text, int) to service_role;
revoke execute on function public.claim_command_jobs(text, text, text[], int) from public, anon, authenticated;
grant  execute on function public.claim_command_jobs(text, text, text[], int) to service_role;

-- 9. RLS: service_role only (zero anon/public access)
do $$
declare tbl text;
begin
  foreach tbl in array array[
    'cc_workers','cc_runs','cc_llm_quota_state',
    'cc_harness_lessons','cc_archon_datasets','cc_archon_models'
  ] loop
    execute format('alter table public.%I enable row level security;', tbl);
    execute format('revoke all on public.%I from anon, authenticated;', tbl);
    execute format('drop policy if exists %I on public.%I;', tbl || '_service_all', tbl);
    execute format(
      'create policy %I on public.%I for all to service_role using (true) with check (true);',
      tbl || '_service_all', tbl
    );
  end loop;
end $$;

-- 10. Oversight view (security_invoker + explicit anon revoke)
create or replace view public.cc_command_overview
with (security_invoker = true) as
select
  (select count(*) from public.cc_workers where status = 'online' and last_heartbeat_at > now() - interval '3 minutes') as workers_online,
  (select count(*) from public.tasks where runnable and status = 'pending') as jobs_pending,
  (select count(*) from public.tasks where runnable and status = 'dead_letter') as jobs_dead_letter,
  (select count(*) from public.cc_runs where created_at > now() - interval '24 hours' and status = 'succeeded') as runs_24h_ok,
  (select count(*) from public.cc_runs where created_at > now() - interval '24 hours' and status <> 'succeeded') as runs_24h_err;

revoke all on public.cc_command_overview from anon, authenticated;
grant select on public.cc_command_overview to service_role;
