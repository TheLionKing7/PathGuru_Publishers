/**
 * Run:  node backend/skills/marketer/marketer.test.mjs
 * Marketer v1: compliance, caps, discovery, Zoho adapter, run/approve/send/reply.
 */
import { makeFakeDb } from '../_fakeSupabase.mjs';
import {
  isRoleBasedBusinessAddress, pickRoleAddress, sendBlocker, unsubscribeToken, verifyUnsubscribeToken,
  complianceFooter, isSuppressed, suppress,
} from './compliance.js';
import { dailyCap, lagosDayStartIso, inSendWindow, DEFAULT_LIMITS } from './config.js';
import { buildQueries, pickQueries, candidatesFromResults, robotsAllows, extractEmails, findPublicContact, isNonProspectDomain } from './discovery.js';
import { SENDER_PERSONAS, DEFAULT_CC, signAsPersona, pickBalancedPersona, ensurePersona, outreachCc, personaSignature } from './persona.js';
import { REPLY_SIGNATURE } from '../emailReplyDraft.js';
import { sendZohoMail, listZohoAccounts, isZohoConfigured, zohoDomain, _resetZohoToken } from './zohoMail.js';
import {
  runProspecting, onOutreachDecision, runSendTick, matchProspectReply, replySentiment, stripQuoted,
  setProspectOutcome, scheduleDailyRun, getMarketerStatus, formatMarketerStatusLine, unsubscribeProspect, qualifies,
} from './marketer.js';

let pass = 0, fail = 0;
const t = (name, cond) => { cond ? (pass++, console.log('  PASS', name)) : (fail++, console.log('  FAIL', name)); };
process.env.CRON_SECRET = 'test-secret';
delete process.env.MARKETER_DAILY_CAP;
delete process.env.MARKETER_POSTAL_ADDRESS;
delete process.env.MARKETER_CC;

const NOW = Date.parse('2026-12-01T10:00:00Z'); // Tuesday, 11:00 Lagos
const ICP = {
  sectors: ['real estate', 'logistics'],
  markets: [
    { id: 'ng', label: 'Nigeria', cities: ['Lagos', 'Abuja'], weight: 4 },
    { id: 'uk', label: 'UK', cities: ['London'], weight: 1 },
    { id: 'us', label: 'US', cities: ['Houston'], weight: 1 },
  ],
};
const baseTables = (extra = {}) => ({
  marketer_config: [{ key: 'icp', value: ICP }, { key: 'limits', value: { ...DEFAULT_LIMITS } }],
  marketer_prospect: [], marketer_suppression: [], marketer_search_log: [], outbound_send_log: [], leads: [], tasks: [],
  ...extra,
});

console.log('— compliance —');
t('role-based on own domain', isRoleBasedBusinessAddress('Info@AcmeLogistics.ng', 'acmelogistics.ng'));
t('personal address rejected', !isRoleBasedBusinessAddress('john.doe@acmelogistics.ng', 'acmelogistics.ng'));
t('off-domain address rejected', !isRoleBasedBusinessAddress('info@gmail.com', 'acmelogistics.ng'));
t('noreply/careers never contacted', !isRoleBasedBusinessAddress('careers@acme.ng', 'acme.ng') && !isRoleBasedBusinessAddress('noreply@acme.ng', 'acme.ng'));
t('pick prefers enquiries@ over sales@', pickRoleAddress(['sales@acme.ng', 'enquiries@acme.ng', 'tunde@acme.ng'], 'acme.ng') === 'enquiries@acme.ng');
t('US send blocked without postal address', /CAN-SPAM/.test(sendBlocker({ contact_email: 'info@x.com', domain: 'x.com', market: 'us' }) || ''));
t('US send allowed with postal address', sendBlocker({ contact_email: 'info@x.com', domain: 'x.com', market: 'us' }, { postalAddress: '1 Main St' }) === null);
t('UK send blocked without legal form', /PECR/.test(sendBlocker({ contact_email: 'info@x.co.uk', domain: 'x.co.uk', market: 'uk', evidence: {} }) || ''));
t('NG role-based passes', sendBlocker({ contact_email: 'info@x.ng', domain: 'x.ng', market: 'ng' }) === null);
const tok = unsubscribeToken('p-1');
t('unsubscribe token verifies and is per-prospect', verifyUnsubscribeToken('p-1', tok) && !verifyUnsubscribeToken('p-2', tok));
const footer = complianceFooter({ id: 'p-1', contact_email: 'info@x.ng', company_name: 'X Ltd' });
t('footer: identified sender + opt-out link', /Digital Fusion Labs/.test(footer) && /unsubscribe\?p=p-1&t=/.test(footer));
{
  const db = makeFakeDb(baseTables());
  await suppress(db, 'acme.ng', { reason: 'test' });
  t('domain suppression covers every address', await isSuppressed(db, 'info@acme.ng'));
  t('unrelated address not suppressed', !(await isSuppressed(db, 'info@other.ng')));
}

