/**
 * Run:  node backend/skills/jobRunner.test.mjs
 * Agent job bus: claim → run → complete / retry with backoff / dead-letter, plus
 * parent completion and the payload shape agents' execute() receives.
 */
import { makeFakeDb } from './_fakeSupabase.mjs';
import { runJobTick, runClaimedJob, buildExecutePayload, maybeCompleteParent, enqueueAgentJob } from './jobRunner.js';
import { computeBackoffMs, isRateLimitError, PermanentJobError } from './retryPolicy.js';

let pass = 0, fail = 0;
const t = (name, cond) => { cond ? (pass++, console.log('  PASS', name)) : (fail++, console.log('  FAIL', name)); };

const WORKER = 'test:1';
// JS model of public.claim_agent_jobs / reap_stale_agent_jobs
const rpc = {
  claim_agent_jobs: ({ p_worker, p_limit }, db) => {
    const now = new Date().toISOString();
    const rows = db.tables.tasks
      .filter((r) => r.runnable && r.status === 'pending' && (!r.next_attempt_at || r.next_attempt_at <= now))
      .sort((a, b) => (a.priority - b.priority) || (a.created_at < b.created_at ? -1 : 1))
      .slice(0, p_limit);
    rows.forEach((r) => Object.assign(r, { status: 'in_progress', attempts: (r.attempts || 0) + 1, claimed_by: p_worker, claimed_at: now, heartbeat_at: now }));
    return rows.map((r) => ({ ...r }));
  },
  reap_stale_agent_jobs: () => [],
};
const noAlert = async () => {};

function job(over = {}) {
  return { id: `t${Math.random().toString(36).slice(2, 8)}`, title: 'Job', agent_id: 'atlas', status: 'pending', runnable: true,
    attempts: 0, max_attempts: 5, priority: 3, created_at: new Date().toISOString(), input: {}, ...over };
}

console.log('— retry policy —');
t('backoff grows exponentially', computeBackoffMs(1, { baseMs: 1000, jitter: false }) === 1000 && computeBackoffMs(3, { baseMs: 1000, jitter: false }) === 4000);
t('backoff capped', computeBackoffMs(20, { baseMs: 1000, capMs: 5000, jitter: false }) === 5000);
t('retry-after honoured', computeBackoffMs(1, { baseMs: 1000, retryAfterMs: 30000, jitter: false }) === 30000);
t('429 status is rate limit', isRateLimitError({ status: 429, message: 'x' }));
t('Groq TPM message is rate limit', isRateLimitError(new Error('Rate limit reached ... tokens per minute (TPM): Limit 8000')));
t('plain error is not rate limit', !isRateLimitError(new Error('boom')));

console.log('— payload —');
const p = buildExecutePayload({ id: 'x', title: 'T', description: 'D', type: 'intake_review', input: JSON.stringify({ action: 'intake_review', leadId: 'L' }) });
t('string input parsed + flattened', p.action === 'intake_review' && p.leadId === 'L' && p.id === 'x');
t('instruction falls back to description', p.instruction === 'D');

console.log('— success path —');
{
  const row = job({ agent_id: 'nova', input: { action: 'design_automation' } });
  const db = makeFakeDb({ tasks: [row], agents: [{ id: 'nova', status: 'idle' }] }, rpc);
  let got = null;
  const resolveAgent = async (id) => (id === 'nova' ? { execute: async (task) => { got = task; return { result: 'ok' }; } } : null);
  const s = await runJobTick({ db, resolveAgent, worker: WORKER, alert: noAlert, checkPaused: false });
  t('claimed one job', s.claimed === 1 && s.completed === 1);
  t('agent received flattened action', got?.action === 'design_automation');
  t('row completed with output', row.status === 'completed' && row.output?.result === 'ok');
  t('agent touched + back to idle', db.tables.agents[0].status === 'idle' && !!db.tables.agents[0].last_active_at);
  const again = await runJobTick({ db, resolveAgent, worker: WORKER, alert: noAlert, checkPaused: false });
  t('completed job is not claimed twice', again.claimed === 0);
}

console.log('— retry with backoff —');
{
  const row = job();
  const db = makeFakeDb({ tasks: [row], agents: [{ id: 'atlas' }] }, rpc);
  const resolveAgent = async () => ({ execute: async () => { const e = new Error('Groq 429 rate limit'); e.status = 429; throw e; } });
  const s = await runJobTick({ db, resolveAgent, worker: WORKER, alert: noAlert, checkPaused: false, opts: { baseMs: 60000 } });
  t('failed attempt is retried, not lost', s.retried === 1 && row.status === 'pending');
  t('next_attempt_at is in the future', row.next_attempt_at > new Date().toISOString());
  t('claim released', row.claimed_by === null);
  const s2 = await runJobTick({ db, resolveAgent, worker: WORKER, alert: noAlert, checkPaused: false });
  t('not claimable before next_attempt_at', s2.claimed === 0);
}

