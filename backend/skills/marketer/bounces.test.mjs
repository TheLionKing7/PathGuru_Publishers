/**
 * Run:  node backend/skills/marketer/bounces.test.mjs
 * Bounce detection: classification, hard-bounce suppression, sequence stop, catch-up scan.
 */
import { makeFakeDb } from '../_fakeSupabase.mjs';
import { parseBounce, looksLikeBounce, handleBounceEmail, scanBounces } from './bounces.js';
import { isSuppressed } from './compliance.js';

let pass = 0, fail = 0;
const t = (name, cond) => { cond ? (pass++, console.log('  PASS', name)) : (fail++, console.log('  FAIL', name)); };
const NOW = Date.parse('2026-12-14T09:00:00Z');

// Real Zoho DSN shape (address changed).
const ZOHO_HARD = { from: 'mailer-daemon@mail.zoho.com', subject: 'Undelivered Mail Returned to Sender', body: 'This message was created automatically by mail delivery software.\r\n A message that you sent could not be delivered to one or more of its recipients. This is a permanent error. \r\n\r\ninfo@deadschool.example, ERROR CODE :554 - 5.1.1 <info@deadschool.example>: Recipient address rejected: undeliverable address: Mailbox might be disabled, full, or may not exist on the server. Reason: X1\r\n\r\nReporting-MTA: dns; mx.zohomail.com\r\n\r\nOriginal-Recipient: rfc822; \r\nFinal-Recipient: rfc822; info@deadschool.example\r\nStatus: 554\r\nAction: failed\r\nDiagnostic-Code: 5.1.1 <info@deadschool.example>: Recipient address rejected: undeliverable address: Mailbox might be disabled, full, or may not exist on the server.\r\nRemote-MTA: dns; mx1.example' };
const GMAIL_HARD = { from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>', subject: 'Delivery Status Notification (Failure)', body: 'Address not found\nYour message wasn\'t delivered to nobody@gone.example because the address couldn\'t be found, or is unable to receive mail.\n\nThe response from the remote server was:\n550 5.1.1 The email account that you tried to reach does not exist.\n\nFinal-Recipient: rfc822; nobody@gone.example\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 The email account that you tried to reach does not exist.' };
const FULL = { from: 'postmaster@bigco.example', subject: 'Undeliverable: Hello', body: 'Delivery has failed to these recipients.\nFinal-Recipient: rfc822; ceo@bigco.example\nAction: failed\nStatus: 5.2.2\nDiagnostic-Code: smtp; 552 5.2.2 mailbox full, over quota' };
const TEMP = { from: 'mailer-daemon@mail.zoho.com', subject: 'Undelivered Mail Returned to Sender', body: 'Final-Recipient: rfc822; slow@slow.example\nAction: failed\nStatus: 4.4.1\nDiagnostic-Code: smtp; 421 4.4.1 connection timed out' };
const BLOCKED = { from: 'mailer-daemon@mail.zoho.com', subject: 'Undelivered Mail Returned to Sender', body: 'Final-Recipient: rfc822; it@corp.example\nAction: failed\nStatus: 5.7.1\nDiagnostic-Code: smtp; 550 5.7.1 Message rejected as spam by Content Filtering' };
const SENDER_BAD = { from: 'mailer-daemon@mail.zoho.com', subject: 'Undelivered Mail Returned to Sender', body: 'Final-Recipient: rfc822; it@corp.example\nStatus: 5.1.8\nDiagnostic-Code: smtp; 550 5.1.8 Access denied, bad outbound sender' };
const DELAY = { from: 'mailer-daemon@mail.zoho.com', subject: 'Mail Delivery Status Notification (Delay)', body: 'This message was created automatically by mail delivery system.  THIS IS A WARNING MESSAGE ONLY.  YOU DO NOT NEED TO RESEND YOUR MESSAGE.  The original message was received at Sun, 04 Oct 2026 from enquiries@digitafusion.com\nFinal-Recipient: rfc822; late@late.example' };
const HOST = { from: 'mailer-daemon@mail.zoho.com', subject: 'Undelivered Mail Returned to Sender', body: 'This is a permanent error.  hello@nowhere.example, ERROR CODE :421 - Host not found' };
const HUMAN = { from: 'Ada <ada@client.example>', subject: 'Re: your proposal', body: 'Thanks. We could not be delivered to the office on time, call me.' };
const HUMAN2 = { from: 'tola@client.example', subject: 'Question about delivery status', body: 'What is the delivery status of our order?' };

