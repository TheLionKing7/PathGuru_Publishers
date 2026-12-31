/**
 * Run:  node backend/skills/marketer/sequence.test.mjs
 * Follow-up sequence: planning, approval, threaded sending, caps, campaigns, stop rules, batch approval.
 */
import { makeFakeDb } from '../_fakeSupabase.mjs';
import { DEFAULT_LIMITS, DEFAULT_SEQUENCE, DEFAULT_CAMPAIGNS, campaignList, campaignFor, inCampaignWindow, loadConfig } from './config.js';
import {
  anchorMs, stepsFor, inSequence, planFollowups, onFollowupDecision, stopSequence, followupSubject, buildFollowupPrompt,
} from './sequence.js';
import { runSendTick, matchProspectReply, setProspectOutcome, unsubscribeProspect } from './marketer.js';
import { isSuppressed, unsubscribeToken } from './compliance.js';
import { handleSlackBlockAction } from '../slackApprovals.js';
import { listPendingMarketerApprovals, batchApprove, buildBatchCard, decodeBatchValue, encodeBatchValue, postBatchApprovalCard } from './batchApprove.js';

let pass = 0, fail = 0;
const t = (name, cond) => { cond ? (pass++, console.log('  PASS', name)) : (fail++, console.log('  FAIL', name)); };
process.env.CRON_SECRET = 'test-secret';
process.env.MARKETER_ENABLED = '1';
delete process.env.MARKETER_DAILY_CAP; delete process.env.MARKETER_POSTAL_ADDRESS; delete process.env.MARKETER_CC;
delete process.env.MARKETER_FOLLOWUP_AUTOSEND; delete process.env.MARKETER_CAMPAIGNS;

const DAY = 86400000;
const NOW = Date.parse('2026-12-01T09:00:00Z');           // Tuesday 10:00 Lagos (inside the schools window)
const iso = (ms) => new Date(ms).toISOString();
const LIMITS = { ...DEFAULT_LIMITS, go_live_at: iso(NOW - 3 * DAY) };
const tables = (extra = {}) => ({
  marketer_config: [{ key: 'limits', value: LIMITS }],
  marketer_prospect: [], marketer_followup: [], marketer_suppression: [], outbound_send_log: [], tasks: [], intake_submission: [],
  ...extra,
});
const sentProspect = (over = {}) => ({
  id: 'p1', domain: 'greenfield.sch.ng', company_name: 'Greenfield School', contact_email: 'info@greenfield.sch.ng', contact_name: null,
  market: 'ng', sector: 'school', city: 'Lagos', status: 'sent', sent_at: iso(NOW - 4 * DAY), provider_message_id: 'orig-1',
  sender_persona: 'Fola Haastrup', draft_subject: 'A free diagnostic for Greenfield', draft_body: 'Hello Greenfield team, ...', ...over,
});
const llm = async () => JSON.stringify({ body: 'Hello Greenfield team,\n\nJust checking you saw our note about the free diagnostic. Happy to find a time that suits you.' });
const approvals = [];
const planDeps = (over = {}) => ({
  now: () => NOW, paused: async () => false, llm, notifyOps: async () => {},
  createApproval: async (a) => { approvals.push(a); return { approvalId: 'task-' + approvals.length }; }, ...over,
});
const sent = [];
const sendDeps = (over = {}) => ({
  now: () => NOW, paused: async () => false, senderReady: async () => true, countRecipientSends: async () => 0, notifyOps: async () => {},
  sendMail: async (m) => { sent.push({ kind: 'new', ...m }); return { ok: true, messageId: 'new-' + sent.length }; },
  replyMail: async (m) => { sent.push({ kind: 'reply', ...m }); return { ok: true, messageId: 'rep-' + sent.length }; }, ...over,
});

