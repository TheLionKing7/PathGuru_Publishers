/**
 * Run:  node backend/skills/emailTransport.test.mjs
 * Zoho transport replacing Make: flags, CC scope, outbound send/backoff/dead
 * letter, inbox poller (dedupe, cursor, scope alert, batch cap).
 * No network: every Zoho call is an injected fake. Exits non-zero on failure.
 */
import { makeFakeDb } from './_fakeSupabase.mjs';
import {
  emailTransport, inboundSource, replyCcFor, runOutboundEmailTick, pollZohoInbox,
  htmlToText, payloadFromZoho, isZohoMessageId, isTransientSendError, textToHtml,
} from './emailTransport.js';
import { countRecipientSends } from './outboundRate.js';

let pass = 0, fail = 0;
const t = (name, cond) => { cond ? (pass++, console.log('  PASS', name)) : (fail++, console.log('  FAIL', name)); };

const ZOHO = { ZOHO_CLIENT_ID: 'id', ZOHO_CLIENT_SECRET: 's', ZOHO_REFRESH_TOKEN: 'r', ZOHO_ACCOUNT_ID: '42', ZOHO_FROM: 'enquiries@digitafusion.com' };
const setZoho = (on) => { for (const [k, v] of Object.entries(ZOHO)) on ? (process.env[k] = v) : delete process.env[k]; };
for (const k of ['EMAIL_TRANSPORT', 'EMAIL_INBOUND', 'MARKETER_CC', 'SLACK_OPS_CHANNEL']) delete process.env[k];

const NOW = Date.parse('2026-12-01T10:00:00Z');
const BOROJI = 'boroji.hopewell@digitafusion.com';

console.log('— flags —');
setZoho(false);
t('no Zoho vars → make (nothing breaks before setup)', emailTransport() === 'make' && inboundSource() === 'make');
setZoho(true);
t('Zoho vars set → zoho both ways by default', emailTransport() === 'zoho' && inboundSource() === 'zoho');
process.env.EMAIL_TRANSPORT = 'make';
t('EMAIL_TRANSPORT=make forces Make (and inbound follows)', emailTransport() === 'make' && inboundSource() === 'make');
process.env.EMAIL_INBOUND = 'zoho';
t('EMAIL_INBOUND overrides independently', inboundSource() === 'zoho');
delete process.env.EMAIL_TRANSPORT; delete process.env.EMAIL_INBOUND;

console.log('— CC scope —');
t('every reply CCs Boroji by default', replyCcFor('"Ada" <ada@client.ng>') === BOROJI);
t('no CC when the reply is to Boroji himself', replyCcFor(`Boroji <${BOROJI.toUpperCase()}>`) === null);
process.env.MARKETER_CC = 'none';
t('MARKETER_CC=none turns CC off', replyCcFor('ada@client.ng') === null);
delete process.env.MARKETER_CC;

console.log('— helpers —');
t('Zoho id detection', isZohoMessageId('1795825272765153000') && !isZohoMessageId('<abc@mail.gmail.com>') && !isZohoMessageId(null));
t('transient vs permanent', isTransientSendError({ ok: false, status: 429 }) && isTransientSendError({ ok: false, status: 503 }) && isTransientSendError({ ok: false, status: 0 }) && !isTransientSendError({ ok: false, status: 400 }));
t('html → text', htmlToText('<div>Hi&nbsp;there<br>Line 2</div><style>x{}</style><p>A &amp; B</p>') === 'Hi there\nLine 2\nA & B');
t('text → html escapes + links', textToHtml('a < b\nsee https://x.ng/p').includes('a &lt; b<br>see <a href="https://x.ng/p">'));
const pl = payloadFromZoho({ messageId: 17, threadId: 9, fromAddress: 'ada@client.ng', sender: 'Ada Obi', toAddress: '&lt;enquiries@digitafusion.com&gt;', subject: 'Hello', receivedTime: String(NOW) }, 'Body');
t('payload matches Make Scenario A shape', pl.messageId === '17' && pl.threadId === '9' && pl.from === '"Ada Obi" <ada@client.ng>' && pl.to.includes('enquiries') && pl.body === 'Body' && pl.receivedAt === new Date(NOW).toISOString());