console.log('— caps + windows —');
{
  const goLive = new Date(NOW - 3 * 86400000).toISOString();
  t('10/day inside 14-day ramp', dailyCap({ ...DEFAULT_LIMITS, go_live_at: goLive }, NOW) === 10);
  t('20/day after ramp', dailyCap({ ...DEFAULT_LIMITS, go_live_at: new Date(NOW - 15 * 86400000).toISOString() }, NOW) === 20);
  t('override respected, hard cap 50', dailyCap({ ...DEFAULT_LIMITS, daily_cap_override: 500 }, NOW) === 50);
  t('Lagos day starts 23:00 UTC', lagosDayStartIso(Date.parse('2026-12-01T22:30:00Z')) === '2026-11-30T23:00:00.000Z' && lagosDayStartIso(Date.parse('2026-12-01T23:30:00Z')) === '2026-12-01T23:00:00.000Z');
  t('NG window open Tue 11:00 WAT', inSendWindow('ng', NOW));
  t('NG window closed Sat', !inSendWindow('ng', Date.parse('2026-12-05T10:00:00Z')));
  t('US window closed 05:00 ET', !inSendWindow('us', NOW) && inSendWindow('us', Date.parse('2026-12-01T15:00:00Z')));
}

console.log('— discovery —');
{
  const qs = buildQueries(ICP);
  t('queries interleave 4 NG : 1 UK : 1 US', qs.slice(0, 6).map((q) => q.market).join(',') === 'ng,ng,ng,ng,uk,us');
  const picked = pickQueries(qs, [{ query: qs[0].query, created_at: '2026-11-30T00:00:00Z' }], 2);
  t('LRU: never-used queries first', picked[0].query === qs[1].query && picked[1].query === qs[2].query);
  const c = candidatesFromResults([
    { url: 'https://www.facebook.com/acme', title: 'x' },
    { url: 'https://acmehomes.ng/about', title: 'Acme Homes | Lagos realtors', content: 'Call info@acmehomes.ng' },
    { url: 'https://acmehomes.ng/contact', title: 'dup' },
    { url: 'https://known.ng', title: 'k' },
    { url: 'https://blocked.ng', title: 'b' },
  ], qs[0], { knownDomains: new Set(['known.ng']), suppressedDomains: new Set(['blocked.ng']) });
  t('dedupe by domain; social/known/suppressed dropped', c.length === 1 && c[0].domain === 'acmehomes.ng' && c[0].company_name === 'Acme Homes');
  t('gov + directories are not prospects', isNonProspectDomain('lagosstate.gov.ng') && isNonProspectDomain('www.vconnect.com'));
  t('robots disallow honoured', !robotsAllows('User-agent: *\nDisallow: /contact', '/contact') && robotsAllows('User-agent: *\nDisallow: /admin', '/contact'));
  t('obfuscated emails extracted', extractEmails('write to info [at] acme.ng or sales&#64;acme.ng').includes('info@acme.ng'));
  const pages = {
    'https://acme.ng/robots.txt': 'User-agent: *\nDisallow: /contact-us',
    'https://acme.ng/': '<a href="https://wa.me/234">Chat on WhatsApp</a><footer>© 2026 Acme Logistics Ltd. All rights reserved.</footer>',
    'https://acme.ng/contact': 'Email: tunde@acme.ng, enquiries@acme.ng',
  };
  const seen = [];
  const fetchImpl = async (u) => { seen.push(u); return pages[u] ? { ok: true, text: async () => pages[u] } : { ok: false, text: async () => '' }; };
  const fc = await findPublicContact({ domain: 'acme.ng', source_url: 'https://acme.ng/', evidence: {} }, { fetchImpl });
  t('contact lookup finds role address, ignores named person', fc.email === 'enquiries@acme.ng' && fc.contactSourceUrl === 'https://acme.ng/contact');
  t('contact lookup respects robots (no /contact-us)', !seen.includes('https://acme.ng/contact-us'));
  t('signals: WhatsApp + legal form', fc.signals.whatsapp && fc.signals.legalForm === 'Acme Logistics Ltd');
}