console.log('— classification —');
{
  const z = parseBounce(ZOHO_HARD);
  t('Zoho 554 5.1.1 → HARD, recipient extracted, own domain excluded', z.isBounce && z.kind === 'hard' && z.status === '5.1.1' && z.recipients.join() === 'info@deadschool.example');
  const g = parseBounce(GMAIL_HARD);
  t('Gmail "address not found" 5.1.1 → HARD', g.kind === 'hard' && g.recipients.join() === 'nobody@gone.example');
  t('mailbox full 5.2.2 → soft (address still valid)', parseBounce(FULL).kind === 'soft');
  t('temporary 4.x.x → soft', parseBounce(TEMP).kind === 'soft');
  t('5.7.1 spam rejection → blocked (our reputation, not their address)', parseBounce(BLOCKED).kind === 'blocked');
  t('5.1.8 bad SENDER address → blocked, never suppresses the recipient', parseBounce(SENDER_BAD).kind === 'blocked');
  t('delay warning is not a failure → soft', parseBounce(DELAY).kind === 'soft');
  t('"Host not found" with no status code → hard', parseBounce(HOST).kind === 'hard' && parseBounce(HOST).recipients.join() === 'hello@nowhere.example');
  t('ordinary human mail is not a bounce, even with delivery words', !looksLikeBounce(HUMAN) && !looksLikeBounce(HUMAN2) && !parseBounce(HUMAN).isBounce);
}

