/**
 * Email transport — Zoho Mail API in place of Make.com
 * ====================================================
 * Two jobs Make used to do for the enquiries@ mailbox, now done in-house:
 *
 *   OUTBOUND  approved reply drafts (inbound_message.status = 'approved') are
 *             sent as threaded Zoho replies from ZOHO_FROM, CC'ing Boroji.
 *             The approval gate is unchanged: only rows a human approved are
 *             ever claimed, through the same listApprovedDrafts() Make polled
 *             (pause flag, atomic claim, 3-attempt limit, 1/recipient/day cap).
 *   INBOUND   the inbox is polled through the Zoho API and each new message is
 *             queued as webhook_queue kind 'inbound_email' with
 *             dedupe_key = Zoho messageId — the exact row Make's Scenario A
 *             produced. The unique (kind, dedupe_key) index means Make and the
 *             poller can run side by side without processing a message twice.
 *
 * Flags (all optional — nothing to set for the default behaviour):
 *   EMAIL_TRANSPORT  zoho | make   outbound sender. Default: zoho when the Zoho
 *                                  vars are set, else make. In zoho mode
 *                                  GET /api/outbound/approved hands Make nothing,
 *                                  so the two can never both send a draft.
 *   EMAIL_INBOUND    zoho | make   inbox source. Default: zoho when the transport
 *                                  is zoho. Needs ZohoMail.messages.READ; until
 *                                  the token has it, polls fail softly (one Slack
 *                                  notice a day) and Make keeps feeding the queue.
 *   ZOHO_INBOX_FOLDER_ID           optional; restrict the poll to one folder.
 *   MARKETER_CC                    CC address (default boroji.hopewell@…; 'none' off).
 */

import { getSupabase } from '../supabaseClient.js';
import { outreachCc, signAsPersona } from './marketer/persona.js';
import { normaliseEmail } from './marketer/compliance.js';

const CLAIM_WINDOW_MS = 10 * 60 * 1000;   // claim_outbound_drafts re-offers a row after this
const MAX_ATTEMPTS = 3;                   // claim_outbound_drafts stops at send_attempts = 3
const FIRST_POLL_LOOKBACK_MS = 3 * 24 * 3600 * 1000;
const POLL_OVERLAP_MS = 10 * 60 * 1000;   // re-read a little; the dedupe index absorbs repeats
const SCOPE_ALERT_EVERY_MS = 24 * 3600 * 1000;
const MAX_BODY_CHARS = 8000;
// Zoho allows 30 API calls/minute per account. A poll costs 1 list call plus
// one content call per NEW message, so cap both the cadence and the batch.
const MIN_POLL_GAP_MS = 90 * 1000;
const MAX_NEW_PER_POLL = 10;

function env(k) { return String(process.env[k] || '').trim(); }

async function zoho() { return import('./marketer/zohoMail.js'); }

// ── Flags ───────────────────────────────────────────────────────────────────

export function emailTransport({ zohoReady } = {}) {
  const v = env('EMAIL_TRANSPORT').toLowerCase();
  if (v === 'make' || v === 'zoho') return v;
  return zohoReady ?? _zohoReadySync() ? 'zoho' : 'make';
}

export function inboundSource({ zohoReady } = {}) {
  const v = env('EMAIL_INBOUND').toLowerCase();
  if (v === 'make' || v === 'zoho') return v;
  return emailTransport({ zohoReady });
}

function _zohoReadySync() {
  return ['ZOHO_CLIENT_ID', 'ZOHO_CLIENT_SECRET', 'ZOHO_REFRESH_TOKEN', 'ZOHO_ACCOUNT_ID', 'ZOHO_FROM'].every((k) => env(k));
}

/**
 * CC for an outbound reply: MARKETER_CC (default Boroji) on every reply, except
 * when the reply is addressed to the CC address itself (or the CC is off).
 */
