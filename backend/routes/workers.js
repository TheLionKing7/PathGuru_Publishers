/**
 * Worker bridge API — outbound-polling InstaBox (and later local_pc) daemons.
 *
 *   POST /api/workers/claim
 *   POST /api/workers/heartbeat
 *   POST /api/workers/complete
 *   POST /api/workers/fail
 *
 * Authenticated with per-worker HMAC. Degrades to 503 until 0054 is applied.
 * Workers never receive the Supabase service role key.
 */

import { json } from '../http/helpers.js';
import { verifyWorkerRequest, sha256Hex, workerSecretsFromEnv } from '../http/workerAuth.js';
import { getSupabase } from '../supabaseClient.js';
import { computeBackoffMs, isPermanentError } from '../skills/retryPolicy.js';
import { JOB_DEFAULTS } from '../skills/jobRunner.js';

const WORKER_PATHS = new Set([
  '/api/workers/claim',
  '/api/workers/heartbeat',
  '/api/workers/complete',
  '/api/workers/fail',
]);

export function isWorkerPath(path) {
  return WORKER_PATHS.has(path);
}

function missingRelation(error) {
  const msg = String(error?.message || error || '');
  return /does not exist|schema cache|Could not find the (table|function)|claim_command_jobs/i.test(msg);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  let body = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
  return { raw, body };
}

function headerMap(req) {
  const h = req.headers || {};
  return {
    'x-worker-id': h['x-worker-id'],
    'x-timestamp': h['x-timestamp'],
    'x-signature': h['x-signature'],
  };
}

async function upsertWorker(db, { workerId, runtime, capabilities, maxConcurrency, env }) {
  const secrets = workerSecretsFromEnv(env);
  const secret = secrets[workerId];
  const now = new Date().toISOString();
  const row = {
    worker_id: workerId,
    display_name: workerId,
    runtime: runtime || 'instabox',
    capabilities: Array.isArray(capabilities) ? capabilities : [],
    token_hash: sha256Hex(secret),
    max_concurrency: Math.min(8, Math.max(1, Number(maxConcurrency) || 2)),
    status: 'online',
    last_heartbeat_at: now,
    updated_at: now,
  };
  const { error } = await db.from('cc_workers').upsert(row);
  if (error) throw error;
}

async function touchWorker(db, workerId, patch = {}) {
  const now = new Date().toISOString();
  await db.from('cc_workers').update({
    last_heartbeat_at: now,
    updated_at: now,
    status: 'online',
    ...patch,
  }).eq('worker_id', workerId);
}

async function writeRun(db, row) {
  const { error } = await db.from('cc_runs').insert(row);
  if (error) console.warn('[Workers] cc_runs insert skipped:', error.message);
}

async function alertDeadLetter(row, reason, db) {
  try {
    const { postSlackMessage, slackChannelFor, recordNotificationAttempt } = await import('../skills/slackNotify.js');
    const channel = slackChannelFor('ops');
    const text = `:skull: *Command Center job dead-lettered* — \`${row.title}\` (${row.agent_id}) after ${row.attempts}/${row.max_attempts ?? JOB_DEFAULTS.maxAttempts} attempt(s)\n` +
      `Reason: ${String(reason).slice(0, 400)}\nTask: \`${row.id}\``;
    if (!channel) { console.warn('[Workers] dead letter but SLACK_OPS_CHANNEL unset:', text); return; }
    const res = await postSlackMessage({ channel, text });
    await recordNotificationAttempt({ db, channel: 'slack', target: channel, ok: res.ok, providerId: res.providerId, error: res.error });
  } catch (e) {
    console.warn('[Workers] dead-letter alert failed:', e.message);
  }
}

export async function handleWorkerClaim({ db, workerId, body, env = process.env }) {
  const runtime = String(body.runtime || 'instabox');
  const capabilities = Array.isArray(body.capabilities) ? body.capabilities.map(String) : ['echo_smoke'];
  const limit = Math.min(5, Math.max(1, Number(body.limit) || Number(env.CC_MAX_CONCURRENCY) || 2));
  await upsertWorker(db, {
    workerId, runtime, capabilities,
    maxConcurrency: body.max_concurrency || env.CC_MAX_CONCURRENCY || 2,
    env,
  });
  const { data, error } = await db.rpc('claim_command_jobs', {
    p_worker: workerId,
    p_runtime: runtime,
    p_capabilities: capabilities,
    p_limit: limit,
  });
  if (error) throw error;
  const jobs = data || [];
  await touchWorker(db, workerId, { active_jobs: jobs.length, capabilities, runtime });
  for (const job of jobs) {
    await writeRun(db, {
      task_id: job.id,
      worker_id: workerId,
      agent_id: job.agent_id || 'worker',
      task_class: job.type || 'general',
      status: 'running',
      cost_mills: 0,
    });
  }
  return { ok: true, jobs, lease_seconds: JOB_DEFAULTS.staleSeconds };
}