console.log('— config + campaigns —');
{
  t('defaults: steps 3/7/14, auto-send OFF', JSON.stringify(stepsFor(DEFAULT_SEQUENCE)) === '[3,7,14]' && DEFAULT_SEQUENCE.auto_send_followups === false);
  const camps = campaignList(DEFAULT_CAMPAIGNS);
  const c = camps[0];
  t('schools campaign: 10/day Mon–Thu 9–11 Lagos', c.name === 'schools' && c.daily_cap === 10 && c.send_days.join() === '1,2,3,4' && c.window_start_hour === 9 && c.window_end_hour === 11);
  t('campaign matches school sectors only', campaignFor({ sector: 'High school' }, camps) && !campaignFor({ sector: 'logistics' }, camps) && !campaignFor({ sector: null }, camps));
  t('window open Tue 10:00 Lagos', inCampaignWindow(c, NOW));
  t('window closed Tue 11:00 Lagos', !inCampaignWindow(c, Date.parse('2026-12-01T10:00:00Z')));
  t('window closed Tue 08:00 Lagos', !inCampaignWindow(c, Date.parse('2026-12-01T07:00:00Z')));
  t('window closed Friday 10:00 Lagos', !inCampaignWindow(c, Date.parse('2026-12-04T09:00:00Z')));
  const db = makeFakeDb(tables({ marketer_config: [{ key: 'limits', value: LIMITS }, { key: 'sequence', value: { steps_days: [2, 5] } }, { key: 'campaigns', value: { s: { sector_match: 'school', daily_cap: 3 } } }] }));
  const cfg = await loadConfig(db);
  t('config rows override the defaults', stepsFor(cfg.sequence).join() === '2,5' && cfg.campaigns[0].daily_cap === 3 && cfg.campaigns[0].window_start_hour === 9);
  t('anchor: manual first touch beats sent_at', anchorMs({ first_touch_at: '2026-11-20T09:00:00Z', sent_at: '2026-12-01T09:00:00Z' }) === Date.parse('2026-11-20T09:00:00Z'));
  t('inSequence: only sent, not stopped', inSequence(sentProspect()) && !inSequence(sentProspect({ status: 'replied' })) && !inSequence(sentProspect({ sequence_status: 'stopped' })));
  t('subject keeps the thread: Re: <original>', followupSubject(sentProspect()) === 'Re: A free diagnostic for Greenfield' && followupSubject(sentProspect({ draft_subject: 'Re: Hi' })) === 'Re: Hi');
  t('manual proposals are described as such in the prompt', /proposal by email/.test(buildFollowupPrompt(sentProspect({ first_touch_source: 'manual' }), { step: 1, steps: 3, dueDay: 3 })));
}