// ── outbound ──────────────────────────────────────────────────────────────
function outDeps(db, { result = { ok: true, messageId: 'z1' }, drafts, paused = false, suppressed = [] } = {}) {
  const calls = { reply: [], send: [], marked: [], alerts: [], listed: 0 };
  return {
    calls,
    deps: {
      now: () => NOW,
      isZohoConfigured: async () => true,
      listApprovedDrafts: async () => { calls.listed++; return paused ? { drafts: [], paused: true } : { drafts: drafts ?? db.tables.inbound_message.filter((r) => r.status === 'approved') }; },
      markInboundSent: async (id, pid) => { calls.marked.push([id, pid]); const r = db.tables.inbound_message.find((x) => x.id === id); Object.assign(r, { status: 'sent', provider_message_id: pid }); return { ok: true }; },
      replyZohoMail: async (a) => { calls.reply.push(a); return typeof result === 'function' ? result(a) : result; },
      sendZohoMail: async (a) => { calls.send.push(a); return typeof result === 'function' ? result(a) : result; },
      isSuppressed: async (_db, e) => suppressed.includes(e),
      alertOps: async (text) => { calls.alerts.push(text); return { ok: true }; },
    },
  };
}
const approved = (o = {}) => ({ id: 'm1', message_id: '1795825272765153000', from_addr: '&quot;Ada&quot; &lt;ada@client.ng&gt;', subject: 'Diagnostic', draft_subject: 'Re: Diagnostic', draft_body: 'Hello Ada,\n\nThanks.\n\nBoroji Adebayo-Hopewell\nLead Architect - Digital Fusion Labs', status: 'approved', send_attempts: 1, ...o });

console.log('— outbound via Zoho —');
{
  const db = makeFakeDb({ inbound_message: [approved()], marketer_prospect: [], system_flag: [] });
  const { deps, calls } = outDeps(db);
  const r = await runOutboundEmailTick({ db, deps });
  const a = calls.reply[0];
  t('approved draft sent as a threaded Zoho reply', r.sent === 1 && a?.messageId === '1795825272765153000' && calls.send.length === 0);
  t('recipient = original sender, normalised', a?.to === 'ada@client.ng');
  t('general client reply CCs Boroji', a?.cc === BOROJI);
  t('subject + body carried, house signature kept for non-prospects', a?.subject === 'Re: Diagnostic' && a?.html.includes('Lead Architect'));
  t('marked sent with provider id', calls.marked[0]?.[0] === 'm1' && calls.marked[0]?.[1] === 'z1' && db.tables.inbound_message[0].status === 'sent');
}
{
  const db = makeFakeDb({ inbound_message: [approved({ draft_body: 'Hi team,\n\nTwo times work.' , message_id: '<x@mail.gmail.com>' })], marketer_prospect: [{ id: 'p1', contact_email: 'info@client.ng', domain: 'client.ng', sent_at: '2026-11-30T09:00:00Z', sender_persona: 'Laural Peterside' }] });
  const { deps, calls } = outDeps(db);
  await runOutboundEmailTick({ db, deps });
  const a = calls.send[0];
  t('non-Zoho message id → plain send', calls.reply.length === 0 && Boolean(a));
  t('prospect reply keeps the persona signature (same-domain match)', a?.html.includes('Laural Peterside, Digital Fusion Labs') && !a?.html.includes('Boroji'));
  t('prospect reply CCs Boroji', a?.cc === BOROJI);
  t('stored draft updated to what was sent', db.tables.inbound_message[0].draft_body.endsWith('Laural Peterside, Digital Fusion Labs'));
}
console.log('— backoff + dead letter —');
{
  const db = makeFakeDb({ inbound_message: [approved()], marketer_prospect: [] });
  const { deps, calls } = outDeps(db, { result: { ok: false, status: 503, error: 'Zoho POST failed (503)' } });
  const r1 = await runOutboundEmailTick({ db, deps });
  const row = db.tables.inbound_message[0];
  t('attempt 1 transient → stays approved, re-offered in 10 min', r1.retrying === 1 && row.status === 'approved' && row.send_claimed_at === new Date(NOW).toISOString());
  row.send_attempts = 2;
  await runOutboundEmailTick({ db, deps });
  t('attempt 2 transient → re-offered in 20 min', row.status === 'approved' && row.send_claimed_at === new Date(NOW + 10 * 60000).toISOString() && calls.alerts.length === 0);
  row.send_attempts = 3;
  const r3 = await runOutboundEmailTick({ db, deps });
  t('attempt 3 → send_failed + dead-letter alert', r3.failed === 1 && row.status === 'send_failed' && /dead-lettered/.test(calls.alerts[0] || ''));
}
{
  const db = makeFakeDb({ inbound_message: [approved()], marketer_prospect: [] });
  const { deps, calls } = outDeps(db, { result: { ok: false, status: 400, error: 'Zoho POST failed (400): INVALID_DATA' } });
  await runOutboundEmailTick({ db, deps });
  t('permanent error parks at once with alert', db.tables.inbound_message[0].status === 'send_failed' && calls.alerts.length === 1);
}
{
  const db = makeFakeDb({ inbound_message: [approved()], marketer_prospect: [] });
  const { deps, calls } = outDeps(db, { suppressed: ['ada@client.ng'] });
  await runOutboundEmailTick({ db, deps });
  t('suppressed recipient never mailed', calls.reply.length === 0 && db.tables.inbound_message[0].status === 'send_blocked');
}
{
  const db = makeFakeDb({ inbound_message: [approved()] });
  process.env.EMAIL_TRANSPORT = 'make';
  const { deps, calls } = outDeps(db);
  const r = await runOutboundEmailTick({ db, deps });
  t('make mode: nothing claimed or sent', /make/.test(r.skipped) && calls.listed === 0 && calls.reply.length === 0);
  delete process.env.EMAIL_TRANSPORT;
  const p = outDeps(db, { paused: true });
  const rp = await runOutboundEmailTick({ db, deps: p.deps });
  t('paused estate: nothing sent', rp.skipped === 'paused' && p.calls.reply.length === 0);
  const nz = outDeps(db); nz.deps.isZohoConfigured = async () => false;
  const rz = await runOutboundEmailTick({ db, deps: nz.deps });
  t('Zoho not configured: no claim', /not configured/.test(rz.skipped) && nz.calls.listed === 0);
}