console.log('— Zoho adapter —');
{
  for (const k of ['ZOHO_CLIENT_ID', 'ZOHO_CLIENT_SECRET', 'ZOHO_REFRESH_TOKEN', 'ZOHO_ACCOUNT_ID', 'ZOHO_FROM', 'ZOHO_DATA_CENTER']) delete process.env[k];
  const r = await sendZohoMail({ to: 'info@x.ng', subject: 's', html: 'h', fetchImpl: async () => { throw new Error('should not call'); } });
  t('disabled until env exists (no network call)', r.ok === false && r.disabled && !isZohoConfigured());
  Object.assign(process.env, { ZOHO_CLIENT_ID: 'cid', ZOHO_CLIENT_SECRET: 'sec', ZOHO_REFRESH_TOKEN: 'rt', ZOHO_ACCOUNT_ID: '123', ZOHO_FROM: 'enquiries@digitafusion.com', ZOHO_DATA_CENTER: 'eu' });
  _resetZohoToken();
  const calls = [];
  const fetchImpl = async (u, o = {}) => {
    calls.push({ u, o });
    if (u.startsWith('https://accounts.zoho.eu/oauth/v2/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'AT', expires_in: 3600 }) };
    if (u === 'https://mail.zoho.eu/api/accounts/123/messages') return { ok: true, status: 200, json: async () => ({ status: { code: 200 }, data: { messageId: 999 } }) };
    if (u === 'https://mail.zoho.eu/api/accounts') return { ok: true, status: 200, json: async () => ({ data: [{ accountId: 123, primaryEmailAddress: 'enquiries@digitafusion.com' }] }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const s1 = await sendZohoMail({ to: 'info@x.ng', subject: 'Hi', html: '<p>x</p>', fetchImpl });
  const s2 = await sendZohoMail({ to: 'info@y.ng', subject: 'Hi', html: '<p>x</p>', fetchImpl });
  const sendCall = calls.find((c) => c.u.endsWith('/messages'));
  t('refresh-token flow then send (EU data centre)', s1.ok && s1.messageId === '999' && sendCall.o.headers.Authorization === 'Zoho-oauthtoken AT');
  t('from address is ZOHO_FROM', JSON.parse(sendCall.o.body).fromAddress === 'enquiries@digitafusion.com');
  t('no ccAddress when cc not given', !('ccAddress' in JSON.parse(sendCall.o.body)));
  calls.length = 0;
  await sendZohoMail({ to: 'info@z.ng', cc: 'boroji.hopewell@digitafusion.com', subject: 'Hi', html: 'x', fetchImpl });
  t('ccAddress sent to Zoho', JSON.parse(calls.find((c) => c.u.endsWith('/messages')).o.body).ccAddress === 'boroji.hopewell@digitafusion.com');
  t('access token cached (no refresh on later sends)', s2.ok && calls.filter((c) => c.u.includes('/oauth/')).length === 0);
  const rl = await sendZohoMail({ to: 'a@b.ng', subject: 's', html: 'h', fetchImpl: async (u) => u.includes('/oauth/') ? { ok: true, json: async () => ({ access_token: 'AT' }) } : { ok: false, status: 429, json: async () => ({}) } });
  t('429 → rateLimited, no throw', rl.ok === false && rl.rateLimited);
  t('account lookup for setup', (await listZohoAccounts({ fetchImpl }))[0].accountId === '123');
  _resetZohoToken();
  const htmlErr = await sendZohoMail({ to: 'a@b.ng', subject: 's', html: 'h', fetchImpl: async (u) => u.includes('/oauth/')
    ? { ok: false, status: 400, text: async () => '<html><body><h1>Access Denied</h1> too many requests</body></html>' }
    : { ok: true, json: async () => ({}) } }).catch((e) => ({ thrown: e.message }));
  const htmlMsg = htmlErr.thrown || htmlErr.error || '';
  t('token refresh error says why (non-JSON reply), never the secret', /Access Denied too many requests/.test(htmlMsg) && !/refresh_token=|client_secret/.test(htmlMsg));
  _resetZohoToken();
  const jsonErr = await sendZohoMail({ to: 'a@b.ng', subject: 's', html: 'h', fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{"error":"invalid_code"}' }) }).catch((e) => ({ thrown: e.message }));
  t('token refresh JSON error code surfaced', /invalid_code/.test(jsonErr.thrown || jsonErr.error || ''));
  t('data-centre mapping', zohoDomain('com') === 'zoho.com' && zohoDomain('com.au') === 'zoho.com.au' && zohoDomain('ca') === 'zohocloud.ca');
}

console.log('— prospect run —');
const llmFor = (qualify) => async (prompt) => prompt.includes('Return JSON only:\n{"is_business"')
  ? JSON.stringify(qualify)
  : JSON.stringify({ subject: 'Faster replies for Acme Homes', body: 'Hello Acme Homes team,\n\nI noticed you take enquiries on WhatsApp. Worth a free diagnostic?' });
const runDeps = (over = {}) => ({
  now: () => NOW, paused: async () => false,
  search: async () => [{ url: 'https://acmehomes.ng/', title: 'Acme Homes | Lagos', content: 'Lagos realtors', score: 0.8 }],
  findContact: async () => ({ email: 'info@acmehomes.ng', contactSourceUrl: 'https://acmehomes.ng/contact', signals: { excerpt: 'Lagos real estate', whatsapp: true } }),
  llm: llmFor({ is_business: true, fit_score: 4, sector: 'real estate', city: 'Lagos', company_name: 'Acme Homes', reasons: 'Lagos agency, WhatsApp-led', personalization: 'You list properties with WhatsApp-only enquiries.' }),
  createApproval: async (a) => { runDeps.approvals.push(a); return { approvalId: `appr-${runDeps.approvals.length}` }; },
  ...over,
});
{
  delete process.env.MARKETER_ENABLED;
  const off = await runProspecting({ db: makeFakeDb(baseTables()), deps: runDeps() });
  t('kill switch: disabled by default', /disabled/.test(off.skipped || ''));
  process.env.MARKETER_ENABLED = '1';
  runDeps.approvals = [];
  const db = makeFakeDb(baseTables());
  const r = await runProspecting({ db, deps: runDeps() });
  const p = db.tables.marketer_prospect[0];
  t('found → qualified → drafted in one run', r.found === 1 && r.qualified === 1 && r.drafted === 1 && p.status === 'drafted');
  t('consent basis + public source recorded', /NDPA/.test(p.consent_basis) && p.contact_source_url === 'https://acmehomes.ng/contact');
  t('approval card is marketer_outreach with prospect ref', runDeps.approvals[0].approvalType === 'marketer_outreach' && runDeps.approvals[0].payload.prospectId === p.id && p.approval_task_id === 'appr-1');
  t('draft signed by a persona, no house title', p.draft_body.endsWith(`${p.sender_persona}, Digital Fusion Labs`) && SENDER_PERSONAS.includes(p.sender_persona) && !/Lead Architect|Boroji/.test(p.draft_body));
  t('detail shows opt-out footer, persona and CC', /unsubscribe/.test(runDeps.approvals[0].detail) && runDeps.approvals[0].detail.includes(`signed by ${p.sender_persona} | CC: ${DEFAULT_CC}`));
  t('card payload carries persona + CC', runDeps.approvals[0].payload.senderPersona === p.sender_persona && runDeps.approvals[0].payload.cc === DEFAULT_CC);
  t('Tavily budget: 4 searches max per scheduled run, logged', r.searches === 4 && db.tables.marketer_search_log.length === 4);
  t('go-live stamped on first enabled run', Boolean(db.tables.marketer_config.find((c) => c.key === 'limits').value.go_live_at));
  const again = await runProspecting({ db, deps: runDeps() });
  t('same domain never re-added', again.found === 0 && db.tables.marketer_prospect.length === 1);
}
{
  runDeps.approvals = [];
  const db = makeFakeDb(baseTables({ marketer_search_log: Array.from({ length: 8 }, (_, i) => ({ id: `l${i}`, run_date: '2026-12-01', query: `q${i}` })) }));
  const r = await runProspecting({ db, deps: runDeps() });
  t('daily Tavily credits exhausted → no searches', r.searches === 0);
}
{
  runDeps.approvals = [];
  const db = makeFakeDb(baseTables());
  const r = await runProspecting({ db, deps: runDeps({ findContact: async () => ({ email: 'tunde@acmehomes.ng', signals: {} }) }) });
  t('no role-based address → disqualified, nothing drafted', r.disqualified === 1 && r.drafted === 0 && db.tables.marketer_prospect[0].status === 'disqualified');
}
{
  runDeps.approvals = [];
  const db = makeFakeDb(baseTables());
  const r = await runProspecting({ db, deps: runDeps({ llm: llmFor({ is_business: true, fit_score: 2, reasons: 'IT agency' }) }) });
  t('low fit → disqualified', r.disqualified === 1 && r.drafted === 0);
  t('qualify rules: UK needs legal form', !qualifies({ market: 'uk', evidence: {} }, { is_business: true, fit_score: 5 }).ok && qualifies({ market: 'uk', evidence: {} }, { is_business: true, fit_score: 5, legal_form: 'X Ltd' }).ok);
}

console.log('— approval decision —');
const drafted = (over = {}) => ({ id: 'p1', domain: 'acmehomes.ng', company_name: 'Acme Homes', contact_email: 'info@acmehomes.ng', market: 'ng', status: 'drafted', draft_subject: 'Hi', draft_body: 'old body', draft_rejections: 0, ...over });
{
  const db = makeFakeDb(baseTables({ marketer_prospect: [drafted()] }));
  const reply = await onOutreachDecision({ decision: 'approved', payload: { prospectId: 'p1', draftBody: 'edited body' }, feedback: 'ok' }, { db, deps: { now: () => NOW, senderReady: async () => false } });
  const p = db.tables.marketer_prospect[0];
  t('approve → approved with Tosin\'s edit', p.status === 'approved' && p.draft_body.startsWith('edited body\n\n') && p.draft_body.endsWith(', Digital Fusion Labs') && /queued/.test(reply));
  t('reply warns when Zoho not connected', /Zoho/.test(reply));
}
{
  const db = makeFakeDb(baseTables({ marketer_prospect: [drafted()] }));
  await onOutreachDecision({ decision: 'rejected', payload: { prospectId: 'p1' }, feedback: 'too salesy' }, { db, deps: { now: () => NOW } });
  const p = db.tables.marketer_prospect[0];
  t('reject → back to qualified with feedback for redraft', p.status === 'qualified' && p.boss_feedback === 'too salesy' && p.draft_rejections === 1);
  p.status = 'drafted';
  await onOutreachDecision({ decision: 'rejected', payload: { prospectId: 'p1' }, feedback: 'no' }, { db, deps: { now: () => NOW } });
  t('second reject → dropped', p.status === 'disqualified');
}

console.log('— sender —');
const sendDeps = (over = {}) => ({
  now: () => NOW, paused: async () => false, senderReady: async () => true, countRecipientSends: async () => 0, notifyOps: async () => {},
  sendMail: async (m) => { sendDeps.sent.push(m); return { ok: true, messageId: `m${sendDeps.sent.length}` }; }, ...over,
});
{
  sendDeps.sent = [];
  const db = makeFakeDb(baseTables({ marketer_prospect: [drafted({ status: 'approved', approved_at: '2026-12-01T08:00:00Z', draft_body: 'Hello team' })] }));
  const r = await runSendTick({ db, deps: sendDeps() });
  const p = db.tables.marketer_prospect[0];
  t('approved → sent via Zoho with footer', r.sent === 1 && p.status === 'sent' && /unsubscribe/.test(sendDeps.sent[0].html) && p.provider_message_id === 'm1');
  t('every send CCs Boroji by default', sendDeps.sent[0].cc === 'boroji.hopewell@digitafusion.com');
  t('pre-persona draft gets a persona at send and is re-signed', SENDER_PERSONAS.includes(p.sender_persona) && sendDeps.sent[0].html.includes(`${p.sender_persona}, Digital Fusion Labs`));
  t('send logged with prospect_id (feeds cap + 24h rule)', db.tables.outbound_send_log[0].prospect_id === 'p1');
}
{
  sendDeps.sent = [];
  const log = Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, prospect_id: `x${i}`, to_addr: `a${i}@b.ng`, sent_at: '2026-12-01T09:00:00Z' }));
  const db = makeFakeDb(baseTables({
    marketer_config: [{ key: 'icp', value: ICP }, { key: 'limits', value: { ...DEFAULT_LIMITS, go_live_at: '2026-11-30T00:00:00Z' } }],
    outbound_send_log: log, marketer_prospect: [drafted({ status: 'approved' })],
  }));
  const r = await runSendTick({ db, deps: sendDeps() });
  t('daily cap (10 in ramp) stops sends', r.skipped === 'daily cap reached' && sendDeps.sent.length === 0);
}
{
  sendDeps.sent = [];
  const db = makeFakeDb(baseTables({ marketer_suppression: [{ value: 'acmehomes.ng', kind: 'domain' }], marketer_prospect: [drafted({ status: 'approved' })] }));
  const r = await runSendTick({ db, deps: sendDeps() });
  t('suppression re-checked at send time', r.blocked === 1 && sendDeps.sent.length === 0 && db.tables.marketer_prospect[0].status === 'lost');
}
{
  sendDeps.sent = [];
  const db = makeFakeDb(baseTables({ marketer_prospect: [drafted({ status: 'approved' })] }));
  const r = await runSendTick({ db, deps: sendDeps({ now: () => Date.parse('2026-12-05T10:00:00Z') }) });
  t('outside business hours → nothing sent', r.sent === 0 && sendDeps.sent.length === 0);
  const off = await runSendTick({ db, deps: sendDeps({ senderReady: async () => false }) });
  t('Zoho not configured → sender idle', /sender not configured/.test(off.skipped));
}
{
  const db = makeFakeDb(baseTables({ marketer_prospect: [drafted({ status: 'approved' }), drafted({ id: 'p2', domain: 'b.ng', contact_email: 'info@b.ng', status: 'approved' })] }));
  const r = await runSendTick({ db, deps: sendDeps({ sendMail: async () => ({ ok: false, rateLimited: true, error: '429' }) }) });
  const [a, b] = db.tables.marketer_prospect;
  t('Zoho 429 → defer and stop the tick', r.deferred === 1 && a.status === 'approved' && a.next_attempt_at && a.send_claimed_at === null && !b.next_attempt_at);
}

console.log('— replies —');
const sentP = (over = {}) => drafted({ status: 'sent', sent_at: '2026-11-30T10:00:00Z', website: 'https://acmehomes.ng', fit_score: 4, sector: 'real estate', city: 'Lagos', ...over });
{
  const quotedFooter = 'Thanks, sounds interesting!\n\nOn Mon, 30 Nov 2026 DigiFusion wrote:\n> Not relevant? Reply "unsubscribe"';
  t('footer in quoted text does not count as opt-out', replySentiment(quotedFooter) === 'positive' && !/unsubscribe/.test(stripQuoted(quotedFooter)));
  t('sentiments', replySentiment('Please unsubscribe us') === 'unsubscribe' && replySentiment('Not interested, thanks') === 'negative' && replySentiment('I am out of the office until Monday') === 'auto_reply' && replySentiment('What does it cost?') === 'neutral');
}
{
  const db = makeFakeDb(baseTables({ marketer_prospect: [sentP()] }));
  const m = await matchProspectReply({ db, row: { id: 'in1' }, payload: { from: 'Info <INFO@acmehomes.ng>', body: 'Please remove us from your list', subject: 'Re: Hi' }, category: 'other', deps: { now: () => NOW, notifyOps: async () => {} } });
  t('opt-out reply → suppressed, lost, no draft', m.matched && m.skipDraft && db.tables.marketer_prospect[0].lost_reason === 'opted_out' && await isSuppressed(db, 'info@acmehomes.ng'));
}
{
  const jobs = [];
  const db = makeFakeDb(baseTables({ marketer_prospect: [sentP({ sender_persona: 'Laural Peterside' })] }));
  const m = await matchProspectReply({
    db, row: { id: 'in2' }, payload: { from: 'ada@acmehomes.ng', body: "Yes, let's talk next week.", subject: 'Re: Faster replies' },
    category: 'client_enquiry', extracted: { senderName: 'Ada Obi' },
    deps: { now: () => NOW, notifyOps: async () => {}, enqueue: async (j) => { jobs.push(j); return 'job-1'; } },
  });
  const p = db.tables.marketer_prospect[0];
  t('colleague on the same domain is matched', m.matched && p.status === 'replied' && p.reply_inbound_id === 'in2');
  t('positive → lead created (source marketer)', db.tables.leads.length === 1 && db.tables.leads[0].intake_data.source === 'marketer' && p.lead_id === db.tables.leads[0].id);
  t('positive → Nova diagnostic-prep job on the bus', jobs[0]?.agentId === 'nova' && jobs[0].input.action === 'intake_review');
  t('positive → booking draft signed by the same persona', m.persona === 'Laural Peterside' && m.draft.body.endsWith('Laural Peterside, Digital Fusion Labs') && !/Boroji/.test(m.draft.body));
  t('positive → booking follow-up draft with link', /agency\/booking/.test(m.draft.body) && m.draft.body.startsWith('Hi Ada,') && m.draft.subject === 'Re: Faster replies');
}
{
  const db = makeFakeDb(baseTables({ marketer_prospect: [sentP()] }));
  const m = await matchProspectReply({ db, row: { id: 'in3' }, payload: { from: 'info@acmehomes.ng', body: 'What does it cost?' }, category: 'other', deps: { now: () => NOW } });
  t('neutral → drafted as client enquiry by Nexus', m.matched && m.forceCategory === 'client_enquiry' && !m.draft);
  const none = await matchProspectReply({ db, payload: { from: 'stranger@else.ng', body: 'hi' }, category: 'other', deps: { now: () => NOW } });
  t('unknown sender → not matched', none.matched === false);
}
{
  const db = makeFakeDb(baseTables({ marketer_prospect: [drafted({ status: 'drafted' })] }));
  const m = await matchProspectReply({ db, payload: { from: 'info@acmehomes.ng', body: 'interested' }, category: 'other', deps: { now: () => NOW } });
  t('never-emailed prospect is not matched', m.matched === false);
}

console.log('— personas + CC —');
{
  const db = makeFakeDb(baseTables({ marketer_prospect: [] }));
  for (let i = 0; i < 6; i++) db.tables.marketer_prospect.push({ id: `q${i}`, domain: `d${i}.ng`, sender_persona: null });
  const got = [];
  for (const p of db.tables.marketer_prospect) got.push(await ensurePersona(db, p));
  t('balanced round-robin across the 3 personas', got.join('|') === [...SENDER_PERSONAS, ...SENDER_PERSONAS].join('|'));
  const again = await ensurePersona(db, db.tables.marketer_prospect[0]);
  t('persona persists once assigned', again === SENDER_PERSONAS[0] && db.tables.marketer_prospect[0].sender_persona === SENDER_PERSONAS[0]);
  db.tables.marketer_prospect.push({ id: 'q9', domain: 'x.ng', sender_persona: null }, { id: 'q10', domain: 'y.ng', sender_persona: 'Fola Haastrup' });
  t('least-used persona picked next', (await pickBalancedPersona(db)) === 'Laural Peterside');
  t('exactly the three approved names', SENDER_PERSONAS.join('|') === 'Fola Haastrup|Laural Peterside|Femi Philips');
}
{
  const old = `Hello team,\n\nBody.\n\n${REPLY_SIGNATURE}`;
  const s1 = signAsPersona(old, 'Femi Philips');
  t('house signature replaced by persona', s1 === 'Hello team,\n\nBody.\n\nFemi Philips, Digital Fusion Labs');
  t('re-signing is idempotent / switches cleanly', signAsPersona(s1, 'Femi Philips') === s1 && signAsPersona(s1, 'Fola Haastrup').endsWith('\n\nFola Haastrup, Digital Fusion Labs') && !signAsPersona(s1, 'Fola Haastrup').includes('Femi'));
  t('internal agent names still stripped', !/Nexus/.test(signAsPersona('Hi\nNexus here\nThanks', 'Femi Philips')));
  t('signature format', personaSignature('Fola Haastrup') === 'Fola Haastrup, Digital Fusion Labs');
  process.env.MARKETER_CC = 'Ops@DigitaFusion.com'; const c1 = outreachCc();
  process.env.MARKETER_CC = 'none'; const c2 = outreachCc();
  process.env.MARKETER_CC = 'not-an-email'; const c3 = outreachCc();
  delete process.env.MARKETER_CC;
  t('MARKETER_CC override / none / invalid→default', c1 === 'ops@digitafusion.com' && c2 === null && c3 === DEFAULT_CC && outreachCc() === DEFAULT_CC);
}
{
  const db = makeFakeDb(baseTables({ marketer_prospect: [drafted({ sender_persona: 'Femi Philips' })] }));
  await onOutreachDecision({ decision: 'approved', payload: { prospectId: 'p1', draftBody: 'Edited text, no sign-off' } }, { db, deps: { now: () => NOW, senderReady: async () => true } });
  t('Tosin\'s edit keeps the persona sign-off', db.tables.marketer_prospect[0].draft_body === 'Edited text, no sign-off\n\nFemi Philips, Digital Fusion Labs');
}

console.log('— outcomes, opt-out link, schedule, status —');
{
  const jobs = [];
  const db = makeFakeDb(baseTables({ marketer_prospect: [sentP({ status: 'replied', lead_id: 'L1' })], leads: [{ id: 'L1', status: 'new' }] }));
  const r = await setProspectOutcome('p1', 'won', { db, deps: { now: () => NOW, enqueue: async (j) => { jobs.push(j); return `job-${jobs.length}`; } } });
  t('won → Nova AVE phase 1 + Atlas account plan jobs', r.ok && jobs.map((j) => `${j.agentId}:${j.input.action}`).join(',') === 'nova:phase1_diagnose,atlas:prospect_analysis');
  t('won → prospect + lead marked won', db.tables.marketer_prospect[0].status === 'won' && db.tables.leads[0].status === 'won');
}
{
  const db = makeFakeDb(baseTables({ marketer_prospect: [sentP()] }));
  t('bad unsubscribe token refused', !(await unsubscribeProspect('p1', 'nope', { db })).ok);
  const ok = await unsubscribeProspect('p1', unsubscribeToken('p1'), { db });
  t('valid link → suppressed + lost', ok.ok && await isSuppressed(db, 'info@acmehomes.ng') && db.tables.marketer_prospect[0].status === 'lost');
}
{
  const db = makeFakeDb(baseTables());
  const enq = [];
  const deps = { now: () => NOW, enqueue: async (j) => { enq.push(j); db.tables.tasks.push({ id: 'T1', agent_id: 'marketer', type: 'marketer_run', created_at: new Date(NOW).toISOString(), status: 'pending' }); return 'T1'; } };
  const a = await scheduleDailyRun({ db, deps });
  const b = await scheduleDailyRun({ db, deps });
  t('daily run enqueued once per UTC day', a.taskId === 'T1' && b.skipped === 'already scheduled today' && enq.length === 1 && enq[0].agentId === 'marketer');
}
{
  const db = makeFakeDb(baseTables({ marketer_prospect: [drafted(), sentP({ id: 'p9', domain: 'z.ng', replied_at: '2026-11-30T12:00:00Z', reply_sentiment: 'positive' })] }));
  const s = await getMarketerStatus({ db, deps: { now: () => NOW, senderReady: async () => false } });
  const line = formatMarketerStatusLine(s);
  t('briefing line: drafts pending, replies, sender state', s.draftsPending === 1 && s.repliesWeek === 1 && s.positiveWeek === 1 && /sender not connected/.test(line));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