console.log('— planning —');
{
  approvals.length = 0;
  const db = makeFakeDb(tables({ marketer_prospect: [sentProspect()] }));
  const r = await planFollowups({ db, deps: planDeps() });
  const f = db.tables.marketer_followup;
  t('day-4 prospect → follow-up 1 drafted + one approval card', r.drafted === 1 && f.length === 1 && f[0].step === 1 && f[0].status === 'drafted' && approvals.length === 1);
  t('approval is the follow-up type and carries thread + cc info', approvals[0].approvalType === 'marketer_followup' && approvals[0].payload.threaded === true && approvals[0].payload.cc === 'boroji.hopewell@digitafusion.com' && approvals[0].payload.step === 1);
  t('draft is signed by the prospect\'s persona with the thread subject', /Fola Haastrup, Digital Fusion Labs/.test(f[0].draft_body) && f[0].draft_subject === 'Re: A free diagnostic for Greenfield');
  t('approval task id stored on the row', f[0].approval_task_id === 'task-1');
  await planFollowups({ db, deps: planDeps() });
  t('re-run is idempotent: no duplicate draft/card', db.tables.marketer_followup.length === 1 && approvals.length === 1);
}
{
  approvals.length = 0;
  const db = makeFakeDb(tables({ marketer_prospect: [sentProspect({ sent_at: iso(NOW - 8 * DAY) })] }));
  await planFollowups({ db, deps: planDeps() });
  const f = db.tables.marketer_followup;
  t('day-8 prospect → only step 2 drafted, step 1 skipped (never sent late)', f.find((x) => x.step === 2)?.status === 'drafted' && f.find((x) => x.step === 1)?.status === 'skipped' && approvals.length === 1);
}
{
  approvals.length = 0;
  const db = makeFakeDb(tables({ marketer_prospect: [sentProspect({ sent_at: iso(NOW - 2 * DAY) })] }));
  const r = await planFollowups({ db, deps: planDeps() });
  t('day-2 prospect: nothing due yet', r.drafted === 0 && db.tables.marketer_followup.length === 0);
}
{
  approvals.length = 0;
  const db = makeFakeDb(tables({ marketer_prospect: [sentProspect({ id: 'old', sent_at: iso(NOW - 40 * DAY) }), sentProspect({ id: 'man', domain: 'x.ng', contact_email: 'a@x.ng', first_touch_at: iso(NOW - 15 * DAY), first_touch_source: 'manual', sent_at: iso(NOW - 15 * DAY) })] }));
  await planFollowups({ db, deps: planDeps() });
  const man = db.tables.marketer_followup.filter((x) => x.prospect_id === 'man');
  t('manual proposal from 15 days ago → day-14 close-note due', man.some((x) => x.step === 3 && x.status === 'drafted'));
  t('prospect overdue by more than 21 days is dropped, not chased', db.tables.marketer_followup.filter((x) => x.prospect_id === 'old').every((x) => x.status === 'skipped') && db.tables.marketer_prospect[0].sequence_status === 'completed');
}
{
  approvals.length = 0;
  const db = makeFakeDb(tables({
    marketer_prospect: [sentProspect({ id: 'a' }), sentProspect({ id: 'b', domain: 'b.ng', contact_email: 'i@b.ng' }), sentProspect({ id: 'c', domain: 'c.ng', contact_email: 'i@c.ng', sequence_status: 'stopped' }), sentProspect({ id: 'd', domain: 'd.ng', contact_email: 'i@d.ng', status: 'replied' })],
    marketer_suppression: [{ value: 'i@b.ng', kind: 'email' }],
  }));
  await planFollowups({ db, deps: planDeps() });
  const ids = db.tables.marketer_followup.map((x) => x.prospect_id);
  t('suppressed, stopped and replied prospects get nothing', ids.join() === 'a' && db.tables.marketer_prospect.find((p) => p.id === 'b').sequence_status === 'stopped');
}
{
  approvals.length = 0;
  const db = makeFakeDb(tables({
    marketer_prospect: [sentProspect()],
    intake_submission: [{ work_email: 'someone@greenfield.sch.ng', company_website: 'https://greenfield.sch.ng', booked_at: iso(NOW - DAY) }],
  }));
  await planFollowups({ db, deps: planDeps() });
  t('a booking since the first touch stops the sequence', db.tables.marketer_followup.length === 0 && db.tables.marketer_prospect[0].sequence_stop_reason === 'booked');
}
{
  approvals.length = 0;
  const db = makeFakeDb(tables({ marketer_prospect: [sentProspect()] }));
  const r1 = await planFollowups({ db, deps: planDeps({ paused: async () => true }) });
  process.env.MARKETER_ENABLED = '0'; const r2 = await planFollowups({ db, deps: planDeps() }); process.env.MARKETER_ENABLED = '1';
  t('paused / disabled → nothing drafted', /paused/.test(r1.skipped_reason) && /disabled/.test(r2.skipped_reason) && db.tables.marketer_followup.length === 0);
}
{
  approvals.length = 0;
  const db = makeFakeDb(tables({ marketer_prospect: [sentProspect()] }));
  process.env.MARKETER_FOLLOWUP_AUTOSEND = '1';
  await planFollowups({ db, deps: planDeps() });
  delete process.env.MARKETER_FOLLOWUP_AUTOSEND;
  t('auto-send flag ON → queued without a card', db.tables.marketer_followup[0].status === 'approved' && db.tables.marketer_followup[0].auto_approved === true && approvals.length === 0);
}

