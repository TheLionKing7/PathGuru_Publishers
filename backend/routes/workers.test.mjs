/**
 * Run:  node backend/routes/workers.test.mjs
 * Worker bridge: HMAC gate, claim isolation, complete/fail, 0054 degrade.
 */
import { makeFakeDb } from '../skills/_fakeSupabase.mjs';
import { signWorkerRequest } from '../http/workerAuth.js';
import {
  handleWorkerClaim, handleWorkerComplete, handleWorkerFail, handleWorkerHttp,
} from './workers.js';

let pass = 0, fail = 0;
const t = (name, cond) => { cond ? (pass++, console.log('  PASS', name)) : (fail++, console.log('  FAIL', name)); };

process.env.CC_WORKER_ID = 'instabox-1';
process.env.CC_WORKER_SECRET = 'worker-test-secret';

function job(over = {}) {
  return {
    id: over.id || 'job-1', title: 'echo', agent_id: 'nexus', status: 'pending', runnable: true,
    attempts: 0, max_attempts: 5, priority: 3, created_at: new Date().toISOString(),
    target_runtime: 'instabox', required_capabilities: ['echo_smoke'], type: 'echo_smoke',
    input: { action: 'echo_smoke', echo: 'hi' }, ...over,
  };
}

const rpc = {
  claim_command_jobs: ({ p_worker, p_runtime, p_capabilities, p_limit }, db) => {
    const now = new Date().toISOString();
    const rows = db.tables.tasks.filter((r) =>
      r.runnable && r.status === 'pending' && r.target_runtime === p_runtime
      && (r.required_capabilities || []).every((c) => (p_capabilities || []).includes(c))
    ).slice(0, p_limit);
    rows.forEach((r) => Object.assign(r, {
      status: 'in_progress', attempts: (r.attempts || 0) + 1, claimed_by: p_worker, claimed_at: now, heartbeat_at: now,
    }));
    return rows.map((r) => ({ ...r }));
  },
};

console.log('— claim isolation —');
{
  const instabox = job({ id: 'i1' });
  const render = job({ id: 'r1', target_runtime: 'render', required_capabilities: [] });
  const db = makeFakeDb({ tasks: [instabox, render], cc_workers: [], cc_runs: [] }, rpc);
  const claimed = await handleWorkerClaim({
    db, workerId: 'instabox-1', body: { runtime: 'instabox', capabilities: ['echo_smoke'], limit: 2 },
  });
  t('instabox worker claims only instabox jobs', claimed.jobs.length === 1 && claimed.jobs[0].id === 'i1');
  t('render job stays pending', render.status === 'pending');
  t('run ledger row opened', db.tables.cc_runs.length === 1 && db.tables.cc_runs[0].status === 'running');
}

console.log('— complete / fail —');
{
  const row = job({ id: 'c1', status: 'in_progress', claimed_by: 'instabox-1', attempts: 1 });
  const db = makeFakeDb({
    tasks: [row],
    cc_workers: [{ worker_id: 'instabox-1', active_jobs: 1 }],
    cc_runs: [{ task_id: 'c1', worker_id: 'instabox-1', status: 'running' }],
  }, rpc);
  const done = await handleWorkerComplete({ db, workerId: 'instabox-1', body: { task_id: 'c1', output: { ok: true } } });
  t('complete marks task completed', done.ok && row.status === 'completed' && row.output.ok === true);
  t('complete marks run succeeded', db.tables.cc_runs[0].status === 'succeeded');
}
{
  const row = job({ id: 'f1', status: 'in_progress', claimed_by: 'instabox-1', attempts: 1 });
  const db = makeFakeDb({
    tasks: [row],
    cc_workers: [{ worker_id: 'instabox-1' }],
    cc_runs: [{ task_id: 'f1', worker_id: 'instabox-1', status: 'running' }],
  }, rpc);
  const failed = await handleWorkerFail({ db, workerId: 'instabox-1', body: { task_id: 'f1', error: 'boom' }, alert: async () => {} });
  t('fail retries before max attempts', failed.outcome === 'retry' && row.status === 'pending');
}

console.log('— HTTP HMAC + degrade —');
{
  const chunks = [];
  const body = JSON.stringify({ runtime: 'instabox', capabilities: ['echo_smoke'] });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = signWorkerRequest({ secret: process.env.CC_WORKER_SECRET, method: 'POST', path: '/api/workers/claim', timestamp: ts, body });
  const req = {
    method: 'POST',
    headers: { 'x-worker-id': 'instabox-1', 'x-timestamp': ts, 'x-signature': sig },
    async *[Symbol.asyncIterator]() { yield Buffer.from(body); },
  };
  let status = 0, payload = null;
  const res = { writeHead: (c) => { status = c; }, end: (s) => { payload = JSON.parse(s); } };
  const db = makeFakeDb({ tasks: [job({ id: 'h1' })], cc_workers: [], cc_runs: [] }, rpc);
  await handleWorkerHttp(req, res, '/api/workers/claim', { db, env: process.env });
  t('signed claim returns 200', status === 200 && payload.ok && payload.jobs.length === 1);

  const badReq = {
    method: 'POST',
    headers: { 'x-worker-id': 'instabox-1', 'x-timestamp': ts, 'x-signature': 'ab'.repeat(32) },
    async *[Symbol.asyncIterator]() { yield Buffer.from(body); },
  };
  await handleWorkerHttp(badReq, res, '/api/workers/claim', { db, env: process.env });
  t('bad signature is 401', status === 401);
}

{
  const body = '{}';
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = signWorkerRequest({ secret: process.env.CC_WORKER_SECRET, method: 'POST', path: '/api/workers/claim', timestamp: ts, body });
  const req = {
    method: 'POST',
    headers: { 'x-worker-id': 'instabox-1', 'x-timestamp': ts, 'x-signature': sig },
    async *[Symbol.asyncIterator]() { yield Buffer.from(body); },
  };
  let status = 0, payload = null;
  const res = { writeHead: (c) => { status = c; }, end: (s) => { payload = JSON.parse(s); } };
  const db = makeFakeDb({ tasks: [] }, {
    claim_command_jobs: () => { throw new Error('Could not find the function public.claim_command_jobs'); },
  });
  db.from = (table) => {
    if (table === 'cc_workers') {
      return {
        upsert: async () => ({ error: { message: 'relation "cc_workers" does not exist' } }),
        update: () => ({ eq: async () => ({}) }),
      };
    }
    return makeFakeDb({ tasks: [] }).from(table);
  };
  await handleWorkerHttp(req, res, '/api/workers/claim', { db, env: process.env });
  t('missing 0054 degrades to 503', status === 503 && payload.degraded === true);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