export function replyCcFor(to) {
  const cc = outreachCc();
  if (!cc) return null;
  const t = normaliseEmail(to);
  return t && t === cc ? null : cc;
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function textToHtml(text) {
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1a1a1a">${
    escapeHtml(text).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>').replace(/\n/g, '<br>')
  }</div>`;
}

const ENTITIES = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'" };

export function htmlToText(html) {
  return String(html || '')
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(nbsp|amp|lt|gt|quot|#39|apos);/g, (m) => ENTITIES[m] || m)
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Zoho message ids are long integers; anything else (RFC <id@host>) can't be replied to by id. */
export function isZohoMessageId(id) { return /^\d{6,25}$/.test(String(id || '')); }

function replySubject(row) {
  if (row.draft_subject) return row.draft_subject;
  const s = String(row.subject || '').trim();
  return /^re:/i.test(s) ? s : `Re: ${s || 'your message'}`;
}

/** Transient = worth retrying later. Everything else parks the draft at once. */
export function isTransientSendError(r) {
  if (!r || r.ok) return false;
  if (r.disabled) return true;
  const s = Number(r.status) || 0;
  return s === 0 || s === 401 || s === 408 || s === 429 || s >= 500;
}

/** Ops alert, never throws. */
async function alertOps(text, { db } = {}) {
  try {
    const { postSlackMessage, recordNotificationAttempt, slackChannelFor } = await import('./slackNotify.js');
    const channel = slackChannelFor('ops');
    if (!channel) { console.warn('[EmailTransport] alert skipped — SLACK_OPS_CHANNEL unset:', text); return { ok: false }; }
    const res = await postSlackMessage({ channel, text });
    await recordNotificationAttempt({ db, channel: 'slack', target: channel, ok: res.ok, providerId: res.providerId, error: res.error }).catch(() => {});
    return res;
  } catch (e) { console.warn('[EmailTransport] alert failed:', e.message); return { ok: false }; }
}

function defaultDeps() {
  return {
    now: () => Date.now(),
    listApprovedDrafts: async (db) => (await import('./inboundEmail.js')).listApprovedDrafts(db),
    markInboundSent: async (id, providerId, db) => (await import('./inboundEmail.js')).markInboundSent(id, providerId, db),
    replyZohoMail: async (a) => (await zoho()).replyZohoMail(a),
    sendZohoMail: async (a) => (await zoho()).sendZohoMail(a),
    listZohoMessages: async (a) => (await zoho()).listZohoMessages(a),
    getZohoMessageContent: async (a) => (await zoho()).getZohoMessageContent(a),
    isZohoConfigured: async () => (await zoho()).isZohoConfigured(),
    isSuppressed: async (db, email) => (await import('./marketer/compliance.js')).isSuppressed(db, email),
    alertOps,
  };
}

/** The prospect's persona when the recipient is a Marketer prospect we already wrote to. */
async function personaFor(db, toAddr) {
  if (!db || !toAddr) return null;
  const domain = toAddr.split('@')[1] || '';
  const byEmail = await db.from('marketer_prospect').select('sender_persona, sent_at').eq('contact_email', toAddr).limit(1);
  const e = (byEmail.data || [])[0];
  if (e?.sent_at && e.sender_persona) return e.sender_persona;
  if (!domain) return null;
  const byDomain = await db.from('marketer_prospect').select('sender_persona, sent_at').eq('domain', domain).limit(1);
  const d = (byDomain.data || [])[0];
  return d?.sent_at && d.sender_persona ? d.sender_persona : null;
}

// ── Outbound ────────────────────────────────────────────────────────────────

/**
 * Send every approved reply draft through Zoho. Backoff: a transient failure
 * pushes the row's claim forward so it is re-offered after 10, then 20 minutes;
 * the third failure (or any permanent one) parks it as send_failed and posts a
 * dead-letter alert. A success marks the row sent and logs it for the rate cap.
 */
export async function runOutboundEmailTick({ db = getSupabase(), deps } = {}) {
  const d = { ...defaultDeps(), ...(deps || {}) };
  const out = { transport: emailTransport(), sent: 0, retrying: 0, failed: 0, skipped: null, errors: [] };
  if (!db) return { ...out, skipped: 'no_db' };
  if (out.transport !== 'zoho') return { ...out, skipped: 'EMAIL_TRANSPORT=make (Make sends approved drafts)' };
  if (!(await d.isZohoConfigured())) return { ...out, skipped: 'Zoho not configured' };

  const { drafts = [], paused, error } = await d.listApprovedDrafts(db);
  if (error) return { ...out, errors: [error] };
  if (paused) return { ...out, skipped: 'paused' };

  for (const row of drafts) {
    const { normaliseAddress } = await import('./inboundEmail.js');
    const to = (normaliseAddress(row.from_addr) || '').toLowerCase();
    const attempts = Number(row.send_attempts) || 1;
    try {
      if (await d.isSuppressed(db, to)) {
        await db.from('inbound_message').update({ status: 'send_blocked', send_claimed_at: null }).eq('id', row.id);
        await d.alertOps(`:no_entry: *Reply not sent* — ${to} is on the suppression list (inbound_message ${String(row.id).slice(0, 8)}).`, { db });
        out.failed++; continue;
      }
      let body = String(row.draft_body || '').trim();
      if (!body) throw Object.assign(new Error('empty draft body'), { permanent: true });
      const persona = await personaFor(db, to).catch(() => null);
      if (persona) body = signAsPersona(body, persona) || body;

      const cc = replyCcFor(to);
      const args = { to, cc, subject: replySubject(row), html: textToHtml(body) };
      const r = isZohoMessageId(row.message_id)
        ? await d.replyZohoMail({ ...args, messageId: row.message_id })
        : await d.sendZohoMail(args);

      if (r.ok) {
        if (body !== row.draft_body) await db.from('inbound_message').update({ draft_body: body }).eq('id', row.id);
        const m = await d.markInboundSent(row.id, r.messageId || null, db);
        if (m?.error) out.errors.push(`${row.id}: sent but not marked (${m.error})`);
        out.sent++;
        console.log(`[EmailTransport] sent reply ${String(row.id).slice(0, 8)} → ${to}${cc ? ` (cc ${cc})` : ''}${persona ? ` as ${persona}` : ''}`);
        continue;
      }
      if (isTransientSendError(r) && attempts < MAX_ATTEMPTS) {
        // Re-offer after 10 min × 2^(attempt-1): claim_outbound_drafts waits until
        // send_claimed_at is 10 min old, so pushing it into the future delays it.
        const delay = CLAIM_WINDOW_MS * (2 ** (attempts - 1)) - CLAIM_WINDOW_MS;
        await db.from('inbound_message').update({ send_claimed_at: new Date(d.now() + delay).toISOString() }).eq('id', row.id);
        out.retrying++; out.errors.push(`${row.id}: ${r.error}`);
        continue;
      }
      throw Object.assign(new Error(r.error || 'send failed'), { permanent: true });
    } catch (e) {
      await db.from('inbound_message').update({ status: 'send_failed', send_claimed_at: null }).eq('id', row.id);
      out.failed++; out.errors.push(`${row.id}: ${e.message}`);
      await d.alertOps(`:rotating_light: *Reply dead-lettered* — inbound_message ${String(row.id).slice(0, 8)} to ${to || '?'} after ${attempts} attempt(s): ${String(e.message).slice(0, 200)}. Fix, then set status back to 'approved' (send_attempts 0) to retry.`, { db });
    }
  }
  return out;
}

// ── Inbound ─────────────────────────────────────────────────────────────────

const POLL_KEY = 'zoho_inbox';

async function readState(db) {
  const { data } = await db.from('mail_poll_state').select('*').eq('source', POLL_KEY).maybeSingle();
  return data || null;
}

async function writeState(db, patch) {
  const row = { source: POLL_KEY, updated_at: new Date().toISOString(), ...patch };
  const { data } = await db.from('mail_poll_state').select('source').eq('source', POLL_KEY).maybeSingle();
  if (data) await db.from('mail_poll_state').update(row).eq('source', POLL_KEY);
  else await db.from('mail_poll_state').insert(row);
}

/** Build the same payload Make's Scenario A posted to /webhooks/inbound-email. */
export function payloadFromZoho(m, text) {
  const addr = String(m.fromAddress || '').trim();
  const name = String(m.sender || '').replace(/"/g, '').trim();
  return {
    messageId:  String(m.messageId),
    threadId:   m.threadId ? String(m.threadId) : null,
    from:       name && name.toLowerCase() !== addr.toLowerCase() ? `"${name}" <${addr}>` : addr,
    to:         m.toAddress || null,
    subject:    m.subject || '',
    body:       String(text || m.summary || '').slice(0, MAX_BODY_CHARS),
    receivedAt: new Date(Number(m.receivedTime) || Date.now()).toISOString(),
    source:     'zoho_poll',
  };
}

/**
 * Poll the inbox once and queue every new message for the normal inbound
 * pipeline. Returns { queued, duplicates, skipped?, error? }.
 */
export async function pollZohoInbox({ db = getSupabase(), deps } = {}) {
  const d = { ...defaultDeps(), ...(deps || {}) };
  const out = { source: inboundSource(), queued: 0, duplicates: 0, seen: 0 };
  if (!db) return { ...out, skipped: 'no_db' };
  if (out.source !== 'zoho') return { ...out, skipped: 'EMAIL_INBOUND=make (Make feeds the inbox)' };
  if (!(await d.isZohoConfigured())) return { ...out, skipped: 'Zoho not configured' };

  const now = d.now();
  const state = await readState(db);
  const cursor = Number(state?.last_received_ms) || (now - FIRST_POLL_LOOKBACK_MS);
  const lastPoll = state?.last_polled_at ? Date.parse(state.last_polled_at) : 0;
  if (now - lastPoll < MIN_POLL_GAP_MS) return { ...out, skipped: 'polled recently' };

  const list = await d.listZohoMessages({ limit: 50 });
  if (!list.ok) {
    const { isScopeError } = await zoho();
    const scope = isScopeError(list);
    const lastAlert = state?.last_alert_at ? Date.parse(state.last_alert_at) : 0;
    const patch = { last_polled_at: new Date(now).toISOString(), last_error: String(list.error || 'list failed').slice(0, 300) };
    if (now - lastAlert > SCOPE_ALERT_EVERY_MS) {
      patch.last_alert_at = new Date(now).toISOString();
      await d.alertOps(scope
        ? ':key: *Zoho inbox poll needs a scope* — the refresh token lacks ZohoMail.messages.READ. Make is still feeding inbound email, so nothing is lost. Regenerate ZOHO_REFRESH_TOKEN with scopes ZohoMail.messages.CREATE,ZohoMail.messages.READ,ZohoMail.accounts.READ (docs/EMAIL_TRANSPORT.md), then Make can be switched off.'
        : `:warning: *Zoho inbox poll failing* — ${patch.last_error}. Inbound email may be delayed (Make, if still on, keeps feeding).`, { db });
    }
    await writeState(db, { ...patch, last_received_ms: state?.last_received_ms ?? null });
    return { ...out, error: list.error, scopeMissing: scope };
  }

  const from = env('ZOHO_FROM').toLowerCase();
  const fresh = list.messages
    .filter((m) => Number(m.receivedTime) > cursor - POLL_OVERLAP_MS)
    .filter((m) => String(m.fromAddress || '').toLowerCase() !== from)
    .sort((a, b) => Number(a.receivedTime) - Number(b.receivedTime));
  out.seen = fresh.length;

  let maxSeen = Number(state?.last_received_ms) || 0;
  let fetched = 0;
  for (const m of fresh) {
    const key = String(m.messageId);
    const { data: dup } = await db.from('webhook_queue').select('id').eq('kind', 'inbound_email').eq('dedupe_key', key).maybeSingle();
    if (dup) { out.duplicates++; maxSeen = Math.max(maxSeen, Number(m.receivedTime) || 0); continue; }
    if (fetched >= MAX_NEW_PER_POLL) { out.deferred = (out.deferred || 0) + 1; break; } // rest next poll; cursor stays here
    fetched++;
    let text = '';
    if (m.folderId) {
      const c = await d.getZohoMessageContent({ folderId: m.folderId, messageId: m.messageId });
      if (c.ok) text = htmlToText(c.content);
    }
    const payload = payloadFromZoho(m, text);
    const { error } = await db.from('webhook_queue').insert({
      kind: 'inbound_email', dedupe_key: key, content_type: 'application/json', raw_body: JSON.stringify(payload),
    });
    if (error && !/duplicate|23505|unique/i.test(`${error.code || ''} ${error.message || ''}`)) {
      // Stop here; the cursor stays before this message so the next poll retries it.
      await writeState(db, { last_polled_at: new Date(now).toISOString(), last_error: `queue insert: ${error.message}`.slice(0, 300), last_received_ms: maxSeen || state?.last_received_ms || null });
      return { ...out, error: error.message };
    }
    if (error) out.duplicates++; else out.queued++;
    maxSeen = Math.max(maxSeen, Number(m.receivedTime) || 0);
  }
  await writeState(db, { last_polled_at: new Date(now).toISOString(), last_error: null, last_received_ms: maxSeen || cursor });
  return out;
}

// ── One tick for both directions ────────────────────────────────────────────

let _running = false;

/** Poll the inbox (and drain what it queued), then send approved replies. Single-flight. */
export async function runMailTick({ db = getSupabase(), deps } = {}) {
  if (_running) return { skipped: 'tick already running' };
  _running = true;
  try {
    const inbound = await pollZohoInbox({ db, deps }).catch((e) => ({ error: e.message }));
    if (inbound.queued) {
      const { drainWebhookQueue } = await import('./webhookQueue.js');
      await drainWebhookQueue({ db }).catch((e) => console.warn('[EmailTransport] drain error:', e.message));
    }
    const outbound = await runOutboundEmailTick({ db, deps }).catch((e) => ({ errors: [e.message] }));
    return { inbound, outbound };
  } finally { _running = false; }
}

/** Operator view: which way mail flows and how the poller is doing. */
export async function getEmailTransportStatus({ db = getSupabase() } = {}) {
  const state = db ? await readState(db).catch(() => null) : null;
  return {
    transport: emailTransport(),
    inbound: inboundSource(),
    zohoConfigured: _zohoReadySync(),
    cc: outreachCc(),
    poll: state ? {
      lastPolledAt: state.last_polled_at, lastError: state.last_error,
      lastReceivedAt: state.last_received_ms ? new Date(Number(state.last_received_ms)).toISOString() : null,
    } : null,
  };
}
