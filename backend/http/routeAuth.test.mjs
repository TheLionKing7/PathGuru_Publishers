/**
 * Run:  node backend/http/routeAuth.test.mjs
 *
 * Every route in server.js against the operator gate:
 *   1. static — each route is either on the reviewed PUBLIC list below or is
 *      operator-only. A new public route fails this test until someone adds it
 *      here on purpose.
 *   2. live — a real HTTP server running the same operatorGate() server.js
 *      runs: every protected route answers 401 with no credentials and gets
 *      through (200) with the console cookie or the operator bearer token.
 *   3. the self-authenticating public routes: Make (credential OR operator)
 *      and the Calendly signature.
 */
import { createServer } from 'node:http';
import { createHmac, randomBytes } from 'node:crypto';

process.env.PATHGURU_OPERATOR_PASSWORD = randomBytes(24).toString('base64url');
process.env.PATHGURU_OPERATOR_TOKEN = randomBytes(24).toString('base64url');
const A = await import('./operatorAuth.js');
const { extractRoutes } = await import('./routeInventory.mjs');

let pass = 0, fail = 0;
const t = (name, cond) => { cond ? (pass++, console.log('  PASS', name)) : (fail++, console.log('  FAIL', name)); };

// The reviewed public surface. Everything else must need an operator.
const PUBLIC = new Set([
  '/ping', '/health', '/css/x', '/js/x', '/assets/x',
  '/api/auth/status', '/api/auth/login', '/api/auth/logout',
  '/api/platform', '/api/platform/config',
  '/api/agents/status',                                         // storefront widget
  '/api/agents/assistant/chat', '/api/agents/assistant/lead', '/api/agents/assistant/intake', // Aria
  '/api/newsletter/subscribe', '/api/newsletter/unsubscribe', '/api/nps/respond', '/api/marketer/unsubscribe',
  '/api/webhooks/whatsapp', '/api/webhooks/whatsapp/', '/api/webhooks/inbound-email', '/api/webhooks/slack',
  '/api/bookings/calendly-webhook', '/api/queue/drain',
  '/api/outbound/approved', '/api/outbound/x/sent',              // Make credential OR operator
  '/api/workers/claim', '/api/workers/heartbeat', '/api/workers/complete', '/api/workers/fail',
]);
const isCron = (p) => p.startsWith('/api/cron/');

const routes = extractRoutes();
console.log(`— static: ${routes.length} routes —`);
t('inventory found the route table', routes.length > 200);
const wrongPublic = routes.filter((r) => A.isPublicPath(r.sample) && !PUBLIC.has(r.sample) && !isCron(r.sample));
const wrongPrivate = routes.filter((r) => !A.isPublicPath(r.sample) && PUBLIC.has(r.sample));
t(`no unreviewed public routes${wrongPublic.length ? ': ' + wrongPublic.map((r) => r.sample).join(', ') : ''}`, wrongPublic.length === 0);
t(`reviewed public routes stay public${wrongPrivate.length ? ': ' + wrongPrivate.map((r) => r.sample).join(', ') : ''}`, wrongPrivate.length === 0);

for (const p of [
  '/api/agents/notion/health', '/api/agents/notion/sync', '/api/agents/notion/workspace', '/api/agents/jobs',
  '/api/agents/jobs/00000000-0000-4000-8000-000000000000/retry', '/api/agents/nexus/content-suggestions',
  '/api/agents/approvals', '/api/agents/leads', '/api/agents/atlas/run',
  '/api/marketer/status', '/api/marketer/prospects', '/api/marketer/run', '/api/marketer/suppress',
  '/api/marketer/prospects/x/outcome', '/api/marketer/zoho/accounts',
  '/api/marketer/import', '/api/marketer/proposals', '/api/marketer/sequence', '/api/marketer/followups/run',
  '/api/marketer/bounces/scan', '/api/marketer/approvals/batch', '/api/marketer/zoho/sent',
  '/api/email/transport', '/api/inbound/00000000-0000-4000-8000-000000000000/redraft',
  '/api/webhooks/erp', '/api/outbound/anything-new', '/api/outbound/x/sent/extra',
  '/api/frictioniq/sessions', '/api/invoices', '/api/clients',
]) t(`operator-only: ${p}`, !A.isPublicPath(p));
t('a route added tomorrow is protected', !A.isPublicPath('/api/agents/slack-ops/room'));
t('cron stays on CRON_SECRET (not the operator gate)', A.isPublicPath('/api/cron/run-jobs'));