export async function handleWorkerHeartbeat({ db, workerId, body }) {
  const taskId = body.task_id || body.taskId || null;
  const now = new Date().toISOString();
  const patch = {};
  if (Number.isFinite(Number(body.active_jobs))) patch.active_jobs = Number(body.active_jobs);
  await touchWorker(db, workerId, patch);
  if (taskId) {
    await db.from('tasks').update({ heartbeat_at: now, updated_at: now })
      .eq('id', taskId).eq('claimed_by', workerId).eq('status', 'in_progress');
  }
  return { ok: true, heartbeat_at: now };
}

export async function handleWorkerComplete({ db, workerId, body }) {
  const taskId = body.task_id || body.taskId;
  if (!taskId) return { ok: false, status: 400, error: 'task_id required' };
  const now = new Date().toISOString();
  const output = body.output ?? body.result ?? {};
  const { data: rows, error } = await db.from('tasks').update({
    status: 'completed',
    output,
    error: null,
    completed_at: now,
    heartbeat_at: now,
    updated_at: now,
  }).eq('id', taskId).eq('claimed_by', workerId).select('id, agent_id, type, title');
  if (error) throw error;
  if (!rows?.length) return { ok: false, status: 409, error: 'job not claimed by this worker' };
  await db.from('cc_runs').update({
    status: 'succeeded',
    duration_ms: body.duration_ms ?? null,
    artifact_urls: body.artifact_urls || [],
    qa_score: body.qa_score ?? null,
    provider: body.provider ?? null,
    model: body.model ?? null,
    tokens_in: body.tokens_in || 0,
    tokens_out: body.tokens_out || 0,
    cost_mills: 0,
    completed_at: now,
  }).eq('task_id', taskId).eq('worker_id', workerId).eq('status', 'running');
  await touchWorker(db, workerId, { active_jobs: 0 });
  return { ok: true, task_id: taskId };
}

export async function handleWorkerFail({ db, workerId, body, alert = alertDeadLetter }) {
  const taskId = body.task_id || body.taskId;
  if (!taskId) return { ok: false, status: 400, error: 'task_id required' };
  const message = String(body.error || body.reason || 'worker failed').slice(0, 1000);
  const { data: current } = await db.from('tasks').select('*').eq('id', taskId).eq('claimed_by', workerId).maybeSingle();
  if (!current) return { ok: false, status: 409, error: 'job not claimed by this worker' };
  const now = new Date().toISOString();
  const attempts = current.attempts || 1;
  const maxAttempts = current.max_attempts ?? JOB_DEFAULTS.maxAttempts;
  const dead = Boolean(body.permanent) || attempts >= maxAttempts || isPermanentError({ message, permanent: body.permanent });
  if (dead) {
    await db.from('tasks').update({
      status: 'dead_letter', error: message, completed_at: now, next_attempt_at: null, updated_at: now,
    }).eq('id', taskId).eq('claimed_by', workerId);
    await alert({ ...current, attempts, max_attempts: maxAttempts }, message, db);
  } else {
    const delay = computeBackoffMs(attempts, { baseMs: JOB_DEFAULTS.baseMs, capMs: JOB_DEFAULTS.capMs });
    await db.from('tasks').update({
      status: 'pending',
      error: `attempt ${attempts}/${maxAttempts}: ${message}`,
      next_attempt_at: new Date(Date.now() + delay).toISOString(),
      claimed_at: null,
      claimed_by: null,
      updated_at: now,
    }).eq('id', taskId).eq('claimed_by', workerId);
  }
  await db.from('cc_runs').update({
    status: 'failed', error: message, completed_at: now, duration_ms: body.duration_ms ?? null, cost_mills: 0,
  }).eq('task_id', taskId).eq('worker_id', workerId).eq('status', 'running');
  await touchWorker(db, workerId, { active_jobs: 0 });
  return { ok: true, task_id: taskId, outcome: dead ? 'dead_letter' : 'retry' };
}

/**
 * HTTP entry. Returns true when the path belongs to this module.
 */
export async function handleWorkerHttp(req, res, path, { db = getSupabase(), env = process.env } = {}) {
  if (!isWorkerPath(path)) return false;
  if (req.method !== 'POST') {
    json(res, { error: 'POST required' }, 405);
    return true;
  }
  const { raw, body } = await readJsonBody(req);
  const auth = verifyWorkerRequest({
    method: req.method, path, headers: headerMap(req), rawBody: raw, env,
  });
  if (!auth.ok) {
    json(res, { error: auth.error }, auth.status);
    return true;
  }
  if (!db) {
    json(res, { error: 'database unavailable', degraded: true }, 503);
    return true;
  }
  try {
    let result;
    if (path === '/api/workers/claim') result = await handleWorkerClaim({ db, workerId: auth.workerId, body, env });
    else if (path === '/api/workers/heartbeat') result = await handleWorkerHeartbeat({ db, workerId: auth.workerId, body });
    else if (path === '/api/workers/complete') result = await handleWorkerComplete({ db, workerId: auth.workerId, body });
    else result = await handleWorkerFail({ db, workerId: auth.workerId, body });
    const status = result.status && result.ok === false ? result.status : 200;
    json(res, result, status);
  } catch (e) {
    if (missingRelation(e)) {
      json(res, { error: 'command center migration 0054 is not applied', degraded: true }, 503);
      return true;
    }
    console.error('[Workers]', e.message);
    json(res, { error: e.message }, 500);
  }
  return true;
}
