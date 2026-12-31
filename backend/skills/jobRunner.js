/**
 * DigiFusion Intelligence Network — Agent Job Runner (the handoff bus)
 * =====================================================================
 * Every agent-to-agent handoff is a `tasks` row with runnable = true. This
 * runner is the one consumer of those rows:
 *
 *   claim      public.claim_agent_jobs() — UPDATE … FOR UPDATE SKIP LOCKED, so
 *              two processes (old + new during a Render deploy) never double-run
 *   run        target agent's execute(), with a heartbeat every 60 s
 *   retry      on failure: back to 'pending' with next_attempt_at = exponential
 *              backoff (rate limits honour the provider's retry-after)
 *   dead-letter after max_attempts (or a permanent error): status 'dead_letter'
 *              + Slack ops alert. Dead letters are never purged automatically.
 *   reap       public.reap_stale_agent_jobs() — claimed rows whose heartbeat went
 *              stale (process died) are requeued, or dead-lettered when spent
 *
 * Runs in-process every JOB_RUNNER_INTERVAL_MS (default 30 s) and on demand via
 * kickJobRunner() right after a handoff is enqueued, plus GET /api/cron/run-jobs
 * and every /api/queue/drain (the Worker's 5-minute cron) as safety nets.
 */

import os from 'node:os';
import { getSupabase } from '../supabaseClient.js';
import { computeBackoffMs, isRateLimitError, isPermanentError, PermanentJobError } from './retryPolicy.js';
import { normaliseAgentId } from './agentActivity.js';

export const JOB_DEFAULTS = Object.freeze({
  batch:        2,                 // jobs claimed per tick (Render free = 0.1 CPU, keep it small)
  baseMs:       60_000,            // first retry after ~1 min
  capMs:        60 * 60_000,       // never wait more than 1 h between attempts
  staleSeconds: 600,               // no heartbeat for 10 min = abandoned
  heartbeatMs:  60_000,
  timeoutMs:    10 * 60_000,       // one attempt may take at most 10 min
  maxAttempts:  5,
});

export const WORKER_ID = `${os.hostname()}:${process.pid}`;

const AGENT_MODULES = {
  nexus:       () => import('../agents/nexus.js'),
  atlas:       () => import('../agents/atlas.js'),
  nova:        () => import('../agents/nova.js'),
  aether:      () => import('../agents/aether.js'),
  pulse:       () => import('../agents/pulse.js'),
  synthesizer: () => import('../agents/synthesizer.js'),
  researcher:  () => import('../agents/researcher.js'),
  assistant:   () => import('../agents/assistant.js'),
  marketer:    () => import('../agents/marketer.js'),
};

export const RUNNABLE_AGENT_IDS = Object.freeze(Object.keys(AGENT_MODULES));

async function defaultResolveAgent(agentId) {
  const id = normaliseAgentId(agentId);
  const load = AGENT_MODULES[id];
  if (!load) return null;
  const mod = await load();
  return mod[id] || null;
}

function parseInput(input) {
  if (input == null) return {};
  if (typeof input === 'string') {
    try { const v = JSON.parse(input); return v && typeof v === 'object' ? v : { instruction: input }; }
    catch { return { instruction: input }; }
  }
  return typeof input === 'object' ? input : {};
}

/** The object an agent's execute() expects: row fields + input flattened on top. */
export function buildExecutePayload(row) {
  const input = parseInput(row.input);
  return {
    ...row,
    ...input,
    id:          row.id,
    title:       row.title,
    description: row.description,
    type:        row.type,
    input,
    instruction: input.instruction || row.description || row.title,
    _job:        { attempt: row.attempts, maxAttempts: row.max_attempts, parentTaskId: row.parent_task_id },
  };
}

/**
 * Enqueue a handoff. Returns the task id, or null (paused / no db / insert error).
 * This is the ONLY way agents should hand work to each other.
 */