// ── live: same gate as server.js ────────────────────────────────────────────
const errFn = (res, msg, code = 500) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: msg })); };
const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  if (!A.operatorGate(req, res, path, errFn)) return;
  res.writeHead(200); res.end('ok');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const cookie = `pg_operator=${encodeURIComponent(A.issueSession())}`;
const call = (method, p, headers = {}) => fetch(base + p, { method: method === 'ANY' ? 'GET' : method, headers }).then((r) => r.status);

const protectedRoutes = routes.filter((r) => !A.isPublicPath(r.sample));
const noAuth = [], withCookie = [], withBearer = [], badBearer = [];
for (const r of protectedRoutes) {
  if ((await call(r.method, r.sample)) !== 401) noAuth.push(`${r.method} ${r.sample}`);
  if ((await call(r.method, r.sample, { cookie })) !== 200) withCookie.push(`${r.method} ${r.sample}`);
  if ((await call(r.method, r.sample, { authorization: `Bearer ${process.env.PATHGURU_OPERATOR_TOKEN}` })) !== 200) withBearer.push(r.sample);
  if ((await call(r.method, r.sample, { authorization: 'Bearer nope', cookie: 'pg_operator=1.2.3' })) !== 401) badBearer.push(r.sample);
}
console.log(`— live: ${protectedRoutes.length} protected routes —`);
t(`all protected routes 401 without auth${noAuth.length ? ': ' + noAuth.join(', ') : ''}`, noAuth.length === 0);
t(`all protected routes 200 with the console cookie${withCookie.length ? ': ' + withCookie.join(', ') : ''}`, withCookie.length === 0);
t('all protected routes 200 with the operator bearer token', withBearer.length === 0);
t('forged cookie / wrong bearer still 401', badBearer.length === 0);
t('public route reachable without auth (Aria chat)', (await call('POST', '/api/agents/assistant/chat')) === 200);
t('public unsubscribe reachable without auth', (await call('GET', '/api/marketer/unsubscribe')) === 200);
t('notion health 401 → 200', (await call('GET', '/api/agents/notion/health')) === 401 && (await call('GET', '/api/agents/notion/health', { cookie })) === 200);
t('erp webhook 401 → 200', (await call('POST', '/api/webhooks/erp')) === 401 && (await call('POST', '/api/webhooks/erp', { cookie })) === 200);
server.close();

// ── fail closed with no operator auth configured ────────────────────────────
{
  const saveP = process.env.PATHGURU_OPERATOR_PASSWORD, saveT = process.env.PATHGURU_OPERATOR_TOKEN;
  delete process.env.PATHGURU_OPERATOR_PASSWORD; delete process.env.PATHGURU_OPERATOR_TOKEN;
  let code = 0;
  const res = { writeHead: (c) => { code = c; }, end: () => {} };
  const ok = A.operatorGate({ method: 'GET', headers: { cookie } }, res, '/api/agents/jobs', (r, m, c) => r.writeHead(c));
  t('unconfigured auth → 503, never open', ok === false && code === 503);
  process.env.PATHGURU_OPERATOR_PASSWORD = saveP; process.env.PATHGURU_OPERATOR_TOKEN = saveT;
}

// ── Make fallback: credential OR operator ───────────────────────────────────
t('outbound: Make credential alone is enough', A.outboundOrOperator({ headers: {} }, true));
t('outbound: operator alone is enough', A.outboundOrOperator({ headers: { cookie } }, false));
t('outbound: neither → refused', !A.outboundOrOperator({ headers: {} }, false));

// ── Calendly signature ──────────────────────────────────────────────────────
{
  const key = 'calendly-test-key';
  const raw = '{"event":"invitee.created"}';
  const now = Date.now();
  const ts = Math.floor(now / 1000);
  const sig = (body, k = key, at = ts) => `t=${at},v1=${createHmac('sha256', k).update(`${at}.${body}`).digest('hex')}`;
  t('calendly: valid signature accepted', A.verifyCalendlySignature(raw, sig(raw), { nowMs: now, key }));
  t('calendly: tampered body rejected', !A.verifyCalendlySignature(raw + ' ', sig(raw), { nowMs: now, key }));
  t('calendly: wrong key rejected', !A.verifyCalendlySignature(raw, sig(raw, 'other'), { nowMs: now, key }));
  t('calendly: stale timestamp rejected', !A.verifyCalendlySignature(raw, sig(raw, key, ts - 600), { nowMs: now, key }));
  t('calendly: no key configured → rejected (fails closed)', !A.verifyCalendlySignature(raw, sig(raw), { nowMs: now, key: '' }));
  t('calendly: missing header rejected', !A.verifyCalendlySignature(raw, undefined, { nowMs: now, key }));
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
