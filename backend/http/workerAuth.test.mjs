/**
 * Run:  node backend/http/workerAuth.test.mjs
 * HMAC-SHA256 worker auth: valid signature, reject tamper / stale / unknown.
 */
import { signWorkerRequest, verifyWorkerRequest, workerSecretsFromEnv, sha256Hex } from './workerAuth.js';

let pass = 0, fail = 0;
const t = (name, cond) => { cond ? (pass++, console.log('  PASS', name)) : (fail++, console.log('  FAIL', name)); };

const env = { CC_WORKER_ID: 'instabox-1', CC_WORKER_SECRET: 'test-secret-value-not-production' };
const now = Date.now();
const ts = String(Math.floor(now / 1000));
const body = '{"runtime":"instabox"}';
const path = '/api/workers/claim';
const sig = signWorkerRequest({ secret: env.CC_WORKER_SECRET, method: 'POST', path, timestamp: ts, body });

t('sha256 hex is 64 chars', sha256Hex('abc').length === 64);
t('env secrets load from CC_WORKER_ID/SECRET', workerSecretsFromEnv(env)['instabox-1'] === env.CC_WORKER_SECRET);
t('JSON CC_WORKER_SECRETS loads', workerSecretsFromEnv({ CC_WORKER_SECRETS: '{"box-a":"s1"}' })['box-a'] === 's1');

const ok = verifyWorkerRequest({
  method: 'POST', path, rawBody: body, env, nowMs: now,
  headers: { 'x-worker-id': 'instabox-1', 'x-timestamp': ts, 'x-signature': sig },
});
t('valid HMAC accepted', ok.ok === true && ok.workerId === 'instabox-1');

const badSig = verifyWorkerRequest({
  method: 'POST', path, rawBody: body, env, nowMs: now,
  headers: { 'x-worker-id': 'instabox-1', 'x-timestamp': ts, 'x-signature': '00'.repeat(32) },
});
t('tampered signature rejected', badSig.ok === false && badSig.status === 401);

const tamperedBody = verifyWorkerRequest({
  method: 'POST', path, rawBody: body + ' ', env, nowMs: now,
  headers: { 'x-worker-id': 'instabox-1', 'x-timestamp': ts, 'x-signature': sig },
});
t('tampered body rejected', tamperedBody.ok === false);

const stale = verifyWorkerRequest({
  method: 'POST', path, rawBody: body, env, nowMs: now,
  headers: { 'x-worker-id': 'instabox-1', 'x-timestamp': String(Math.floor(now / 1000) - 120), 'x-signature': signWorkerRequest({ secret: env.CC_WORKER_SECRET, method: 'POST', path, timestamp: String(Math.floor(now / 1000) - 120), body }) },
});
t('stale timestamp rejected', stale.ok === false && /Stale/.test(stale.error));

const unknown = verifyWorkerRequest({
  method: 'POST', path, rawBody: body, env, nowMs: now,
  headers: { 'x-worker-id': 'other', 'x-timestamp': ts, 'x-signature': sig },
});
t('unknown worker rejected', unknown.ok === false);

const unconfigured = verifyWorkerRequest({
  method: 'POST', path, rawBody: body, env: {}, nowMs: now,
  headers: { 'x-worker-id': 'instabox-1', 'x-timestamp': ts, 'x-signature': sig },
});
t('missing secret fails closed with 503', unconfigured.ok === false && unconfigured.status === 503);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