export async function enqueueAgentJob({
  agentId, title, description = null, type = 'general', priority = 3, input = {},
  parentTaskId = null, createdBy = 'nexus', maxAttempts = JOB_DEFAULTS.maxAttempts,
  dueAt = null, db = getSupabase(), kick = true,
  targetRuntime = 'render', requiredCapabilities = [],
}) {
  if (!db) return null;
  const id = normaliseAgentId(agentId);
  if (!RUNNABLE_AGENT_IDS.includes(id)) {
    console.warn(`[JobRunner] refusing to enqueue for unknown agent "${agentId}"`);
    return null;
  }
  const row = {
    title:          String(title || 'Agent job').slice(0, 300),
    description,
    agent_id:       id,
    created_by:     normaliseAgentId(createdBy) || createdBy,
    parent_task_id: parentTaskId,
    status:         'pending',
    priority:       Math.min(5, Math.max(1, parseInt(priority, 10) || 3)),
    type,
    input:          parseInput(input),
    due_at:         dueAt,
    runnable:       true,
    max_attempts:   maxAttempts,
  };
  /* Columns exist only after 0054. Insert without them first if the live
     schema has not been migrated yet, so Render keeps enqueueing. */
  const withRuntime = {
    ...row,
    target_runtime: targetRuntime || 'render',
    required_capabilities: Array.isArray(requiredCapabilities) ? requiredCapabilities : [],
  };
  let { data, error } = await db.from('tasks').insert(withRuntime).select('id').single();
  if (error && /target_runtime|required_capabilities/i.test(error.message || '')) {
    ({ data, error } = await db.from('tasks').insert(row).select('id').single());
  }
  if (error) { console.error('[JobRunner] enqueue error:', error.message); return null; }
  if (kick && (targetRuntime || 'render') === 'render') kickJobRunner();
  return data?.id || null;
}

function isRenderRuntime(row) {
  const runtime = row?.target_runtime;
  return runtime == null || runtime === '' || runtime === 'render';
}

async function releaseForeignClaim(db, row, worker) {
  await db.from('tasks').update({
    status: 'pending', claimed_at: null, claimed_by: null, updated_at: new Date().toISOString(),
  }).eq('id', row.id).eq('claimed_by', worker);
}

async function alertDeadLetter(row, reason, db) {
  try {
    const { postSlackMessage, slackChannelFor, recordNotificationAttempt } = await import('./slackNotify.js');
    const channel = slackChannelFor('ops');
    const text = `:skull: *Agent job dead-lettered* — \`${row.title}\` (${row.agent_id}) after ${row.attempts}/${row.max_attempts ?? JOB_DEFAULTS.maxAttempts} attempt(s)\n` +
      `Reason: ${String(reason).slice(0, 400)}\nTask: \`${row.id}\` — requeue with POST /api/agents/jobs/${row.id}/retry`;
    if (!channel) { console.warn('[JobRunner] dead letter but SLACK_OPS_CHANNEL unset:', text); return; }
    const res = await postSlackMessage({ channel, text });
    await recordNotificationAttempt({ db, channel: 'slack', target: channel, ok: res.ok, providerId: res.providerId, error: res.error });
  } catch (e) {
    console.warn('[JobRunner] dead-letter alert failed:', e.message);
  }
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`job timed out after ${Math.round(ms / 1000)}s`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

async function persistDocument(taskId, result) {
  if (!result?.document?.buffer) return result;
  try {
    const { persistAtlasDocument } = await import('../lib/atlasDeliverables.js');
    return { ...result, document: await persistAtlasDocument(taskId, result.document) };
  } catch (e) {
    const { filename, format } = result.document;
    console.warn('[JobRunner] document persist skipped:', e.message);
    return { ...result, document: { filename, format, hasDoc: true } };
  }
}

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'dead_letter']);

/** A Nexus plan parent is done once every child job is terminal. */
export async function maybeCompleteParent(parentId, { db = getSupabase() } = {}) {
  if (!db || !parentId) return false;
  const { data: children } = await db.from('tasks').select('status').eq('parent_task_id', parentId);
  if (!children?.length || !children.every((c) => TERMINAL.has(c.status))) return false;
  const counts = children.reduce((acc, c) => { acc[c.status] = (acc[c.status] || 0) + 1; return acc; }, {});
  await db.from('tasks').update({
    status: counts.completed ? 'completed' : 'failed',
    output: { children: counts },
    completed_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }).eq('id', parentId).eq('status', 'in_progress');
  return true;
}