// ── inbound poller ───────────────────────────────────────────────────────
console.log('— inbox poller —');
const msg = (id, ageMin, o = {}) => ({ messageId: String(id), threadId: null, folderId: '900', fromAddress: 'ada@client.ng', sender: 'Ada', toAddress: '&lt;enquiries@digitafusion.com&gt;', subject: `S${id}`, summary: 'sum', receivedTime: String(NOW - ageMin * 60000), ...o });
function inDeps(messages, { listResult, now = NOW } = {}) {
  const calls = { content: 0, alerts: [] };
  return {
    calls,
    deps: {
      now: () => now,
      isZohoConfigured: async () => true,
      listZohoMessages: async () => listResult || { ok: true, messages },
      getZohoMessageContent: async ({ messageId }) => { calls.content++; return { ok: true, content: `<p>Full body ${messageId}</p>` }; },
      alertOps: async (text) => { calls.alerts.push(text); return { ok: true }; },
    },
  };
}
{
  const db = makeFakeDb({ webhook_queue: [{ id: 'q0', kind: 'inbound_email', dedupe_key: '100' }], mail_poll_state: [] });
  const list = [msg(103, 1), msg(102, 5, { fromAddress: 'enquiries@digitafusion.com' }), msg(101, 10), msg(100, 20), msg(99, 60 * 24 * 5)];
  const { deps, calls } = inDeps(list);
  const r = await pollZohoInbox({ db, deps });
  const rows = db.tables.webhook_queue.filter((q) => q.id !== 'q0');
  t('new messages queued as inbound_email with Zoho id as dedupe key', r.queued === 2 && rows.map((q) => q.dedupe_key).join(',') === '101,103');
  t('already-queued (Make) message not duplicated', r.duplicates === 1);
  t('our own sent mail and >3-day-old mail ignored on first poll', !rows.some((q) => ['102', '99'].includes(q.dedupe_key)));
  const p = JSON.parse(rows[0].raw_body);
  t('full body fetched + converted', p.body === 'Full body 101' && p.source === 'zoho_poll' && calls.content === 2);
  t('cursor = newest queued message', Number(db.tables.mail_poll_state[0].last_received_ms) === NOW - 60000);
  const again = await pollZohoInbox({ db, deps });
  t('second poll within 90 s skipped (Zoho 30 calls/min)', again.skipped === 'polled recently');
  const later = inDeps(list, { now: NOW + 3 * 60000 });
  const r2 = await pollZohoInbox({ db, deps: later.deps });
  t('later poll re-reads overlap but queues nothing twice', r2.queued === 0 && later.calls.content === 0);
}
{
  const db = makeFakeDb({ webhook_queue: [], mail_poll_state: [] });
  const list = Array.from({ length: 12 }, (_, i) => msg(200 + i, 30 - i));
  const { deps } = inDeps(list);
  const r = await pollZohoInbox({ db, deps });
  t('batch capped at 10 new per poll, rest deferred', r.queued === 10 && r.deferred === 1);
  t('cursor stops at last processed message', Number(db.tables.mail_poll_state[0].last_received_ms) === NOW - (30 - 9) * 60000);
}
{
  const db = makeFakeDb({ webhook_queue: [], mail_poll_state: [] });
  const scopeErr = { ok: false, status: 400, errorCode: 'INVALID_OAUTHSCOPE', error: 'Zoho GET failed (400): INVALID_OAUTHSCOPE' };
  const a = inDeps([], { listResult: scopeErr });
  const r = await pollZohoInbox({ db, deps: a.deps });
  t('missing READ scope → soft failure + one alert with fix', r.scopeMissing === true && a.calls.alerts.length === 1 && /ZohoMail\.messages\.READ/.test(a.calls.alerts[0]));
  const b = inDeps([], { listResult: scopeErr, now: NOW + 5 * 60000 });
  await pollZohoInbox({ db, deps: b.deps });
  t('no repeat alert within 24 h; error recorded', b.calls.alerts.length === 0 && /OAUTHSCOPE/.test(db.tables.mail_poll_state[0].last_error));
  process.env.EMAIL_INBOUND = 'make';
  const c = inDeps([msg(1, 1)]);
  const rm = await pollZohoInbox({ db, deps: c.deps });
  t('EMAIL_INBOUND=make: poller idle', /make/.test(rm.skipped));
  delete process.env.EMAIL_INBOUND;
}