console.log('— approval decision —');
{
  approvals.length = 0;
  const db = makeFakeDb(tables({ marketer_prospect: [sentProspect()] }));
  await planFollowups({ db, deps: planDeps() });
  const f = db.tables.marketer_followup[0];
  const reply = await onFollowupDecision({ decision: 'approved', payload: { followupId: f.id, draftBody: 'Edited note.' }, feedback: 'ok' }, { db, deps: { now: () => NOW } });
  t('approve → approved with Tosin\'s edit, re-signed', f.status === 'approved' && /^Edited note\./.test(f.draft_body) && /Fola Haastrup, Digital Fusion Labs/.test(f.draft_body) && /queued/.test(reply));
  await onFollowupDecision({ decision: 'rejected', payload: { followupId: f.id }, feedback: 'x' }, { db, deps: { now: () => NOW } });
  t('late decision on an already-approved follow-up is a no-op', f.status === 'approved');
}
{
  approvals.length = 0;
  const db = makeFakeDb(tables({ marketer_prospect: [sentProspect()] }));
  await planFollowups({ db, deps: planDeps() });
  const f = db.tables.marketer_followup[0];
  await onFollowupDecision({ decision: 'rejected', payload: { followupId: f.id }, feedback: 'too pushy' }, { db, deps: { now: () => NOW } });
  t('reject → redraft with the note', f.status === 'redraft' && f.boss_feedback === 'too pushy' && f.draft_rejections === 1);
  await planFollowups({ db, deps: planDeps() });
  t('redraft re-uses the row and posts a new card', f.status === 'drafted' && db.tables.marketer_followup.length === 1 && approvals.length === 2);
  await onFollowupDecision({ decision: 'rejected', payload: { followupId: f.id }, feedback: 'no' }, { db, deps: { now: () => NOW } });
  t('second reject drops it', f.status === 'cancelled');
}