/** Run one claimed row to completion, retry or dead-letter. */
export async function runClaimedJob(row, {
  db = getSupabase(), resolveAgent = defaultResolveAgent, worker = WORKER_ID,
  opts = JOB_DEFAULTS, alert = alertDeadLetter, now = () => Date.now(),
} = {}) {
  const o = { ...JOB_DEFAULTS, ...opts };
  const agentId = normaliseAgentId(row.agent_id);
  const maxAttempts = row.max_attempts ?? o.maxAttempts;
  const nowIso = () => new Date(now()).toISOString();

  let heartbeat = null;
  try {
    const agent = await resolveAgent(agentId);
    if (!agent || typeof agent.execute !== 'function') {
      throw new PermanentJobError(`no executable agent registered for "${row.agent_id}"`);
    }

    await db.from('agents').update({ status: 'busy', current_task_id: row.id, last_active_at: nowIso() }).eq('id', agentId);
    heartbeat = setInterval(() => {
      db.from('tasks').update({ heartbeat_at: nowIso() }).eq('id', row.id).eq('claimed_by', worker)
        .then(() => {}, () => {});
    }, o.heartbeatMs);
    heartbeat.unref?.();

    const payload = buildExecutePayload(row);
    // Ops-room turns run AS this agent (its persona, its job row) but through the
    // ops-room module, so every agent can take part without its own handler.
    const work = String(payload.action || '').startsWith('ops_room_')
      ? import('./opsRoom/opsRoom.js').then((m) => m.executeOpsJob({ agentId, payload, db }))
      : Promise.resolve(agent.execute(payload));
    let result = await withTimeout(work, o.timeoutMs);
    if (result && result.type === 'unknown_action') {
      throw new PermanentJobError(result.error || `unknown action: ${result.action}`);
    }
    result = await persistDocument(row.id, result);

    await db.from('tasks').update({
      status:       'completed',
      output:       result ?? {},
      error:        null,
      completed_at: nowIso(),
      heartbeat_at: nowIso(),
      updated_at:   nowIso(),
    }).eq('id', row.id).eq('claimed_by', worker);
    if (row.parent_task_id) await maybeCompleteParent(row.parent_task_id, { db }).catch(() => {});
    return { id: row.id, agent: agentId, outcome: 'completed' };
  } catch (e) {
    const message = String(e?.message || e).slice(0, 1000);
    const attempts = row.attempts || 1;
    const dead = isPermanentError(e) || attempts >= maxAttempts;
    if (dead) {
      await db.from('tasks').update({
        status: 'dead_letter', error: message, completed_at: nowIso(), next_attempt_at: null, updated_at: nowIso(),
      }).eq('id', row.id).eq('claimed_by', worker);
      console.error(`[JobRunner] DEAD LETTER ${row.id} (${agentId}) "${row.title}": ${message}`);
      await alert({ ...row, attempts, max_attempts: maxAttempts }, message, db);
      if (row.parent_task_id) await maybeCompleteParent(row.parent_task_id, { db }).catch(() => {});
      return { id: row.id, agent: agentId, outcome: 'dead_letter', error: message };
    }
    const delay = computeBackoffMs(attempts, {
      baseMs: o.baseMs, capMs: o.capMs,
      retryAfterMs: isRateLimitError(e) ? (e.retryAfterMs ?? 2 * o.baseMs) : null,
    });
    const nextAt = new Date(now() + delay).toISOString();
    await db.from('tasks').update({
      status: 'pending', error: `attempt ${attempts}/${maxAttempts}: ${message}`,
      next_attempt_at: nextAt, claimed_at: null, claimed_by: null, updated_at: nowIso(),
    }).eq('id', row.id).eq('claimed_by', worker);
    console.warn(`[JobRunner] retry ${row.id} (${agentId}) in ${Math.round(delay / 1000)}s — ${message.slice(0, 160)}`);
    return { id: row.id, agent: agentId, outcome: 'retry', nextAttemptAt: nextAt, error: message };
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    await db.from('agents').update({ status: 'idle', current_task_id: null, last_active_at: nowIso() })
      .eq('id', agentId).eq('current_task_id', row.id).then(() => {}, () => {});
  }
}