console.log('— reply rate cap ignores cold Marketer sends —');
{
  const recent = new Date(NOW - 3600e3).toISOString();
  const db = makeFakeDb({ outbound_send_log: [{ to_addr: 'info@client.ng', prospect_id: 'p1', inbound_message_id: null, sent_at: recent }] });
  t('cold send counted for the Marketer cap', (await countRecipientSends(db, 'info@client.ng', NOW)) === 1);
  t('…but not for the reply cap (booking follow-up can go)', (await countRecipientSends(db, 'info@client.ng', NOW, { repliesOnly: true })) === 0);
  db.tables.outbound_send_log.push({ to_addr: 'info@client.ng', inbound_message_id: 'm9', sent_at: recent });
  t('a reply in the last 24 h still blocks a second reply', (await countRecipientSends(db, 'info@client.ng', NOW, { repliesOnly: true })) === 1);
}

console.log('— Zoho adapter: reply / list / content / scope error —');
{
  const z = await import('./marketer/zohoMail.js');
  z._resetZohoToken();
  const calls = [];
  const fetchImpl = async (u, o = {}) => {
    calls.push({ u, o });
    if (u.includes('/oauth/')) return { ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
    if (u.includes('/messages/view')) return { ok: true, status: 200, json: async () => ({ status: { code: 200 }, data: [{ messageId: '5' }] }) };
    if (u.endsWith('/content')) return { ok: true, status: 200, json: async () => ({ status: { code: 200 }, data: { content: '<p>x</p>' } }) };
    if (u.includes('/folders')) return { ok: false, status: 400, json: async () => ({ status: { code: 400 }, data: { errorCode: 'INVALID_OAUTHSCOPE' } }) };
    return { ok: true, status: 200, json: async () => ({ status: { code: 200 }, data: { messageId: '777' } }) };
  };
  const r = await z.replyZohoMail({ messageId: '1795825272765153000', to: 'ada@client.ng', cc: BOROJI, subject: 'Re: x', html: '<p>hi</p>', fetchImpl });
  const call = calls.find((c) => c.u.endsWith('/messages/1795825272765153000'));
  const body = JSON.parse(call.o.body);
  t('reply hits /messages/{id} with action reply, from enquiries@, CC', r.ok && r.messageId === '777' && body.action === 'reply' && body.fromAddress === 'enquiries@digitafusion.com' && body.ccAddress === BOROJI && call.u.includes('/accounts/42/'));
  const l = await z.listZohoMessages({ limit: 50, fetchImpl });
  const lc = calls.find((c) => c.u.includes('/messages/view'));
  t('list: newest first, includeto, limit', l.ok && l.messages.length === 1 && /sortorder=false/.test(lc.u) && /includeto=true/.test(lc.u) && /limit=50/.test(lc.u));
  const c = await z.getZohoMessageContent({ folderId: '900', messageId: '5', fetchImpl });
  t('content fetched', c.ok && c.content === '<p>x</p>');
  const bad = await z.getZohoMessageContent({ folderId: '900', messageId: '6', fetchImpl: async (u, o) => (u.includes('/oauth/') ? fetchImpl(u, o) : { ok: false, status: 400, json: async () => ({ status: { code: 400 }, data: { errorCode: 'INVALID_OAUTHSCOPE' } }) }) });
  t('scope error recognised', !bad.ok && z.isScopeError(bad) && !z.isScopeError({ ok: false, status: 500, error: 'x' }));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