console.log('— sending —');
const approvedFollowup = (over = {}) => ({ id: 'f1', prospect_id: 'p1', step: 1, due_day: 3, status: 'approved', approved_at: iso(NOW - 3600000), draft_subject: 'Re: A free diagnostic for Greenfield', draft_body: 'Hello team,\n\nA quick nudge.\n\nFola Haastrup, Digital Fusion Labs', send_attempts: 0, ...over });
{
  sent.length = 0;
  const db = makeFakeDb(tables({ marketer_prospect: [sentProspect()], marketer_followup: [approvedFollowup()] }));
  const r = await runSendTick({ db, deps: sendDeps() });
  const f = db.tables.marketer_followup[0];
  t('approved follow-up goes out as a threaded REPLY to the original message', r.sent === 1 && r.followups === 1 && sent[0].kind === 'reply' && sent[0].messageId === 'orig-1');
  t('same recipient, Boroji on CC, footer with opt-out link', sent[0].to === 'info@greenfield.sch.ng' && sent[0].cc === 'boroji.hopewell@digitafusion.com' && /unsubscribe\?p=p1/.test(sent[0].html));
  t('row marked sent and the send is logged (counts toward the cap)', f.status === 'sent' && f.threaded === true && db.tables.outbound_send_log.length === 1 && db.tables.outbound_send_log[0].prospect_id === 'p1');
}
{
  sent.length = 0;
  const db = makeFakeDb(tables({ marketer_prospect: [sentProspect({ provider_message_id: null })], marketer_followup: [approvedFollowup()] }));
  await runSendTick({ db, deps: sendDeps() });
  t('no original message id → a fresh "Re:" message instead', sent[0].kind === 'new' && /^Re:/.test(sent[0].subject));
}
{
  sent.length = 0;
  const db = makeFakeDb(tables({ marketer_prospect: [sentProspect()], marketer_followup: [approvedFollowup()] }));
  let calls = 0;
  await runSendTick({ db, deps: sendDeps({ replyMail: async () => { calls++; return { ok: false, status: 404, error: 'not found' }; } }) });
  t('original not replyable (404) → falls back to a new message', calls === 1 && sent[0].kind === 'new' && db.tables.marketer_followup[0].status === 'sent' && db.tables.marketer_followup[0].threaded === false);
}
{
  sent.length = 0;
  const log = Array.from({ length: 9 }, (_, i) => ({ id: 's' + i, prospect_id: 'x' + i, to_addr: i + '@b.ng', sent_at: iso(NOW - 3600000) }));
  const db = makeFakeDb(tables({
    marketer_prospect: [sentProspect(), { id: 'q1', domain: 'q.ng', company_name: 'Q', contact_email: 'info@q.ng', market: 'ng', sector: 'logistics', status: 'approved', approved_at: iso(NOW - 7200000), draft_body: 'Hello', draft_subject: 'Hi' }],
    marketer_followup: [approvedFollowup()], outbound_send_log: log,
  }));
  const r = await runSendTick({ db, deps: sendDeps() });
  t('follow-ups share the daily cap: with 1 slot left the follow-up goes first, the first touch waits', sent.length === 1 && sent[0].kind === 'reply' && r.skipped === 'daily cap reached' && db.tables.marketer_prospect[1].status === 'approved');
}
{
  sent.length = 0;
  const db = makeFakeDb(tables({ marketer_prospect: [sentProspect()], marketer_followup: [approvedFollowup()] }));
  const r = await runSendTick({ db, deps: sendDeps({ now: () => Date.parse('2026-12-01T10:00:00Z') }) });   // 11:00 Lagos
  t('schools campaign window (9–11 Lagos) holds the follow-up; it stays queued', sent.length === 0 && db.tables.marketer_followup[0].status === 'approved' && r.sent === 0);
  const r2 = await runSendTick({ db, deps: sendDeps({ now: () => Date.parse('2026-12-04T09:00:00Z') }) });   // Friday
  t('and Friday is outside the Mon–Thu school days', sent.length === 0 && r2.sent === 0);
}
{
  sent.length = 0;
  const log = Array.from({ length: 3 }, (_, i) => ({ id: 's' + i, prospect_id: 'x' + i, to_addr: i + '@b.ng', sent_at: iso(NOW - 3600000) }));
  const mk = (n) => ({ id: 'x' + n, domain: n + '.sch.ng', contact_email: 'i@' + n + '.sch.ng', market: 'ng', sector: 'school', status: 'sent' });
  const db = makeFakeDb(tables({
    marketer_config: [{ key: 'limits', value: { ...LIMITS, daily_cap_override: 30 } }, { key: 'campaigns', value: { schools: { sector_match: 'school', daily_cap: 3, send_days: [1, 2, 3, 4], window_start_hour: 9, window_end_hour: 11 } } }],
    marketer_prospect: [sentProspect(), mk(0), mk(1), mk(2)], marketer_followup: [approvedFollowup()], outbound_send_log: log,
  }));
  const r = await runSendTick({ db, deps: sendDeps() });
  t('campaign daily cap (3 school sends today) holds the follow-up', sent.length === 0 && r.sent === 0 && db.tables.marketer_followup[0].status === 'approved');
}
{
  sent.length = 0;
  const db = makeFakeDb(tables({ marketer_prospect: [sentProspect({ sector: 'logistics' })], marketer_followup: [approvedFollowup()] }));
  await runSendTick({ db, deps: sendDeps({ now: () => Date.parse('2026-12-04T09:00:00Z') }) });   // Friday, non-school
  t('non-school follow-ups are not bound by the school days', sent.length === 1);
}
{
  sent.length = 0;
  const db = makeFakeDb(tables({ marketer_prospect: [sentProspect()], marketer_followup: [approvedFollowup()], marketer_suppression: [{ value: 'info@greenfield.sch.ng', kind: 'email' }] }));
  await runSendTick({ db, deps: sendDeps() });
  t('suppression is re-checked at send: nothing goes, sequence stops', sent.length === 0 && db.tables.marketer_followup[0].status === 'cancelled' && db.tables.marketer_prospect[0].sequence_status === 'stopped');
}
{
  sent.length = 0;
  const db = makeFakeDb(tables({ marketer_prospect: [sentProspect({ status: 'replied' })], marketer_followup: [approvedFollowup()] }));
  await runSendTick({ db, deps: sendDeps() });
  t('prospect replied after approval: follow-up cancelled, not sent', sent.length === 0 && db.tables.marketer_followup[0].status === 'cancelled');
}
{
  sent.length = 0;
  const db = makeFakeDb(tables({ marketer_prospect: [sentProspect()], marketer_followup: [approvedFollowup()] }));
  const r = await runSendTick({ db, deps: sendDeps({ sendMail: async () => ({ ok: false, status: 500, error: 'boom' }), replyMail: async () => ({ ok: false, status: 500, error: 'boom' }) }) });
  const f = db.tables.marketer_followup[0];
  t('send failure → backoff and retry count, no duplicate', r.sent === 0 && f.status === 'approved' && f.send_attempts === 1 && f.next_attempt_at && f.send_claimed_at == null);
}
{
  sent.length = 0;
  const db = makeFakeDb(tables({ marketer_prospect: [sentProspect()], marketer_followup: [approvedFollowup()] }));
  const r = await runSendTick({ db, deps: sendDeps({ countRecipientSends: async () => 1 }) });
  t('one email per recipient per 24h is respected', sent.length === 0 && r.sent === 0);
}
{
  sent.length = 0;
  const db = makeFakeDb(tables({ marketer_prospect: [sentProspect()] }));
  delete db.tables.marketer_followup;
  db.from = ((orig) => (tbl) => tbl === 'marketer_followup' ? { select: () => ({ limit: async () => ({ data: null, error: { message: 'relation does not exist' } }) }) } : orig(tbl))(db.from);
  const r = await runSendTick({ db, deps: sendDeps() });
  t('migration 0053 not applied → send tick still works (degrades quietly)', r.followups === 0 && !r.errors.length);
}

