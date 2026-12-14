/**
 * Bounce detection
 * ================
 * A delivery-failure notice (DSN) lands in the shared inbox like any other mail.
 * This module recognises it, works out whether it is a HARD bounce (the address
 * can never receive mail), and if so:
 *
 *   - adds the address to the suppression list (never emailed again, by any path)
 *   - marks the prospect lost ("bounced") and stops its follow-up sequence
 *   - cancels its waiting follow-up drafts and any pending first-touch card
 *
 * Soft bounces (mailbox full, temporary failure) and delivery blocks (spam /
 * policy: that is OUR reputation, not their address) change nothing about the
 * prospect; they are recorded on the inbound message so they are visible.
 *
 * Wired into nexus.processInboundEmail ahead of classification (so a DSN never
 * costs an LLM call or becomes a "client enquiry"), and into scanBounces() for
 * mail already stored, such as bounces that arrived before this shipped.
 */

import { getSupabase } from '../../supabaseClient.js';
import { normaliseEmail, emailDomain, suppress } from './compliance.js';
import { stopSequence } from './sequence.js';

const DAEMON_FROM = /(mailer-daemon|postmaster|mail delivery (sub)?system|mailerdaemon|delivery[-_ ]status|no-?reply@.*(bounce|mailer)|bounce[sd]?@)/i;
const BOUNCE_SUBJECT = /(undeliver|delivery status notification|delivery (has )?failed|delivery failure|failure notice|returned (mail|to sender)|mail delivery (failed|error)|message (could not be|couldn'?t be|wasn'?t|was not) delivered|not delivered|couldn'?t be delivered|bounce)/i;
const DSN_MARKERS = /(final-recipient|diagnostic-code|action:\s*failed|x-failed-recipients|550[ -]|551[ -]|553[ -]|554[ -]|5\.\d\.\d|the following address|couldn'?t be found|wasn'?t delivered|address not found|user unknown)/i;

const HARD_TEXT = /(user unknown|unknown user|no such user|no such recipient|mailbox (not found|unavailable|does not exist|doesn'?t exist|disabled)|(email )?address (not found|couldn'?t be found|could not be found|does not exist|doesn'?t exist|rejected|not exist)|unknown recipient|recipient (not found|rejected|address rejected|unknown)|invalid (recipient|address|mailbox)|does not exist|account (disabled|has been disabled|is disabled|does not exist)|host not found|domain (not found|does not exist|name not found)|host or domain name not found|no mx|nxdomain|bad destination mailbox|user not found|address unknown)/i;
const SOFT_TEXT = /(mailbox (is )?full|over quota|quota exceeded|insufficient storage|try again|temporar|deferred|connection timed out|too many (messages|connections)|greylist|out of office)/i;
const BLOCK_TEXT = /(spam|blacklist|blocklist|blocked|reputation|policy|denied|not authenticated|spf|dkim|dmarc|rejected due to|poor reputation|rate limit)/i;

/** True when the message is probably a delivery-failure notice. */
export function looksLikeBounce({ from, subject, body } = {}) {
  const f = String(from || ''); const s = String(subject || ''); const b = String(body || '');
  if (DAEMON_FROM.test(f)) return true;
  return BOUNCE_SUBJECT.test(s) && DSN_MARKERS.test(b);
}

function statusCodes(text) {
  const codes = new Set();
  for (const m of text.matchAll(/\bstatus:\s*([245]\.\d{1,3}\.\d{1,3})\b/gi)) codes.add(m[1]);
  for (const m of text.matchAll(/\b[245]\d\d\s*-?\s*([245]\.\d{1,3}\.\d{1,3})\b/g)) codes.add(m[1]);
  for (const m of text.matchAll(/diagnostic-code\s*:\s*(?:smtp\s*;\s*)?(?:\d{3}\s*)?([245]\.\d{1,3}\.\d{1,3})\b/gi)) codes.add(m[1]);
  return [...codes];
}

const OWN_ADDR = /^(mailer-daemon|postmaster|no-?reply|abuse)@/i;

function candidateRecipients(text, { ownDomains }) {
  const found = [];
  const push = (e) => { const n = normaliseEmail(e); if (n && !OWN_ADDR.test(n) && !ownDomains.includes(emailDomain(n)) && !found.includes(n)) found.push(n); };
  for (const m of text.matchAll(/(?:final-recipient|original-recipient)\s*:\s*(?:rfc822\s*;)?\s*<?([^\s<>;]+@[^\s<>;]+)>?/gi)) push(m[1]);
  for (const m of text.matchAll(/x-failed-recipients\s*:\s*([^\n]+)/gi)) for (const e of m[1].split(/[,;\s]+/)) if (e.includes('@')) push(e.replace(/[<>]/g, ''));
  if (!found.length) {
    for (const m of text.matchAll(/(?:delivered to|deliver to|recipient[s]?:?|address(?:es)?:?|failed:?|to)\s*[:"']?\s*<?([A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})>?/gi)) push(m[1]);
  }
  if (!found.length) for (const m of text.matchAll(/[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)) { push(m[0]); if (found.length >= 8) break; }
  return found.slice(0, 8);
}

/**
 * Parse a delivery-failure notice.
 * @returns {{ isBounce:boolean, kind?:'hard'|'soft'|'blocked'|'unknown', status?:string, reason?:string, recipients?:string[] }}
 */
export function parseBounce({ from, subject, body } = {}, { ownDomains = ['digitafusion.com'] } = {}) {
  if (!looksLikeBounce({ from, subject, body })) return { isBounce: false };
  const text = `${subject || ''}\n${body || ''}`.slice(0, 20000);
  const codes = statusCodes(text);
  const recipients = candidateRecipients(text, { ownDomains });
  const diag = (text.match(/diagnostic-code\s*:\s*([^\n]{3,200})/i) || [])[1]
    || (text.match(/\b5\d\d[ -]\d\.\d\.\d[^\n]{0,160}/) || [])[0]
    || (text.match(/(address not found|couldn'?t be found|user unknown|no such user|mailbox [^\n.]{3,40}|wasn'?t delivered[^\n.]{0,80})/i) || [])[0]
    || '';
  const reason = String(diag).replace(/\s+/g, ' ').trim().slice(0, 200);
  const hay = `${reason} ${text}`;
  const delayOnly = /\(delay\)|warning message only|delivery (is )?delayed|still trying/i.test(`${subject || ''} ${String(body || '').slice(0, 600)}`);

  let kind = 'unknown'; let status = codes[0] || null;
  if (delayOnly) return { isBounce: true, kind: 'soft', status, reason: reason || 'delivery delayed', recipients };
  const perm = codes.find((c) => c.startsWith('5.'));
  const temp = codes.find((c) => c.startsWith('4.'));
  const sender = (c) => /^5\.1\.[78]$/.test(c);       // bad SENDER address: our problem, not theirs
  if (perm) {
    status = perm;
    if (sender(perm)) kind = 'blocked';
    else if (/^5\.7\./.test(perm) || /^5\.(3|6)\./.test(perm) && BLOCK_TEXT.test(hay)) kind = BLOCK_TEXT.test(hay) ? 'blocked' : 'soft';
    else if (/^5\.2\.[234]$/.test(perm) || /^5\.4\.7$/.test(perm)) kind = 'soft';    // full / too large / delivery timeout
    else if (/^5\.(1\.\d+|2\.1|4\.\d+)$/.test(perm)) kind = 'hard';   // bad address / disabled mailbox / cannot route
    else kind = HARD_TEXT.test(hay) ? 'hard' : 'unknown';
  } else if (temp) {
    status = temp; kind = 'soft';
  } else if (HARD_TEXT.test(hay) && !SOFT_TEXT.test(hay)) kind = 'hard';
  else if (BLOCK_TEXT.test(hay) && /\b5\d\d\b/.test(hay)) kind = 'blocked';
  else if (SOFT_TEXT.test(hay)) kind = 'soft';
  // "User unknown" text always beats a vague 5.0.0 / 5.3.0 code.
  if (kind === 'unknown' && HARD_TEXT.test(hay) && !BLOCK_TEXT.test(reason)) kind = 'hard';
  return { isBounce: true, kind, status, reason, recipients };
}

const REOPENABLE = ['found', 'qualified', 'drafted', 'approved', 'sent'];

/**
 * Apply a hard bounce to one address. Idempotent.
 * @returns {{ email, suppressed, prospectId?, was?, action }}
 */
export async function applyHardBounce(db, email, { reason = '', now = Date.now() } = {}) {
  const out = { email, suppressed: false, action: 'none' };
  await suppress(db, email, { reason: 'hard_bounce', source: 'bounce' });
  out.suppressed = true;
  const { data, error } = await db.from('marketer_prospect').select('id, status, approval_task_id, lost_reason, domain').eq('contact_email', email);
  if (error) { out.error = error.message; return out; }
  const iso = new Date(now).toISOString();
  for (const p of data || []) {
    out.prospectId = p.id; out.was = p.status;
    if (p.lost_reason === 'bounced') { out.action = 'already_recorded'; continue; }
    const wasDrafted = p.status === 'drafted'; const cardId = p.approval_task_id;
    if (REOPENABLE.includes(p.status)) {
      await db.from('marketer_prospect').update({ status: 'lost', lost_reason: 'bounced', updated_at: iso }).eq('id', p.id);
      out.action = 'marked_lost';
      if (wasDrafted && cardId) {
        await db.from('tasks').update({ status: 'cancelled', output: { decision: 'cancelled', reason: 'address bounced', resolvedAt: iso }, completed_at: iso })
          .eq('id', cardId).eq('status', 'pending');
      }
    } else out.action = 'sequence_stopped';   // replied / won / lost already: do not rewrite the outcome
    await stopSequence(db, p.id, 'bounced', { now });
    await db.from('marketer_prospect').update({ bounced_at: iso }).eq('id', p.id);   // best effort: needs migration 0053
  }
  return out;
}

/**
 * Handle one inbound message if it is a bounce.
 * @returns {{ handled:boolean, kind?, recipients?, results? }}
 */
export async function handleBounceEmail({ db = getSupabase(), row = null, payload, now = Date.now() } = {}) {
  const parsed = parseBounce({ from: payload?.from, subject: payload?.subject, body: payload?.body });
  if (!parsed.isBounce) return { handled: false };
  const results = [];
  if (db && parsed.kind === 'hard') {
    for (const email of parsed.recipients) {
      try { results.push(await applyHardBounce(db, email, { reason: parsed.reason, now })); }
      catch (e) { results.push({ email, error: e.message }); }
    }
  }
  const summary = { kind: parsed.kind, status: parsed.status, reason: parsed.reason, recipients: parsed.recipients, results };
  if (db && row?.id) {
    await db.from('inbound_message').update({ classification: 'notification', status: 'rejected', extracted: { bounce: summary } }).eq('id', row.id);
  }
  return { handled: true, ...summary };
}

/**
 * Re-scan stored inbound mail for bounces nobody has acted on: the one-off catch-up
 * after this ships, and a safety net if the live hook ever misses one.
 * @param {{db?, days?:number, apply?:boolean, now?:number}} opts  apply=false reports without changing anything.
 */
export async function scanBounces({ db = getSupabase(), days = 60, apply = true, now = Date.now() } = {}) {
  if (!db) return { ok: false, error: 'Supabase not configured' };
  const since = new Date(now - days * 86400_000).toISOString();
  const { data, error } = await db.from('inbound_message').select('id, from_addr, subject, body, received_at, extracted').gte('received_at', since).order('received_at', { ascending: false }).limit(1000);
  if (error) return { ok: false, error: error.message };
  const report = { ok: true, apply, scanned: (data || []).length, bounces: 0, hard: 0, soft: 0, blocked: 0, unknown: 0, suppressed: [], items: [] };
  for (const m of data || []) {
    const payload = { from: m.from_addr, subject: m.subject, body: m.body };
    const parsed = parseBounce(payload);
    if (!parsed.isBounce) continue;
    report.bounces++; report[parsed.kind] = (report[parsed.kind] || 0) + 1;
    const item = { id: m.id, receivedAt: m.received_at, kind: parsed.kind, status: parsed.status, recipients: parsed.recipients, reason: parsed.reason };
    if (apply && parsed.kind === 'hard') {
      const r = await handleBounceEmail({ db, row: { id: m.id }, payload, now });
      item.results = r.results;
      for (const x of r.results || []) if (x.suppressed) report.suppressed.push(x.email);
    }
    report.items.push(item);
  }
  return report;
}
