/**
 * Prospect import + manual proposal logging
 * =========================================
 * Lets Tosin load a list of organisations the Marketer did not find itself, and
 * log proposals he sent by hand, so they enter the follow-up sequence from the
 * date the proposal went out.
 *
 *   rows WITH a sent date  → status "sent", first_touch_at = that date,
 *                            first_touch_source = "manual". Follow-ups on days
 *                            3 / 7 / 14 count from it. The persona who signs
 *                            them is assigned now (or the row's "sender").
 *   rows WITHOUT a date    → status "qualified": the normal daily run drafts a
 *                            first touch for approval.
 *
 * Dedupes against existing prospects (by domain and by contact email), within
 * the file itself, and against the suppression list. DRY RUN BY DEFAULT.
 * Nothing here sends mail.
 */

import { getSupabase } from '../../supabaseClient.js';
import { normaliseEmail, emailDomain, bareDomain, isFreemail, isSuppressed } from './compliance.js';
import { ensurePersona, isPersona } from './persona.js';

export const MAX_IMPORT_ROWS = 500;

const ALIASES = {
  org: ['org', 'organisation', 'organization', 'school', 'school_name', 'institution', 'company', 'company_name', 'business', 'business_name'],
  contact_name: ['contact_name', 'contact', 'contact_person', 'principal', 'recipient_name', 'name', 'to_name'],
  email: ['email', 'contact_email', 'email_address', 'recipient', 'recipient_email', 'to', 'to_email', 'to_address'],
  sector: ['sector', 'industry', 'type', 'category'],
  source: ['source', 'lead_source', 'origin'],
  website: ['website', 'url', 'site', 'domain'],
  city: ['city', 'location', 'town'],
  market: ['market', 'country', 'region'],
  sent_at: ['sent_at', 'date_sent', 'sent_date', 'sent', 'date', 'proposal_sent_at', 'proposal_date', 'proposal_sent', 'first_contact', 'first_touch_at'],
  mailbox: ['mailbox', 'sent_from', 'from_mailbox', 'sender_mailbox', 'from', 'from_address'],
  sender: ['sender', 'persona', 'signed_by', 'sender_persona'],
  subject: ['subject', 'proposal_subject', 'email_subject'],
  message_id: ['message_id', 'provider_message_id', 'zoho_message_id'],
  notes: ['notes', 'note', 'comment', 'comments', 'remarks'],
};

const norm = (k) => String(k || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

/** RFC-4180-ish CSV parser: quotes, escaped quotes, CRLF, BOM. Returns array of objects keyed by header. */
export function parseCsv(text) {
  const src = String(text || '').replace(/^\uFEFF/, '');
  const table = [];
  let row = [], field = '', inQ = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQ) {
      if (ch === '"') { if (src[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
      else field += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((c) => c.trim() !== '')) table.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => c.trim() !== '')) table.push(row);
  if (table.length < 2) return [];
  const header = table[0].map(norm);
  return table.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? '').trim()])));
}

/** Map any of the accepted column spellings onto the canonical field names. */
export function normaliseRow(raw) {
  const keyed = {};
  for (const [k, v] of Object.entries(raw || {})) keyed[norm(k)] = typeof v === 'string' ? v.trim() : v;
  const pick = (names) => { for (const n of names) if (keyed[n] != null && String(keyed[n]).trim() !== '') return String(keyed[n]).trim(); return null; };
  const out = {};
  for (const [field, names] of Object.entries(ALIASES)) out[field] = pick(names);
  // "name" is the contact when an org column exists, otherwise it is the org.
  if (!out.org && keyed.name) { out.org = String(keyed.name).trim(); if (out.contact_name === out.org) out.contact_name = null; }
  return out;
}

const MARKETS = { ng: 'ng', nigeria: 'ng', nga: 'ng', uk: 'uk', gb: 'uk', 'united kingdom': 'uk', england: 'uk', us: 'us', usa: 'us', 'united states': 'us' };
export function normaliseMarket(v, fallback = 'ng') {
  const k = String(v || '').trim().toLowerCase();
  return MARKETS[k] || fallback;
}