console.log('— dead letter —');
{
  const row = job({ attempts: 4, max_attempts: 5 });
  const db = makeFakeDb({ tasks: [row], agents: [] }, rpc);
  const alerts = [];
  const alert = async (r, reason) => { alerts.push({ r, reason }); };
  const resolveAgent = async () => ({ execute: async () => { throw new Error('still broken'); } });
  const s = await runJobTick({ db, resolveAgent, worker: WORKER, alert, checkPaused: false });
  t('5th failure dead-letters', s.deadLettered === 1 && row.status === 'dead_letter');
  t('dead letter alerts ops once', alerts.length === 1 && /still broken/.test(alerts[0].reason));

  const row2 = job({ agent_id: 'ghost' });
  const db2 = makeFakeDb({ tasks: [row2], agents: [] }, rpc);
  const alerts2 = [];
  await runJobTick({ db: db2, resolveAgent: async () => null, worker: WORKER, alert: async (r, m) => alerts2.push(m), checkPaused: false });
  t('unknown agent dead-letters immediately (permanent)', row2.status === 'dead_letter' && row2.attempts === 1 && alerts2.length === 1);

  const row3 = job({ agent_id: 'nexus' });
  const db3 = makeFakeDb({ tasks: [row3], agents: [] }, rpc);
  await runJobTick({ db: db3, resolveAgent: async () => ({ execute: async () => ({ type: 'unknown_action', action: 'zzz' }) }), worker: WORKER, alert: noAlert, checkPaused: false });
  t('unknown_action result is permanent', row3.status === 'dead_letter');
}

console.log('— stale worker cannot overwrite a re-claimed row —');
{
  const row = job({ status: 'in_progress', attempts: 1, claimed_by: 'other:2' });
  const db = makeFakeDb({ tasks: [row], agents: [] }, rpc);
  await runClaimedJob(row, { db, worker: WORKER, alert: noAlert, resolveAgent: async () => ({ execute: async () => ({ ok: 1 }) }) });
  t('update guarded by claimed_by', row.status === 'in_progress');
}

console.log('— parent completion —');
{
  const parent = { id: 'P', status: 'in_progress', runnable: false };
  const db = makeFakeDb({ tasks: [parent, { id: 'c1', parent_task_id: 'P', status: 'completed' }, { id: 'c2', parent_task_id: 'P', status: 'pending' }] }, rpc);
  t('parent stays open while a child is pending', (await maybeCompleteParent('P', { db })) === false && parent.status === 'in_progress');
  db.tables.tasks[2].status = 'dead_letter';
  t('parent completes when all children terminal', (await maybeCompleteParent('P', { db })) === true && parent.status === 'completed');
}

console.log('— runtime isolation —');
{
  const renderJob = job({ id: 'render-1', target_runtime: 'render' });
  const boxJob = job({ id: 'box-1', target_runtime: 'instabox', agent_id: 'nexus' });
  const mixedRpc = {
    ...rpc,
    claim_agent_jobs: ({ p_worker, p_limit }, db) => {
      const now = new Date().toISOString();
      const rows = db.tables.tasks.filter((r) => r.runnable && r.status === 'pending').slice(0, p_limit);
      rows.forEach((r) => Object.assign(r, { status: 'in_progress', attempts: (r.attempts || 0) + 1, claimed_by: p_worker, claimed_at: now, heartbeat_at: now }));
      return rows.map((r) => ({ ...r }));
    },
  };
  const db = makeFakeDb({ tasks: [boxJob, renderJob], agents: [{ id: 'atlas' }, { id: 'nexus' }] }, mixedRpc);
  let ran = [];
  const resolveAgent = async (id) => ({ execute: async () => { ran.push(id); return { ok: 1 }; } });
  const s = await runJobTick({ db, resolveAgent, worker: WORKER, alert: noAlert, checkPaused: false, opts: { batch: 2 } });
  t('Render runner does not execute instabox jobs', !ran.includes('nexus') && boxJob.status === 'pending');
  t('Render runner still executes render jobs', s.completed === 1 && renderJob.status === 'completed');
}

console.log('— enqueue —');
{
  const db = makeFakeDb({ tasks: [] }, rpc);
  const id = await enqueueAgentJob({ agentId: 'Orion', title: 'Research X', input: { action: 'research' }, db, kick: false });
  const row = db.tables.tasks[0];
  t('alias orion → researcher, runnable pending', id && row.agent_id === 'researcher' && row.runnable === true && row.status === 'pending');
  const bad = await enqueueAgentJob({ agentId: 'nobody', title: 'x', db, kick: false });
  t('unknown agent is refused at enqueue', bad === null && db.tables.tasks.length === 1);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