console.log('— stop rules —');
{
  approvals.length = 0;
  const db = makeFakeDb(tables({ marketer_prospect: [sentProspect()], tasks: [{ id: 'task-1', type: 'pending_approval', status: 'pending' }] }));
  await planFollowups({ db, deps: planDeps() });
  db.tables.marketer_followup[0].approval_task_id = 'task-1';
  const m = await matchProspectReply({ db, row: { id: 'in1' }, payload: { from: 'Principal <info@greenfield.sch.ng>', body: 'Thanks, we are interested. Call us.', subject: 'Re: A free diagnostic for Greenfield' }, category: 'client_enquiry', deps: { now: () => NOW, notifyOps: async () => {}, llm: async () => '{}' } });
  t('a reply stops the sequence and cancels the waiting draft and its card', m.matched && db.tables.marketer_prospect[0].sequence_status === 'stopped' && db.tables.marketer_followup[0].status === 'cancelled' && db.tables.tasks[0].status === 'cancelled');
}
{
  const db = makeFakeDb(tables({ marketer_prospect: [sentProspect()] }));
  const m = await matchProspectReply({ db, row: { id: 'in1' }, payload: { from: 'info@greenfield.sch.ng', body: 'I am out of the office until Monday. This is an automatic reply.', subject: 'Automatic reply: A free diagnostic' }, category: 'notification', deps: { now: () => NOW, notifyOps: async () => {} } });
  t('an out-of-office auto-reply does NOT stop the sequence', m.sentiment === 'auto_reply' && db.tables.marketer_prospect[0].sequence_status !== 'stopped' && db.tables.marketer_prospect[0].status === 'sent');
}
{
  const db = makeFakeDb(tables({ marketer_prospect: [sentProspect()], marketer_followup: [{ id: 'f9', prospect_id: 'p1', step: 1, status: 'drafted' }] }));
  await unsubscribeProspect('p1', unsubscribeToken('p1'), { db });
  t('unsubscribe stops the sequence', db.tables.marketer_prospect[0].sequence_status === 'stopped' && db.tables.marketer_followup[0].status === 'cancelled' && await isSuppressed(db, 'info@greenfield.sch.ng'));
}
{
  const db = makeFakeDb(tables({ marketer_prospect: [sentProspect()], marketer_followup: [{ id: 'f9', prospect_id: 'p1', step: 1, status: 'approved' }] }));
  await setProspectOutcome('p1', 'won', { db });
  t('marking won stops the sequence', db.tables.marketer_prospect[0].sequence_stop_reason === 'won' && db.tables.marketer_followup[0].status === 'cancelled');
}
{
  const db = makeFakeDb(tables({ marketer_prospect: [sentProspect()] }));
  const r = await stopSequence(db, 'nope', 'x');
  t('stopSequence never throws', r.cancelled === 0);
}

