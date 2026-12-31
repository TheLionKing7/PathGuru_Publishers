#!/usr/bin/env node
/**
 * GuruCMS Command Center worker daemon (Phase 1).
 *
 * Outbound HTTPS poll against the Render control plane. Never holds the
 * Supabase service role key. Designed to share the InstaBox Free VM with
 * musegraph-media-worker: MAX_CONCURRENCY defaults to 2 and this process
 * does not touch MuseGraph job directories or ports.
 *
 *   CC_CONTROL_PLANE_URL   default https://pathguru-publishers.onrender.com
 *   CC_WORKER_ID           default instabox-1
 *   CC_WORKER_SECRET       required
 *   CC_WORKER_RUNTIME      default instabox
 *   CC_MAX_CONCURRENCY     default 2
 *   CC_POLL_MS             default 5000
 */

import { createHmac } from 'node:crypto';
import os from 'node:os';

const BASE = String(process.env.CC_CONTROL_PLANE_URL || 'https://pathguru-publishers.onrender.com').replace(/\/$/, '');
const WORKER_ID = String(process.env.CC_WORKER_ID || 'instabox-1').trim();
const SECRET = String(process.env.CC_WORKER_SECRET || '').trim();
const RUNTIME = String(process.env.CC_WORKER_RUNTIME || 'instabox').trim();
const MAX_CONCURRENCY = Math.min(8, Math.max(1, parseInt(process.env.CC_MAX_CONCURRENCY || process.env.MAX_CONCURRENCY || '2', 10) || 2));
const POLL_MS = Math.max(2000, parseInt(process.env.CC_POLL_MS || '5000', 10) || 5000);
const HEARTBEAT_MS = 30_000;
const CAPABILITIES = String(process.env.CC_WORKER_CAPABILITIES || 'echo_smoke').split(',').map((s) => s.trim()).filter(Boolean);

if (!SECRET) {
  console.error('[cc-worker] CC_WORKER_SECRET is required');
  process.exit(1);
}

const active = new Map(); // taskId -> { started, heartbeat }

function sign(method, path, timestamp, body) {
  const payload = `${method.toUpperCase()}\n${path}\n${timestamp}\n${body ?? ''}`;
  return createHmac('sha256', SECRET).update(payload, 'utf8').digest('hex');
}

async function api(path, payload) {
  const body = JSON.stringify(payload ?? {});
  const timestamp = String(Math.floor(Date.now() / 1000));
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-worker-id': WORKER_ID,
      'x-timestamp': timestamp,
      'x-signature': sign('POST', path, timestamp, body),
    },
    body,
  });
  const text = await res.text();
  let json = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = { error: text.slice(0, 200) }; }
  return { status: res.status, json };
}

function parseInput(input) {
  if (input == null) return {};
  if (typeof input === 'string') {
    try { const v = JSON.parse(input); return v && typeof v === 'object' ? v : { instruction: input }; }
    catch { return { instruction: input }; }
  }
  return typeof input === 'object' ? input : {};
}

async function handleEchoSmoke(job) {
  const input = parseInput(job.input);
  return {
    ok: true,
    handler: 'echo_smoke',
    worker_id: WORKER_ID,
    host: os.hostname(),
    echo: input.echo ?? input.instruction ?? job.title ?? 'pong',
    at: new Date().toISOString(),
  };
}

const HANDLERS = {
  echo_smoke: handleEchoSmoke,
};

function handlerFor(job) {
  const input = parseInput(job.input);
  const action = input.action || job.type || 'echo_smoke';
  return HANDLERS[action] || HANDLERS[job.type] || null;
}

async function runJob(job) {
  const started = Date.now();
  const beat = setInterval(() => {
    api('/api/workers/heartbeat', { task_id: job.id, active_jobs: active.size }).catch(() => {});
  }, HEARTBEAT_MS);
  beat.unref?.();
  active.set(job.id, { started, beat });
  try {
    const handler = handlerFor(job);
    if (!handler) {
      await api('/api/workers/fail', { task_id: job.id, error: `no handler for ${job.type}`, permanent: true, duration_ms: Date.now() - started });
      return;
    }
    const output = await handler(job);
    await api('/api/workers/complete', { task_id: job.id, output, duration_ms: Date.now() - started });
    console.log(`[cc-worker] completed ${job.id} (${job.type || 'echo_smoke'}) in ${Date.now() - started}ms`);
  } catch (e) {
    await api('/api/workers/fail', { task_id: job.id, error: String(e.message || e), duration_ms: Date.now() - started }).catch(() => {});
    console.warn(`[cc-worker] failed ${job.id}: ${e.message}`);
  } finally {
    clearInterval(beat);
    active.delete(job.id);
  }
}

async function tick() {
  if (active.size >= MAX_CONCURRENCY) return;
  const slots = MAX_CONCURRENCY - active.size;
  const { status, json } = await api('/api/workers/claim', {
    runtime: RUNTIME,
    capabilities: CAPABILITIES,
    limit: slots,
    max_concurrency: MAX_CONCURRENCY,
  });
  if (status === 503) {
    console.warn(`[cc-worker] control plane not ready: ${json.error || status}`);
    return;
  }
  if (status !== 200) {
    console.warn(`[cc-worker] claim ${status}: ${json.error || 'error'}`);
    return;
  }
  for (const job of json.jobs || []) {
    runJob(job).catch((e) => console.warn('[cc-worker] run error:', e.message));
  }
}

console.log(`[cc-worker] ${WORKER_ID} → ${BASE} runtime=${RUNTIME} concurrency=${MAX_CONCURRENCY} caps=${CAPABILITIES.join(',')}`);
setInterval(() => {
  api('/api/workers/heartbeat', { active_jobs: active.size }).catch(() => {});
}, HEARTBEAT_MS).unref?.();

async function loop() {
  for (;;) {
    try { await tick(); }
    catch (e) { console.warn('[cc-worker] poll error:', e.message); }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

loop();