/** ISO or "D Mon YYYY" dates. DD/MM/YYYY is accepted (day first, as written in Nigeria and the UK). Returns an ISO string or null. */
export function parseSentDate(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  const dmy = s.match(/^(\d{1,2})[/.](\d{1,2})[/.](\d{4})(?:[ T](\d{1,2}):(\d{2}))?$/);
  let t;
  if (dmy) t = Date.UTC(+dmy[3], +dmy[2] - 1, +dmy[1], dmy[4] ? +dmy[4] : 9, dmy[5] ? +dmy[5] : 0);
  else {
    t = Date.parse(s);
    if (Number.isFinite(t) && /^\d{4}-\d{2}-\d{2}$/.test(s)) t += 9 * 3600_000; // date only: 09:00 UTC
  }
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function titleCase(s) { return s.replace(/\b[a-z]/g, (c) => c.toUpperCase()); }

/** Best-effort organisation name from a domain ("corona-schools.org" → "Corona Schools"). */
export function guessOrgFromDomain(domain) {
  const base = String(domain || '').toLowerCase().replace(/^www\./, '').split('.')[0] || '';
  return titleCase(base.replace(/[-_]+/g, ' ')).trim() || String(domain || '');
}

function domainKeyFor({ email, website }) {
  const site = website ? bareDomain(/^https?:\/\//i.test(website) ? website : `https://${website}`) : null;
  if (site) return site;
  const d = emailDomain(email);
  return d && isFreemail(d) ? email : d;   // a gmail address keys on itself, never on "gmail.com"
}

/**
 * Validate + normalise raw rows. Pure: no database. Returns { rows, rejected }.
 * rows[i] = { n, org, contactName, email, domain, website, sector, source, city, market, sentAt, mailbox,
 *             sender, subject, messageId, notes }.
 */
export function prepareRows(rawRows, { defaults = {}, requireSentAt = false, now = Date.now() } = {}) {
  const rows = []; const rejected = [];
  const seenEmail = new Map(); const seenDomain = new Map();
  (rawRows || []).slice(0, MAX_IMPORT_ROWS).forEach((raw, i) => {
    const n = i + 1;
    const r = normaliseRow(raw);
    const email = normaliseEmail(r.email);
    if (!email) return rejected.push({ n, org: r.org, reason: 'missing or invalid email' });
    const sentAt = parseSentDate(r.sent_at);
    if (r.sent_at && !sentAt) return rejected.push({ n, org: r.org, email, reason: `unreadable date "${r.sent_at}"` });
    if (sentAt && Date.parse(sentAt) > now + 24 * 3600_000) return rejected.push({ n, org: r.org, email, reason: 'date sent is in the future' });
    if (requireSentAt && !sentAt) return rejected.push({ n, org: r.org, email, reason: 'date sent is required for logged proposals' });
    const domain = domainKeyFor({ email, website: r.website });
    const org = r.org || (domain && !domain.includes('@') ? guessOrgFromDomain(domain) : null);
    if (!org) return rejected.push({ n, email, reason: 'missing organisation' });
    if (seenEmail.has(email)) return rejected.push({ n, org, email, reason: `duplicate of row ${seenEmail.get(email)} in this file` });
    if (seenDomain.has(domain)) return rejected.push({ n, org, email, reason: `same organisation/domain as row ${seenDomain.get(domain)} in this file` });
    seenEmail.set(email, n); seenDomain.set(domain, n);
    const sender = r.sender && isPersona(r.sender) ? r.sender : null;
    rows.push({
      n, org, contactName: r.contact_name, email, domain,
      website: r.website ? (/^https?:\/\//i.test(r.website) ? r.website : `https://${r.website}`) : (domain && !domain.includes('@') ? `https://${domain}` : null),
      sector: r.sector || defaults.sector || null, source: r.source || defaults.source || 'import',
      city: r.city || defaults.city || null, market: normaliseMarket(r.market, defaults.market || 'ng'),
      sentAt, mailbox: r.mailbox || defaults.mailbox || null, sender, senderIgnored: Boolean(r.sender && !sender),
      subject: r.subject, messageId: r.message_id, notes: r.notes,
    });
  });
  return { rows, rejected };
}

const LINKABLE = ['found', 'qualified', 'drafted', 'disqualified'];

/**
 * Import prospects and/or log manual proposals.
 * @returns {{ dryRun, batch, counts, created, linked, skipped, rejected, errors }}
 */
export async function importProspects({ db = getSupabase(), rows: rawRows, defaults = {}, dryRun = true, requireSentAt = false, batch = null, now = Date.now() } = {}) {
  const out = { dryRun: Boolean(dryRun), batch: batch || null, counts: {}, created: [], linked: [], skipped: [], rejected: [], errors: [] };
  if (!db) return { ...out, errors: ['Supabase not configured'] };
  if (!Array.isArray(rawRows) || !rawRows.length) return { ...out, errors: ['no rows to import'] };
  if (rawRows.length > MAX_IMPORT_ROWS) out.errors.push(`only the first ${MAX_IMPORT_ROWS} rows are processed`);
  const tag = batch || `import-${new Date(now).toISOString().slice(0, 10)}`;
  out.batch = tag;

  const { rows, rejected } = prepareRows(rawRows, { defaults, requireSentAt, now });
  out.rejected = rejected;

  // Existing prospects by domain and by contact email.
  const existing = new Map();
  const load = async (col, values) => {
    for (let i = 0; i < values.length; i += 100) {
      const { data, error } = await db.from('marketer_prospect').select('*').in(col, values.slice(i, i + 100));
      if (error) { out.errors.push(`lookup by ${col}: ${error.message}`); continue; }
      for (const p of data || []) existing.set(p.id, p);
    }
  };
  await load('domain', [...new Set(rows.map((r) => r.domain))]);
  await load('contact_email', [...new Set(rows.map((r) => r.email))]);
  const findExisting = (r) => [...existing.values()].find((p) => p.domain === r.domain || normaliseEmail(p.contact_email) === r.email) || null;

  for (const r of rows) {
    const label = { n: r.n, org: r.org, email: r.email };
    try {
      if (await isSuppressed(db, r.email)) { out.skipped.push({ ...label, reason: 'on the suppression list' }); continue; }
      const dup = findExisting(r);
      if (dup) {
        if (r.sentAt && LINKABLE.includes(dup.status)) {
          out.linked.push({ ...label, prospectId: dup.id, was: dup.status, firstTouchAt: r.sentAt, note: dup.status === 'drafted' ? 'its pending first-touch approval is cancelled' : undefined });
          if (!dryRun) await linkExisting(db, dup, r, tag, now);
        } else {
          out.skipped.push({ ...label, reason: `already a prospect (${dup.status})`, prospectId: dup.id });
        }
        continue;
      }
      const record = buildRecord(r, tag, now);
      if (dryRun) { out.created.push({ ...label, status: record.status, firstTouchAt: record.first_touch_at || null }); continue; }
      const { data, error } = await db.from('marketer_prospect').insert(record).select('id').single();
      if (error) {
        const hint = /column|schema cache|first_touch|sequence_status/i.test(error.message) ? ' (has migration 0053 been applied?)' : '';
        out.errors.push(`row ${r.n} ${r.email}: ${error.message}${hint}`);
        continue;
      }
      // The persona who signs every message to this organisation, fixed now.
      const persona = r.sender || (await ensurePersona(db, { id: data.id, sender_persona: null }));
      if (r.sender) await db.from('marketer_prospect').update({ sender_persona: r.sender }).eq('id', data.id);
      out.created.push({ ...label, prospectId: data.id, status: record.status, persona, firstTouchAt: record.first_touch_at || null });
    } catch (e) { out.errors.push(`row ${r.n} ${r.email}: ${e.message}`); }
  }
  out.counts = { received: rawRows.length, created: out.created.length, linked: out.linked.length, skipped: out.skipped.length, rejected: out.rejected.length, errors: out.errors.length };
  return out;
}

function buildRecord(r, tag, now) {
  const manual = Boolean(r.sentAt);
  return {
    domain: r.domain, company_name: r.org.slice(0, 120), website: r.website, market: r.market, city: r.city, sector: r.sector,
    contact_email: r.email, contact_name: r.contactName || null, contact_source_url: null,
    source_url: r.source, source_query: `import:${tag}`,
    consent_basis: 'operator_supplied: existing contact list or proposal sent by Tosin',
    fit_score: 4, fit_reasons: 'Operator-supplied import', personalization: r.notes ? String(r.notes).slice(0, 300) : null,
    evidence: { import: { batch: tag, source: r.source, mailbox: r.mailbox, notes: r.notes || null, importedAt: new Date(now).toISOString() } },
    status: manual ? 'sent' : 'qualified', import_batch: tag,
    ...(manual ? {
      sent_at: r.sentAt, first_touch_at: r.sentAt, first_touch_source: 'manual', first_touch_mailbox: r.mailbox,
      sequence_status: 'active', draft_subject: r.subject || null, provider_message_id: r.messageId || null,
    } : {}),
  };
}

async function linkExisting(db, dup, r, tag, now) {
  const wasDrafted = dup.status === 'drafted'; const cardId = dup.approval_task_id || null;
  const record = buildRecord(r, tag, now);
  const patch = {
    status: 'sent', sent_at: r.sentAt, first_touch_at: r.sentAt, first_touch_source: 'manual', first_touch_mailbox: r.mailbox,
    sequence_status: 'active', contact_name: r.contactName || dup.contact_name || null, import_batch: tag,
    draft_subject: r.subject || dup.draft_subject || null, provider_message_id: r.messageId || dup.provider_message_id || null,
    lost_reason: null, updated_at: new Date(now).toISOString(),
    evidence: { ...(dup.evidence || {}), import: record.evidence.import },
    ...(dup.contact_email ? {} : { contact_email: r.email }),
    ...(dup.consent_basis ? {} : { consent_basis: record.consent_basis }),
  };
  if (r.sender) patch.sender_persona = r.sender;
  const { error } = await db.from('marketer_prospect').update(patch).eq('id', dup.id);
  if (error) throw new Error(error.message);
  if (wasDrafted && cardId) {
    // The first-touch card is moot now: cancel it so it is not approved and sent on top of the proposal.
    await db.from('tasks').update({ status: 'cancelled', output: { decision: 'cancelled', reason: 'proposal already sent by hand', resolvedAt: new Date(now).toISOString() }, completed_at: new Date(now).toISOString() })
      .eq('id', cardId).eq('status', 'pending');
  }
  if (!r.sender) await ensurePersona(db, { ...dup, ...patch });
}

// ── Recovering proposals from the mailbox's Sent folder ─────────────────────

const unesc = (s) => String(s || '').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** "Name" <a@b.c>, d@e.f → [{name, email}] */
export function parseAddressList(v) {
  const s = unesc(v);
  const out = [];
  const re = /(?:"?([^"<,]*?)"?\s*)?<([^>]+)>|([^\s,<>"]+@[^\s,<>"]+)/g;
  let m;
  while ((m = re.exec(s))) {
    const email = normaliseEmail(m[2] || m[3]);
    if (email) out.push({ name: (m[1] || '').trim() || null, email });
  }
  return out;
}

/**
 * Turn Zoho Sent-folder messages into import rows (one per external recipient).
 * Filters out our own domains; the operator reviews before importing.
 * keyword: only messages whose subject/recipient contains it (e.g. "proposal", "school").
 */
export function proposalsFromSent(messages, { ownDomains = ['digitafusion.com'], keyword = null, mailbox = null, sinceMs = null } = {}) {
  const out = [];
  const esc = (x) => x.replace(/[.*+?^$(){}|[\]\\]/g, (c) => '\\' + c);
  const kw = keyword ? new RegExp(String(keyword).split(/[|,]/).map((x) => x.trim()).filter(Boolean).map(esc).join('|'), 'i') : null;
  for (const m of messages || []) {
    const sentMs = Number(m.sentDateInGMT || m.receivedTime);
    if (!Number.isFinite(sentMs)) continue;
    if (sinceMs && sentMs < sinceMs) continue;
    const to = parseAddressList(m.toAddress).filter((a) => !ownDomains.includes(emailDomain(a.email)));
    if (!to.length) continue;
    if (kw && !kw.test(`${m.subject || ''} ${to.map((t) => t.email).join(' ')}`)) continue;
    for (const t of to) {
      const d = emailDomain(t.email);
      out.push({
        org: isFreemail(d) ? (t.name || '') : guessOrgFromDomain(d), org_guess: true, contact_name: t.name || '', email: t.email,
        sector: '', source: 'sent-folder', sent_at: new Date(sentMs).toISOString(), mailbox: mailbox || '', subject: String(m.subject || ''),
        message_id: m.messageId ? String(m.messageId) : '',
      });
    }
  }
  return out.sort((a, b) => a.sent_at.localeCompare(b.sent_at));
}
