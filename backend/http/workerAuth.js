/**
 * Per-worker HMAC-SHA256 auth for /api/workers/*.
 *
 * Workers never hold SUPABASE_SERVICE_ROLE_KEY. Each request carries:
 *   X-Worker-Id, X-Timestamp (unix seconds, ±60s), X-Signature
 * Signature = HMAC-SHA256(secret, method + "\\n" + path + "\\n" + timestamp + "\\n" + body)
 *
 * Secrets live in CC_WORKER_SECRETS (JSON object of worker_id → secret) or
 * CC_WORKER_ID + CC_WORKER_SECRET. Missing config fails closed.
 */

import { createHmac, createHash, timingSafeEqual } from 'node:crypto';

export const WORKER_REPLAY_WINDOW_SEC = 60;

export function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

export function workerSecretsFromEnv(env = process.env) {
  const out = {};
  const raw = String(env.CC_WORKER_SECRETS || '').trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [id, secret] of Object.entries(parsed)) {
          if (id && secret) out[String(id)] = String(secret);
        }
      }
    } catch {
      /* malformed JSON is treated as no secrets — fail closed below */
    }
  }
  const id = String(env.CC_WORKER_ID || '').trim();
  const secret = String(env.CC_WORKER_SECRET || '').trim();
  if (id && secret) out[id] = secret;
  return out;
}

export function signWorkerRequest({ secret, method, path, timestamp, body = '' }) {
  const payload = `${String(method || '').toUpperCase()}\n${path}\n${timestamp}\n${body ?? ''}`;
  return createHmac('sha256', String(secret)).update(payload, 'utf8').digest('hex');
}

function safeEqualHex(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * @returns {{ ok: true, workerId: string } | { ok: false, status: number, error: string }}
 */
export function verifyWorkerRequest({
  method, path, headers = {}, rawBody = '', env = process.env, nowMs = Date.now(),
} = {}) {
  const secrets = workerSecretsFromEnv(env);
  if (!Object.keys(secrets).length) {
    return { ok: false, status: 503, error: 'Worker auth is not configured. Set CC_WORKER_SECRET.' };
  }
  const workerId = String(headers['x-worker-id'] || headers['X-Worker-Id'] || '').trim();
  const timestamp = String(headers['x-timestamp'] || headers['X-Timestamp'] || '').trim();
  const signature = String(headers['x-signature'] || headers['X-Signature'] || '').trim().toLowerCase();
  if (!workerId || !timestamp || !signature) {
    return { ok: false, status: 401, error: 'Missing worker auth headers' };
  }
  const secret = secrets[workerId];
  if (!secret) return { ok: false, status: 401, error: 'Unknown worker' };
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowMs / 1000 - ts) > WORKER_REPLAY_WINDOW_SEC) {
    return { ok: false, status: 401, error: 'Stale or invalid worker timestamp' };
  }
  const expected = signWorkerRequest({ secret, method, path, timestamp, body: rawBody });
  if (!safeEqualHex(expected, signature)) {
    return { ok: false, status: 401, error: 'Invalid worker signature' };
  }
  return { ok: true, workerId };
}