console.log('— batch approval —');
{
  const U1 = '11111111-1111-4111-8111-111111111111', U2 = '22222222-2222-4222-8222-222222222222', U3 = '33333333-3333-4333-8333-333333333333', U4 = '44444444-4444-4444-8444-444444444444';
  const mkTask = (id, type, over = {}) => ({ id, type: 'pending_approval', status: 'pending', title: id, created_at: '2026-12-01T08:00:00Z', input: { approvalType: type, subject: id, payload: { company: 'Co ' + id, to: id + '@x.ng', draftSubject: 'S ' + id, step: 1, steps: 3, ...over } } });
  const db = makeFakeDb(tables({ tasks: [mkTask(U1, 'marketer_outreach'), mkTask(U2, 'marketer_followup'), mkTask(U3, 'blog_post'), { ...mkTask(U4, 'marketer_outreach'), status: 'completed' }] }));
  const items = await listPendingMarketerApprovals(db);
  t('lists pending Marketer approvals only (first touches + follow-ups)', items.map((i) => i.id).join() === U1 + ',' + U2);
  const card = buildBatchCard(items);
  const btn = card.find((b) => b.type === 'actions').elements[0];
  t('card has ONE button whose value is exactly the listed ids', btn.action_id === 'approve_batch' && decodeBatchValue(btn.value).join() === U1 + ',' + U2 && /Approve all 2/.test(btn.text.text));
  t('batch value rejects junk and caps ids', decodeBatchValue('nope').length === 0 && decodeBatchValue(encodeBatchValue([U1, 'bad id!', U1])).join() === U1);
  const decided = [];
  const r = await batchApprove({ ids: [U1, U2, 'zzzzzzzz-zz'], decidedBy: 'tosin', decide: async (id, d, note) => { decided.push([id, d, note]); return id === 'zzzzzzzz-zz' ? { handled: false, error: 'not found' } : { handled: true, approval: { approvalType: 'marketer_outreach' } }; } });
  t('approves each listed id via the normal decision path; already-decided ids are skipped', r.approved === 2 && r.skipped === 1 && decided.every(([, d]) => d === 'approve') && /tosin/.test(decided[0][2]));
  let posted = 0;
  const p1 = await postBatchApprovalCard({ db, post: async () => { posted++; return { ok: true }; } });
  const p2 = await postBatchApprovalCard({ db, post: async () => { posted++; return { ok: true }; } });
  t('card posts once for a given set of drafts, not on every run', p1.posted && !p2.posted && posted === 1);
  const one = makeFakeDb(tables({ tasks: [mkTask(U1, 'marketer_outreach')] }));
  t('no card for a single draft', !(await postBatchApprovalCard({ db: one, post: async () => ({ ok: true }) })).posted);
}

console.log('— slack batch button —');
{
  process.env.SLACK_OWNER_USER_ID = 'UOWNER';
  const U = '11111111-1111-4111-8111-111111111111';
  const stranger = await handleSlackBlockAction({ user: { id: 'USTRANGER', username: 'x' }, channel: { id: 'C1' }, message: { ts: '1' }, actions: [{ action_id: 'approve_batch', value: 'batch:' + U }] });
  t('batch button is owner-only when SLACK_OWNER_USER_ID is set', stranger.results[0].error === 'owner only' && stranger.results[0].handled === false);
  const owner = await handleSlackBlockAction({ user: { id: 'UOWNER', username: 'tosin' }, channel: { id: 'C1' }, message: { ts: '1' }, actions: [{ action_id: 'approve_batch', value: 'batch:' + U }] });
  t('owner click runs the batch (nothing pending here, so nothing approved) without throwing', owner.ok && owner.results[0].actionId === 'approve_batch' && owner.results[0].approved === 0);
  delete process.env.SLACK_OWNER_USER_ID;
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