console.log('— handling —');
const prospect = (over = {}) => ({ id: 'p1', domain: 'deadschool.example', company_name: 'Dead School', contact_email: 'info@deadschool.example', status: 'sent', sent_at: '2026-12-02T09:00:00Z', ...over });
const tables = (extra = {}) => ({ marketer_prospect: [prospect()], marketer_followup: [], marketer_suppression: [], inbound_message: [{ id: 'in1', from_addr: ZOHO_HARD.from, subject: ZOHO_HARD.subject, body: ZOHO_HARD.body, received_at: '2026-12-01T09:10:00Z', classification: null, status: 'received' }], tasks: [], ...extra });
{
  const db = makeFakeDb(tables({ marketer_followup: [{ id: 'f1', prospect_id: 'p1', step: 1, status: 'drafted', approval_task_id: 't1' }, { id: 'f2', prospect_id: 'p1', step: 2, status: 'approved' }], tasks: [{ id: 't1', status: 'pending' }] }));
  const r = await handleBounceEmail({ db, row: { id: 'in1' }, payload: ZOHO_HARD, now: NOW });
  const p = db.tables.marketer_prospect[0];
  t('hard bounce: address suppressed (no email path can reach it again)', r.handled && await isSuppressed(db, 'info@deadschool.example'));
  t('hard bounce: prospect lost/bounced and sequence stopped', p.status === 'lost' && p.lost_reason === 'bounced' && p.sequence_status === 'stopped' && p.sequence_stop_reason === 'bounced' && p.bounced_at);
  t('hard bounce: waiting follow-ups and their Slack card cancelled', db.tables.marketer_followup.every((f) => f.status === 'cancelled') && db.tables.tasks[0].status === 'cancelled');
  const m = db.tables.inbound_message[0];
  t('the DSN is stored as a rejected notification, not drafted as a client enquiry', m.classification === 'notification' && m.status === 'rejected' && m.extracted.bounce.kind === 'hard');
  const again = await handleBounceEmail({ db, row: { id: 'in1' }, payload: ZOHO_HARD, now: NOW });
  t('idempotent on redelivery', again.results[0].action === 'already_recorded' && new Set(db.tables.marketer_suppression.map((x) => x.value)).size === 1);
}
{
  const db = makeFakeDb(tables());
  const r = await handleBounceEmail({ db, row: { id: 'in1' }, payload: { ...FULL, body: FULL.body.replace('ceo@bigco.example', 'info@deadschool.example') }, now: NOW });
  t('soft bounce changes nothing about the prospect', r.handled && r.kind === 'soft' && db.tables.marketer_prospect[0].status === 'sent' && !db.tables.marketer_suppression.length);
}
{
  const db = makeFakeDb(tables({ marketer_prospect: [prospect({ status: 'replied' })] }));
  await handleBounceEmail({ db, row: { id: 'in1' }, payload: ZOHO_HARD, now: NOW });
  t('a replied/won prospect keeps its outcome; the address is still suppressed and the sequence stopped', db.tables.marketer_prospect[0].status === 'replied' && db.tables.marketer_prospect[0].sequence_status === 'stopped' && await isSuppressed(db, 'info@deadschool.example'));
}
{
  const db = makeFakeDb(tables({ marketer_prospect: [prospect({ status: 'drafted', approval_task_id: 't9' })], tasks: [{ id: 't9', status: 'pending' }] }));
  await handleBounceEmail({ db, row: { id: 'in1' }, payload: ZOHO_HARD, now: NOW });
  t('a bounce on a not-yet-sent draft cancels its approval card', db.tables.tasks[0].status === 'cancelled' && db.tables.marketer_prospect[0].status === 'lost');
}
{
  const db = makeFakeDb(tables({ marketer_prospect: [] }));
  const r = await handleBounceEmail({ db, row: { id: 'in1' }, payload: ZOHO_HARD, now: NOW });
  t('bounce for an address that is not a Marketer prospect: still suppressed, nothing else touched', r.handled && await isSuppressed(db, 'info@deadschool.example'));
}
{
  const db = makeFakeDb(tables());
  const r = await handleBounceEmail({ db, row: { id: 'in1' }, payload: HUMAN, now: NOW });
  t('non-bounce mail is left alone', !r.handled && db.tables.inbound_message[0].classification === null);
}

console.log('— catch-up scan —');
{
  const db = makeFakeDb(tables({
    inbound_message: [
      { id: 'a', from_addr: ZOHO_HARD.from, subject: ZOHO_HARD.subject, body: ZOHO_HARD.body, received_at: '2026-12-01T09:10:00Z', status: 'received', classification: 'notification' },
      { id: 'b', from_addr: DELAY.from, subject: DELAY.subject, body: DELAY.body, received_at: '2026-12-02T09:10:00Z', status: 'received' },
      { id: 'c', from_addr: 'ada@client.example', subject: 'Hello', body: 'Hi', received_at: '2026-12-02T09:10:00Z', status: 'received' },
      { id: 'old', from_addr: ZOHO_HARD.from, subject: ZOHO_HARD.subject, body: ZOHO_HARD.body, received_at: '2025-01-01T00:00:00Z', status: 'received' },
    ],
  }));
  const dry = await scanBounces({ db, days: 60, apply: false, now: NOW });
  t('dry run reports bounces and changes nothing', dry.bounces === 2 && dry.hard === 1 && dry.soft === 1 && db.tables.marketer_suppression.length === 0 && db.tables.marketer_prospect[0].status === 'sent');
  const live = await scanBounces({ db, days: 60, apply: true, now: NOW });
  t('apply: hard bounce already in the inbox is suppressed and its prospect stopped (the one-off catch-up)', live.suppressed.join() === 'info@deadschool.example' && db.tables.marketer_prospect[0].lost_reason === 'bounced');
  t('scan window respected (older mail ignored)', live.scanned === 3);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
