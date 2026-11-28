-- ═══════════════════════════════════════════════════════════════════════════
-- 0045_agent_job_runner.sql
--
-- One handoff bus for agent-to-agent work. Until now a handoff was a `tasks`
-- row with status 'pending' that no worker ever consumed; task hygiene then
-- cancelled it after 30 minutes. backend/skills/jobRunner.js now claims these
-- rows atomically, runs the target agent, retries with exponential backoff and
-- parks exhausted work as 'dead_letter' (with a Slack ops alert).
--
--   runnable        boolean  -- true = the job runner owns this row. Only the
--                               handoff paths set it; approvals, Boss to-dos and
--                               evaluation records stay false and are never run.
--   attempts        int      -- claims so far (incremented by the claim)
--   max_attempts    int      -- dead-letter after this many failed attempts
--   next_attempt_at tstz     -- backoff: not claimable before this time
--   claimed_at      tstz     -- when the current attempt was claimed
--   heartbeat_at    tstz     -- refreshed while the agent works; stale = abandoned
--   claimed_by      text     -- worker id (hostname:pid) for debugging
--
-- Status vocabulary gains 'dead_letter' (tasks.status has no CHECK constraint).
--
-- ── EXISTING ROWS ────────────────────────────────────────────────────────────
-- Additive only. runnable defaults to false, so no existing row becomes
-- claimable. No row is rewritten.
--
-- ── RE-RUN SAFE ──────────────────────────────────────────────────────────────
-- Yes: add column if not exists, create index if not exists, create or replace.
--
-- Rollback (see /workspace/db-backups/rollback-0045-0047.sql):
--   drop function if exists public.claim_agent_jobs(text, int);
--   drop function if exists public.reap_stale_agent_jobs(int);
--   drop index if exists public.tasks_runnable_claim_idx;
--   alter table public.tasks drop column if exists runnable, ... ;
-- ═══════════════════════════════════════════════════════════════════════════

alter table public.tasks add column if not exists runnable        boolean not null default false;
alter table public.tasks add column if not exists attempts        integer not null default 0;
alter table public.tasks add column if not exists max_attempts    integer not null default 5;
alter table public.tasks add column if not exists next_attempt_at timestamptz;
alter table public.tasks add column if not exists claimed_at      timestamptz;
alter table public.tasks add column if not exists heartbeat_at    timestamptz;
alter table public.tasks add column if not exists claimed_by      text;

create index if not exists tasks_runnable_claim_idx
  on public.tasks (status, next_attempt_at, created_at)
  where runnable;

-- Atomic claim: FOR UPDATE SKIP LOCKED so two workers (e.g. old + new process
-- during a Render deploy) can never claim the same row.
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
        and (c.next_attempt_at is null or c.next_attempt_at <= now())
        and (c.due_at is null or c.due_at <= now())
      order by c.priority asc nulls last, c.created_at asc  -- 1 = critical (console convention)
      limit greatest(1, least(p_limit, 10))
      for update skip locked
   )
  returning t.*;
$$;

-- Abandoned claims (process died mid-run: deploy, restart, OOM). A row whose
-- heartbeat is older than p_stale_seconds goes back to 'pending' (claimable
-- now) or, when its attempts are used up, to 'dead_letter'. Returns the rows
-- it touched so the caller can alert on dead letters.
create or replace function public.reap_stale_agent_jobs(p_stale_seconds int default 600)
returns table (id uuid, title text, agent_id text, status text, attempts int)
language sql
set search_path = ''
as $$
  update public.tasks t
     set status          = case when t.attempts >= t.max_attempts then 'dead_letter' else 'pending' end,
         next_attempt_at = case when t.attempts >= t.max_attempts then null else now() end,
         error           = 'abandoned while claimed (stale heartbeat)',
         completed_at    = case when t.attempts >= t.max_attempts then now() else t.completed_at end,
         claimed_at      = null,
         claimed_by      = null,
         updated_at      = now()
   where t.runnable
     and t.status = 'in_progress'
     and coalesce(t.heartbeat_at, t.claimed_at, t.started_at, t.created_at)
         < now() - make_interval(secs => greatest(p_stale_seconds, 60))
  returning t.id, t.title, t.agent_id, t.status, t.attempts;
$$;

revoke execute on function public.claim_agent_jobs(text, int)   from public, anon, authenticated;
revoke execute on function public.reap_stale_agent_jobs(int)    from public, anon, authenticated;
grant  execute on function public.claim_agent_jobs(text, int)   to service_role;
grant  execute on function public.reap_stale_agent_jobs(int)    to service_role;