/** One pass: reap stale claims, claim a batch, run each. */
export async function runJobTick({
  db = getSupabase(), resolveAgent = defaultResolveAgent, worker = WORKER_ID,
  opts = {}, alert = alertDeadLetter, checkPaused = true,
} = {}) {
  const o = { ...JOB_DEFAULTS, ...opts };
  const summary = { claimed: 0, completed: 0, retried: 0, deadLettered: 0, reaped: 0, reapedDead: 0, paused: false, results: [] };
  if (!db) return { ...summary, error: 'no_db' };

  if (checkPaused) {
    const { isPaused } = await import('./systemFlags.js');
    if (await isPaused({ db })) return { ...summary, paused: true };
  }

  const { data: reaped, error: reapErr } = await db.rpc('reap_stale_agent_jobs', { p_stale_seconds: o.staleSeconds });
  if (reapErr) console.warn('[JobRunner] reap error:', reapErr.message);
  for (const r of reaped || []) {
    if (r.status === 'dead_letter') {
      summary.reapedDead++;
      await alert({ ...r, max_attempts: r.attempts }, 'abandoned while claimed (stale heartbeat) with no attempts left', db);
    } else summary.reaped++;
  }

  const { data: claimed, error } = await db.rpc('claim_agent_jobs', { p_worker: worker, p_limit: o.batch });
  if (error) { console.warn('[JobRunner] claim error:', error.message); return { ...summary, error: error.message }; }

  for (const row of claimed || []) {
    if (!isRenderRuntime(row)) {
      console.warn(`[JobRunner] refusing ${row.target_runtime} job ${row.id} — Render only claims target_runtime=render`);
      await releaseForeignClaim(db, row, worker);
      continue;
    }
    summary.claimed++;
    const r = await runClaimedJob(row, { db, resolveAgent, worker, opts: o, alert });
    summary.results.push(r);
    if (r.outcome === 'completed') summary.completed++;
    else if (r.outcome === 'retry') summary.retried++;
    else if (r.outcome === 'dead_letter') summary.deadLettered++;
  }
  return summary;
}

/** Requeue a dead-lettered (or failed) job by hand. */
export async function retryJob(id, { db = getSupabase() } = {}) {
  if (!db) return { ok: false, error: 'no_db' };
  const { data, error } = await db.from('tasks').update({
    status: 'pending', attempts: 0, next_attempt_at: null, claimed_at: null, claimed_by: null,
    error: null, completed_at: null, runnable: true, updated_at: new Date().toISOString(),
  }).eq('id', id).in('status', ['dead_letter', 'failed']).select('id, title, agent_id');
  if (error) return { ok: false, error: error.message };
  if (!data?.length) return { ok: false, error: 'job not found or not in dead_letter/failed' };
  kickJobRunner();
  return { ok: true, job: data[0] };
}

/** Bus health for Pulse / the console. */
export async function getJobBusStats({ db = getSupabase() } = {}) {
  if (!db) return null;
  const { data } = await db.from('tasks').select('status').eq('runnable', true).in('status', ['pending', 'in_progress', 'dead_letter']);
  const stats = { pending: 0, in_progress: 0, dead_letter: 0 };
  for (const r of data || []) stats[r.status] = (stats[r.status] || 0) + 1;
  return stats;
}

// ── In-process scheduler ─────────────────────────────────────────────────────
let _timer = null;
let _running = false;
let _kickTimer = null;

export async function tickOnce(args = {}) {
  if (_running) return { skipped: 'tick already running' };
  _running = true;
  try { return await runJobTick(args); }
  catch (e) { console.warn('[JobRunner] tick error:', e.message); return { error: e.message }; }
  finally { _running = false; }
}

export function startJobRunner({ intervalMs = parseInt(process.env.JOB_RUNNER_INTERVAL_MS || '30000', 10) } = {}) {
  if (_timer || process.env.JOB_RUNNER_DISABLED === '1') return false;
  _timer = setInterval(() => { tickOnce().catch(() => {}); }, Math.max(5000, intervalMs));
  _timer.unref?.();
  console.log(`[JobRunner] started — worker ${WORKER_ID}, every ${Math.round(intervalMs / 1000)}s`);
  return true;
}

/** Run a tick ~1 s from now (debounced). No-op unless the runner was started. */
export function kickJobRunner() {
  if (!_timer || _kickTimer) return;
  _kickTimer = setTimeout(() => { _kickTimer = null; tickOnce().catch(() => {}); }, 1000);
  _kickTimer.unref?.();
}

export function stopJobRunner() {
  if (_timer) clearInterval(_timer);
  if (_kickTimer) clearTimeout(_kickTimer);
  _timer = null; _kickTimer = null;
}
