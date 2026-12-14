/**
 * Marketer v1 — client acquisition loop under Tosin's approval
 * =============================================================
 *   daily run (job bus, agent "marketer"):
 *     search (Tavily basic, daily credit budget) → new company domains (dedupe)
 *     → public role-based contact on the company's own site → qualify vs ICP
 *     → personalised draft → Slack approval card (approvalType marketer_outreach)
 *   send tick (every 10 min): approved drafts → Zoho Mail, inside the business-
 *     hours window, under the daily cap (10/day for 14 days after go-live, then
 *     20/day), 1 email per recipient per 24 h, suppression re-checked at send.
 *   replies (inbound email path): matched to the prospect → opt-out / declined /
 *     auto-reply / positive (lead + diagnostic-booking follow-up draft + Nova prep
 *     job) / neutral (normal grounded reply draft).
 *   won → delivery handoff jobs (Nova AVE phase 1, Atlas account plan) — v1 stub.
 *
 * Nothing is ever sent without an approved draft. MARKETER_ENABLED=1 is required
 * for the run and the sender; reply matching always runs (it only reads/labels).
 */

import { getSupabase } from '../../supabaseClient.js';
import { ensurePersona, signAsPersona, outreachCc } from './persona.js';
import { countWords } from '../inboundEmailPipeline.js';
import { computeBackoffMs } from '../retryPolicy.js';
import { touchAgent } from '../agentActivity.js';
import {
  loadConfig, ensureGoLive, dailyCap, lagosDayStartIso, utcDate, inSendWindow, isMarketerEnabled, DAY_MS, campaignFor,
} from './config.js';
import { buildQueries, pickQueries, candidatesFromResults, tavilySearch, findPublicContact } from './discovery.js';
import {
  consentBasisFor, isSuppressed, suppress, sendBlocker, complianceFooter, normaliseEmail, emailDomain,
  verifyUnsubscribeToken, UNSUBSCRIBE_RE, isRoleBasedBusinessAddress,
} from './compliance.js';

export const MAX_SEND_ATTEMPTS = 3;
export const MAX_DRAFT_REJECTIONS = 2;
const STALE_CLAIM_MS = 15 * 60_000;

export function diagnosticUrl() {
  return (process.env.MARKETER_DIAGNOSTIC_URL || 'https://www.digitafusion.com/diagnostic').replace(/\/$/, '');
}
export function bookingUrl() {
  return (process.env.MARKETER_BOOKING_URL || process.env.DIGIFUSION_BOOKING_URL || 'https://www.digitafusion.com/agency/booking/start/ai-automation').replace(/\/$/, '');
}

function defaultDeps() {
  return {
    search: (q) => tavilySearch(q),
    findContact: (p) => findPublicContact(p),
    llm: async (prompt, system) => {
      const { callAiProvider, resolveProvider } = await import('../../aiProviders.js');
      return callAiProvider(resolveProvider(), prompt, system, { json: true, fallback: true });
    },
    createApproval: async (args) => (await import('../approvalGate.js')).createApprovalRequest(args),
    sendMail: async (args) => (await import('./zohoMail.js')).sendZohoMail(args),
    replyMail: async (args) => (await import('./zohoMail.js')).replyZohoMail(args),
    senderReady: async () => (await import('./zohoMail.js')).isZohoConfigured(),
    enqueue: async (args) => (await import('../jobRunner.js')).enqueueAgentJob(args),
    paused: async (db) => (await import('../systemFlags.js')).isPaused({ db }),
    countRecipientSends: async (db, to) => (await import('../outboundRate.js')).countRecipientSends(db, to),
    notifyOps: async (text) => {
      try {
        const { postSlackMessage, slackChannelFor } = await import('../slackNotify.js');
        const channel = slackChannelFor('ops');
        if (channel) await postSlackMessage({ channel, text });
      } catch { /* best effort */ }
    },
    now: () => Date.now(),
  };
}

export function withDeps(deps) { return { ...defaultDeps(), ...(deps || {}) }; }

function parseJson(raw) {
  try {
    const m = String(raw || '').match(/\{[\s\S]*\}/);
    return m ? JSON.parse(m[0]) : {};
  } catch { return {}; }
}

async function rows(q) {
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return data || [];
}

const iso = (ms) => new Date(ms).toISOString();

// ═════════════════════════════════════════════════════════════════════════════
// 1. DAILY RUN: discover → qualify → draft
// ═════════════════════════════════════════════════════════════════════════════

const QUALIFY_SYSTEM = 'You qualify B2B prospects strictly from the public business information given. Return JSON only. Never guess personal details about individuals.';

export function buildQualifyPrompt(p, icp, contact) {
  const s = contact?.signals || {};
  return `DigiFusion (Digital Fusion Labs) sells: a free diagnostic session, then a fixed-scope 14-day automation sprint (WhatsApp/enquiry triage, lead follow-up automation, booking and admin workflows, simple reporting).

ICP
- Markets: ${(icp?.markets || []).map((m) => `${m.label} (${(m.cities || []).join(', ')})`).join('; ')}
- Sectors: ${(icp?.sectors || []).join(', ')}
- Size: ${icp?.company_size_employees?.min ?? 10}–${icp?.company_size_employees?.max ?? 100} staff
- Buying signals: ${(icp?.buying_signals || []).join('; ')}

COMPANY (public website information only)
- Domain: ${p.domain}
- Name guess: ${p.company_name || '—'}
- Market: ${p.market} | City guess: ${p.city || '—'} | Sector guess: ${p.sector || '—'}
- Search snippet: ${String(p.evidence?.snippet || '').slice(0, 500)}
- Site excerpt: ${String(s.excerpt || '').slice(0, 1200)}
- Signals: WhatsApp link=${Boolean(s.whatsapp)}, Instagram link=${Boolean(s.instagram)}, hiring support/sales admin=${Boolean(s.hiringSupport)}, legal form on site=${s.legalForm || 'none'}

Return JSON only:
{"is_business": true|false, "fit_score": 0-5, "sector": "one ICP sector or 'other'", "city": "...", "company_name": "...",
 "size_estimate": "micro|small|medium|large|unknown", "legal_form": "exact 'X Ltd/Limited/LLP' text if stated on the site, else null",
 "diaspora_led": true|false|null, "reasons": "<= 40 words",
 "personalization": "ONE specific public observation about the business (never about a person) usable as an opener, <= 25 words"}

Rules: is_business=false for directories, listings, news, blogs, government, NGOs, individuals/sole traders. fit_score <= 2 for software/IT/digital-marketing agencies (competitors), large enterprises, and anything outside the ICP sectors or cities. 4–5 only when sector AND location match AND there is a concrete automation angle.`;
}

export function qualifies(p, q) {
  if (!q || q.is_business === false) return { ok: false, reason: 'not an operating business' };
  const score = Math.max(0, Math.min(5, parseInt(q.fit_score, 10) || 0));
  if (score < 3) return { ok: false, reason: `fit ${score}/5: ${String(q.reasons || '').slice(0, 120)}`, score };
  if (p.market === 'uk' && !q.legal_form && !p.evidence?.legalForm) return { ok: false, reason: 'UK: limited company/LLP not verified (PECR)', score };
  if (p.market !== 'ng' && q.diaspora_led === false) return { ok: false, reason: 'not diaspora-led (secondary ICP)', score };
  return { ok: true, score };
}

const DRAFT_SYSTEM = 'You write short, plain, honest B2B first-touch emails for a small automation consultancy. Return JSON only.';

export function buildDraftPrompt(p) {
  return `Write a first-touch email from DigiFusion to ${p.company_name || p.domain}'s shared business inbox (${p.contact_email}).

Facts you may use:
- Observation about them: ${p.personalization || '(none — keep it general to their sector and city)'}
- Sector: ${p.sector || '—'} | City: ${p.city || '—'}
- Offer: a free 30-minute diagnostic session (${diagnosticUrl()}) that maps where enquiries, follow-ups and admin are leaking time; afterwards, optionally, a fixed-scope 14-day automation sprint.
${p.boss_feedback ? `\nTosin's feedback on the previous draft (apply it):\n${p.boss_feedback}\n` : ''}
Rules:
- Under 110 words, plain text. Open with "Hello ${p.company_name || 'there'} team," (it is a shared inbox — never guess a person's name).
- One sentence on the observation, one on a typical problem for ${p.sector || 'their'} businesses in ${p.city || 'their city'}, one on the offer, one soft question as the call to action.
- No invented statistics, clients, results or guarantees. The only link is the diagnostic URL.
- No signature and no unsubscribe text (both are added automatically).

Return JSON only: {"subject": "<= 8 words, specific, no clickbait", "body": "..."}`;
}

async function draftOutreach(p, deps, persona) {
  let d = parseJson(await deps.llm(buildDraftPrompt(p), DRAFT_SYSTEM));
  if (!d.body) throw new Error(`draft generation returned no body for ${p.domain}`);
  if (countWords(d.body) > 130) {
    const again = parseJson(await deps.llm(`${buildDraftPrompt(p)}\n\nYour previous draft was ${countWords(d.body)} words. Rewrite it under 110 words.`, DRAFT_SYSTEM));
    if (again.body) d = again;
  }
  const body = signAsPersona(String(d.body).trim(), persona);
  if (!body) throw new Error(`draft for ${p.domain} was empty after guards`);
  return { subject: String(d.subject || `A quick idea for ${p.company_name || p.domain}`).slice(0, 120), body };
}

export function outreachApprovalRequest(p) {
  const footer = complianceFooter(p);
  const cc = outreachCc();
  const from = process.env.ZOHO_FROM || 'enquiries@digitafusion.com';
  return {
    approvalType: 'marketer_outreach',
    subject: `Outreach — ${p.company_name || p.domain}${p.city ? ` (${p.city})` : ''}`,
    detail: [
      `Company: ${p.company_name || '—'} — ${p.website || p.domain}`,
      `Market: ${p.market} | City: ${p.city || '—'} | Sector: ${p.sector || '—'} | Fit: ${p.fit_score ?? '—'}/5`,
      `Why: ${p.fit_reasons || '—'}`,
      `To: ${p.contact_email} (published at ${p.contact_source_url || p.source_url || '—'})`,
      `From: ${from} — signed by ${p.sender_persona || '—'} | CC: ${cc || 'none'}`,
      `Basis: ${p.consent_basis || '—'}`,
      '',
      `Subject: ${p.draft_subject}`,
      '',
      p.draft_body,
      '',
      footer,
    ].join('\n'),
    payload: {
      prospectId: p.id,
      to: p.contact_email,
      company: p.company_name,
      website: p.website,
      market: p.market,
      city: p.city,
      sector: p.sector,
      fitScore: p.fit_score,
      fitReasons: p.fit_reasons,
      consentBasis: p.consent_basis,
      contactSourceUrl: p.contact_source_url,
      senderPersona: p.sender_persona || null,
      cc,
      draftSubject: p.draft_subject,
      draftBody: p.draft_body,
    },
  };
}

export async function runProspecting({ db = getSupabase(), deps, force = false } = {}) {
  const d = withDeps(deps);
  const summary = { searches: 0, found: 0, enriched: 0, qualified: 0, disqualified: 0, drafted: 0, errors: [] };
  if (!db) return { ...summary, skipped: 'no_db' };
  if (!isMarketerEnabled()) return { ...summary, skipped: 'disabled (MARKETER_ENABLED is not 1)' };
  if (await d.paused(db)) return { ...summary, skipped: 'paused' };
  touchAgent('marketer', { db }).catch(() => {});

  const now = d.now();
  let { icp, limits } = await loadConfig(db);
  if (!icp) return { ...summary, skipped: 'no ICP in marketer_config' };
  limits = await ensureGoLive(db, limits, now);

  // ── Discover ──────────────────────────────────────────────────────────────
  const today = utcDate(now);
  const usedToday = (await rows(db.from('marketer_search_log').select('id').eq('run_date', today))).length;
  const credits = Math.max(0, (limits.tavily_daily_credits ?? 8) - usedToday);
  if (credits > 0) {
    const recent = await rows(db.from('marketer_search_log').select('query, created_at').order('created_at', { ascending: false }).limit(500));
    const queries = pickQueries(buildQueries(icp), recent, Math.min(credits, force ? credits : 4));
    const known = new Set((await rows(db.from('marketer_prospect').select('domain').limit(10000))).map((r) => r.domain));
    const supp = new Set((await rows(db.from('marketer_suppression').select('value').eq('kind', 'domain'))).map((r) => r.value));
    let budget = limits.max_new_prospects_per_run ?? 15;
    for (const q of queries) {
      if (budget <= 0) break;
      let results = [];
      try { results = await d.search(q.query); }
      catch (e) {
        summary.errors.push(`search: ${e.message}`);
        if ([429, 432, 433].includes(e.status)) break; // Tavily rate/plan limit: stop for today
        continue;
      } finally { summary.searches++; }
      const cands = candidatesFromResults(results, q, { knownDomains: known, suppressedDomains: supp }).slice(0, budget);
      let added = 0;
      for (const c of cands) {
        const { error } = await db.from('marketer_prospect').insert({ ...c, status: 'found' });
        if (error) { if (!/duplicate|unique|23505/i.test(`${error.code} ${error.message}`)) summary.errors.push(`insert ${c.domain}: ${error.message}`); continue; }
        known.add(c.domain); added++; budget--;
      }
      summary.found += added;
      await db.from('marketer_search_log').insert({ run_date: today, query: q.query, market: q.market, results: results.length, new_prospects: added });
    }
  }

  // ── Enrich + qualify ──────────────────────────────────────────────────────
  const found = await rows(db.from('marketer_prospect').select('*').eq('status', 'found').order('created_at', { ascending: true }).limit(limits.max_enrich_per_run ?? 8));
  for (const p of found) {
    const contact = await d.findContact(p).catch((e) => ({ email: null, error: e.message }));
    summary.enriched++;
    const upd = { updated_at: iso(d.now()), evidence: { ...(p.evidence || {}), ...(contact.signals ? { site: { ...contact.signals, excerpt: String(contact.signals.excerpt || '').slice(0, 800) } } : {}), legalForm: contact.signals?.legalForm || p.evidence?.legalForm || null } };
    if (!contact.email || !isRoleBasedBusinessAddress(contact.email, p.domain)) {
      await db.from('marketer_prospect').update({ ...upd, status: 'disqualified', lost_reason: 'no public role-based business address' }).eq('id', p.id);
      summary.disqualified++;
      continue;
    }
    if (await isSuppressed(db, contact.email)) {
      await db.from('marketer_prospect').update({ ...upd, status: 'disqualified', lost_reason: 'suppressed' }).eq('id', p.id);
      summary.disqualified++;
      continue;
    }
    const q = parseJson(await d.llm(buildQualifyPrompt(p, icp, contact), QUALIFY_SYSTEM));
    const verdict = qualifies({ ...p, evidence: upd.evidence }, q);
    if (q.legal_form) upd.evidence.legalForm = q.legal_form;
    Object.assign(upd, {
      contact_email: normaliseEmail(contact.email),
      contact_source_url: contact.contactSourceUrl,
      consent_basis: consentBasisFor(p.market),
      company_name: String(q.company_name || p.company_name || p.domain).slice(0, 120),
      sector: q.sector && q.sector !== 'other' ? q.sector : p.sector,
      city: q.city || p.city,
      fit_score: verdict.score ?? 0,
      fit_reasons: String(q.reasons || verdict.reason || '').slice(0, 400),
      personalization: String(q.personalization || '').slice(0, 300) || null,
      status: verdict.ok ? 'qualified' : 'disqualified',
      lost_reason: verdict.ok ? null : verdict.reason,
    });
    await db.from('marketer_prospect').update(upd).eq('id', p.id);
    if (verdict.ok) summary.qualified++; else summary.disqualified++;
  }

  // ── Draft (bounded by today's cap and the pending-approval backlog) ───────
  const cap = dailyCap(limits, now);
  const dayStart = lagosDayStartIso(now);
  const draftedToday = (await rows(db.from('marketer_prospect').select('id').gte('drafted_at', dayStart))).length;
  const pending = (await rows(db.from('marketer_prospect').select('id').eq('status', 'drafted'))).length;
  const n = Math.max(0, Math.min(cap - draftedToday, (limits.max_pending_drafts ?? 20) - pending));
  if (n > 0) {
    const ready = await rows(db.from('marketer_prospect').select('*').eq('status', 'qualified')
      .order('fit_score', { ascending: false }).limit(n));
    for (const p of ready) {
      try {
        if (await isSuppressed(db, p.contact_email)) {
          await db.from('marketer_prospect').update({ status: 'disqualified', lost_reason: 'suppressed', updated_at: iso(d.now()) }).eq('id', p.id);
          continue;
        }
        const persona = await ensurePersona(db, p);
        const draft = await draftOutreach(p, d, persona);
        const next = { ...p, sender_persona: persona, draft_subject: draft.subject, draft_body: draft.body };
        const { approvalId } = await d.createApproval(outreachApprovalRequest(next));
        await db.from('marketer_prospect').update({
          status: 'drafted', draft_subject: draft.subject, draft_body: draft.body, drafted_at: iso(d.now()),
          approval_task_id: approvalId || null, updated_at: iso(d.now()),
        }).eq('id', p.id);
        summary.drafted++;
      } catch (e) {
        summary.errors.push(`draft ${p.domain}: ${e.message}`);
        if (e?.status === 429 || /429|rate/i.test(e.message)) throw e; // let the job bus back off
      }
    }
  }
  summary.cap = cap;
  return summary;
}

// ═════════════════════════════════════════════════════════════════════════════
// 2. APPROVAL DECISION (called from approvalActions.buildReplyAfterApproval)
// ═════════════════════════════════════════════════════════════════════════════

export async function onOutreachDecision(approval, { db = getSupabase(), deps } = {}) {
  const d = withDeps(deps);
  const id = approval?.payload?.prospectId;
  if (!db || !id) return 'Outreach decision recorded, but the prospect reference was missing.';
  const { data: p } = await db.from('marketer_prospect').select('*').eq('id', id).maybeSingle();
  if (!p) return 'Outreach decision recorded, but the prospect no longer exists.';
  if (p.status !== 'drafted') return `Noted — ${p.company_name || p.domain} is already ${p.status}.`;
  const nowIso = iso(d.now());

  if (approval.decision === 'approved') {
    // Keep the prospect's persona sign-off even if Tosin edited the text.
    const persona = await ensurePersona(db, p);
    const body = signAsPersona(String(approval.payload.draftBody || p.draft_body || '').trim(), persona) || p.draft_body;
    await db.from('marketer_prospect').update({
      status: 'approved', approved_at: nowIso, draft_body: body, boss_feedback: approval.feedback || null,
      next_attempt_at: null, updated_at: nowIso,
    }).eq('id', id);
    const { limits } = await loadConfig(db);
    const ready = await d.senderReady();
    return `✅ Approved — ${p.company_name || p.domain} (${p.contact_email}) is queued. It sends in business hours within today's cap of ${dailyCap(limits, d.now())}/day.` +
      (ready ? '' : '\n⚠️ The Zoho sender is not connected yet (ZOHO_* env vars), so it will wait until it is.') +
      (isMarketerEnabled() ? '' : '\n⚠️ MARKETER_ENABLED is off, so nothing sends until it is set to 1.');
  }

  const rejections = (p.draft_rejections || 0) + 1;
  const drop = rejections >= MAX_DRAFT_REJECTIONS;
  await db.from('marketer_prospect').update({
    status: drop ? 'disqualified' : 'qualified',
    lost_reason: drop ? 'draft rejected twice by Tosin' : null,
    draft_rejections: rejections, boss_feedback: approval.feedback || null, approval_task_id: null,
    updated_at: nowIso,
  }).eq('id', id);
  return drop
    ? `❌ Rejected — ${p.company_name || p.domain} is dropped (second rejection).`
    : `❌ Rejected — I'll redraft ${p.company_name || p.domain} on the next run using your note.`;
}

// ═════════════════════════════════════════════════════════════════════════════
// 3. SENDER
// ═════════════════════════════════════════════════════════════════════════════

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function toEmailHtml(text) {
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1a1a1a">${
    escapeHtml(text).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>').replace(/\n/g, '<br>')
  }</div>`;
}

export async function sentTodayCount(db, now = Date.now()) {
  return (await rows(db.from('outbound_send_log').select('id').not('prospect_id', 'is', null).gte('sent_at', lagosDayStartIso(now)))).length;
}

export async function runSendTick({ db = getSupabase(), deps } = {}) {
  const d = withDeps(deps);
  const out = { sent: 0, deferred: 0, blocked: 0, errors: [] };
  if (!db) return { ...out, skipped: 'no_db' };
  if (!isMarketerEnabled()) return { ...out, skipped: 'disabled' };
  if (await d.paused(db)) return { ...out, skipped: 'paused' };
  if (!(await d.senderReady())) return { ...out, skipped: 'sender not configured (ZOHO_*)' };

  const now = d.now();
  const { limits, campaigns } = await loadConfig(db);
  const cap = dailyCap(limits, now);
  let remaining = cap - await sentTodayCount(db, now);
  out.cap = cap;
  if (remaining <= 0) return { ...out, skipped: 'daily cap reached' };

  await db.from('marketer_prospect').update({ send_claimed_at: null })
    .eq('status', 'approved').lt('send_claimed_at', iso(now - STALE_CLAIM_MS));

  // Follow-ups go first (warm contacts), under the same daily cap and campaign limits.
  const seq = await import('./sequence.js');
  const counter = seq.makeCampaignCounter(db, campaigns, now);
  out.followups = 0;
  try {
    const f = await seq.sendDueFollowups({ db, d, now, remaining, campaigns, counter });
    out.followups = f.sent; out.sent += f.sent; out.deferred += f.deferred; out.blocked += f.blocked;
    out.errors.push(...f.errors);
    remaining = f.remaining;
    if (f.rateLimited || f.skipped === 'sender not configured') return { ...out, ...(f.skipped ? { skipped: f.skipped } : {}) };
    if (remaining <= 0) return { ...out, skipped: 'daily cap reached' };
  } catch (e) { out.errors.push(`follow-ups: ${e.message}`); }

  const queue = await rows(db.from('marketer_prospect').select('*').eq('status', 'approved').is('send_claimed_at', null)
    .or(`next_attempt_at.is.null,next_attempt_at.lte.${iso(now)}`).order('approved_at', { ascending: true }).limit(remaining * 3));

  for (const p of queue) {
    if (remaining <= 0) break;
    if (!inSendWindow(p.market, now)) continue;
    if (await seq.campaignHold(p, campaigns, counter, now)) continue;
    const claimed = await rows(db.from('marketer_prospect').update({ send_claimed_at: iso(d.now()) })
      .eq('id', p.id).eq('status', 'approved').is('send_claimed_at', null).select('id'));
    if (!claimed.length) continue;
    const release = (patch) => db.from('marketer_prospect').update({ send_claimed_at: null, updated_at: iso(d.now()), ...patch }).eq('id', p.id);

    const blocker = sendBlocker(p);
    if (blocker) {
      await release({ last_error: blocker, next_attempt_at: iso(now + 6 * 3600_000) });
      out.blocked++;
      continue;
    }
    if (await isSuppressed(db, p.contact_email)) {
      await release({ status: 'lost', lost_reason: 'suppressed before send' });
      out.blocked++;
      continue;
    }
    if ((await d.countRecipientSends(db, p.contact_email)) >= 1) {
      await release({ next_attempt_at: iso(now + DAY_MS), last_error: 'recipient already emailed in the last 24h' });
      out.deferred++;
      continue;
    }

    // Drafts written before personas existed carry the house signature: re-sign.
    const persona = await ensurePersona(db, p);
    const signed = signAsPersona(p.draft_body, persona) || p.draft_body;
    const text = `${signed}\n\n${complianceFooter(p)}`;
    const cc = outreachCc();
    const res = await d.sendMail({ to: p.contact_email, cc, subject: p.draft_subject, html: toEmailHtml(text) });
    if (res.ok) {
      const sentAt = iso(d.now());
      await release({ status: 'sent', sent_at: sentAt, provider_message_id: res.messageId || null, last_error: null, next_attempt_at: null, draft_body: signed });
      const { error } = await db.from('outbound_send_log').insert({ to_addr: p.contact_email, prospect_id: p.id, sent_at: sentAt });
      if (error) out.errors.push(`send log ${p.id}: ${error.message}`);
      remaining--;
      out.sent++;
      const camp = campaignFor(p, campaigns); if (camp) await counter.bump(camp.name);
      continue;
    }
    if (res.disabled) { await release({}); out.skipped = 'sender not configured'; break; }
    if (res.rateLimited) {
      await release({ last_error: res.error, next_attempt_at: iso(now + 30 * 60_000) });
      out.deferred++;
      break; // Zoho is throttling us: stop this tick
    }
    const attempts = (p.send_attempts || 0) + 1;
    const exhausted = attempts >= MAX_SEND_ATTEMPTS;
    await release({
      send_attempts: attempts, last_error: res.error,
      next_attempt_at: exhausted ? iso(now + 7 * DAY_MS) : iso(now + computeBackoffMs(attempts, { baseMs: 10 * 60_000, capMs: 6 * 3600_000, jitter: false })),
    });
    out.errors.push(`${p.contact_email}: ${res.error}`);
    if (exhausted) await d.notifyOps(`:warning: *Marketer send failed ${attempts}×* — ${p.company_name || p.domain} (${p.contact_email}): ${String(res.error).slice(0, 200)}. Parked for 7 days.`);
  }
  return out;
}

// ═════════════════════════════════════════════════════════════════════════════
// 4. REPLIES (called from nexus.processInboundEmail after classification)
// ═════════════════════════════════════════════════════════════════════════════

/** Drop quoted history and our own footer so "unsubscribe" in the footer can't trigger. */
export function stripQuoted(body) {
  const lines = String(body || '').split(/\r?\n/);
  const out = [];
  for (const l of lines) {
    if (/^\s*>/.test(l)) continue;
    if (/^On .+wrote:\s*$/i.test(l) || /^-{2,}\s*(Original|Forwarded) Message/i.test(l) || /^From:\s/i.test(l) || /^—\s*$/.test(l) || /^Digital Fusion Labs \(DigiFusion\)/.test(l)) break;
    out.push(l);
  }
  return out.join('\n').trim();
}

const NEGATIVE_RE = /\b(not interested|no,? thanks|no thank you|not (at|for) (the|this) (moment|time)|not a priority|we('| a)re (good|fine|all set|sorted)|no need|already have (a|an|someone)|please don'?t)\b/i;
const POSITIVE_RE = /\b(interested|let'?s (talk|chat|speak|meet)|book(ed)?|schedule|call me|give me a call|tell me more|more (info|information|details)|sounds (good|great|interesting)|happy to (talk|chat)|when are you (free|available)|available (on|this|next)|yes,? please|keen)\b/i;
const AUTO_RE = /\b(out of (the )?office|auto(matic|mated)?[- ]?(reply|response)|on (annual )?leave|away until|currently away|delivery status notification|undeliverable|mail delivery (failed|subsystem))\b/i;

export function replySentiment(text, category = null) {
  const t = stripQuoted(text).slice(0, 1500);
  if (UNSUBSCRIBE_RE.test(t)) return 'unsubscribe';
  if (AUTO_RE.test(t) || category === 'notification') return 'auto_reply';
  if (NEGATIVE_RE.test(t)) return 'negative';
  if (category === 'client_enquiry' || POSITIVE_RE.test(t)) return 'positive';
  return 'neutral';
}

export function bookingFollowUp({ name, company, subject, persona }) {
  const hello = name ? `Hi ${String(name).split(/\s+/)[0]},` : 'Hello,';
  const body = `${hello}

Thanks for coming back to me. The easiest next step is the free diagnostic session — pick a time that suits you here: ${bookingUrl()}

It takes about 30 minutes. We map where enquiries, follow-ups and admin are costing ${company || 'your team'} time, and you leave with a short written summary whether or not we work together.

If it's easier, reply with two times that work for you this week and I'll send an invite.`;
  return { subject: /^re:/i.test(String(subject || '')) ? subject : `Re: ${subject || 'your free diagnostic session'}`, body: signAsPersona(body, persona) };
}

async function findProspectForSender(db, fromAddr) {
  const from = normaliseEmail(fromAddr);
  if (!from) return null;
  const byEmail = await rows(db.from('marketer_prospect').select('*').eq('contact_email', from).limit(1));
  if (byEmail[0]?.sent_at) return byEmail[0];
  const domain = emailDomain(from);
  const byDomain = await rows(db.from('marketer_prospect').select('*').eq('domain', domain).limit(1));
  return byDomain[0]?.sent_at ? byDomain[0] : null;
}

/**
 * @returns {{ matched:false } | { matched:true, prospectId, sentiment, skipDraft?, draft?, forceCategory?, leadId? }}
 */
export async function matchProspectReply({ row, payload, category, extracted = {}, db = getSupabase(), deps } = {}) {
  const d = withDeps(deps);
  if (!db) return { matched: false };
  const p = await findProspectForSender(db, payload?.from || row?.from_addr);
  if (!p) return { matched: false };
  const sentiment = replySentiment(payload?.body || row?.body || '', category);
  const nowIso = iso(d.now());
  const from = normaliseEmail(payload?.from || row?.from_addr);
  const base = { replied_at: nowIso, reply_inbound_id: row?.id || null, reply_sentiment: sentiment, updated_at: nowIso };
  const persona = await ensurePersona(db, p);
  const result = { matched: true, prospectId: p.id, sentiment, persona };

  if (sentiment === 'auto_reply') {
    // An out-of-office is not an answer: the follow-up sequence carries on.
    await db.from('marketer_prospect').update({ reply_sentiment: 'auto_reply', updated_at: nowIso }).eq('id', p.id);
    return { ...result, skipDraft: true };
  }
  // A real reply (any kind) ends the sequence and cancels waiting follow-ups.
  const { stopSequence } = await import('./sequence.js');
  await stopSequence(db, p.id, sentiment === 'unsubscribe' ? 'unsubscribed' : sentiment === 'negative' ? 'declined' : 'replied', { now: d.now() });
  if (sentiment === 'unsubscribe' || sentiment === 'negative') {
    await suppress(db, from, { reason: sentiment === 'unsubscribe' ? 'opt_out' : 'declined', source: 'reply' });
    if (from !== p.contact_email && p.contact_email) await suppress(db, p.contact_email, { reason: 'opt_out_via_colleague', source: 'reply' });
    await db.from('marketer_prospect').update({ ...base, status: 'lost', lost_reason: sentiment === 'unsubscribe' ? 'opted_out' : 'declined' }).eq('id', p.id);
    await d.notifyOps(`:no_entry_sign: Marketer — ${p.company_name || p.domain} ${sentiment === 'unsubscribe' ? 'opted out' : 'declined'}; suppressed ${from}.`);
    return { ...result, skipDraft: true };
  }

  // Never downgrade a won client back to "replied"; just record the reply.
  await db.from('marketer_prospect').update(p.status === 'won' ? base : { ...base, status: 'replied' }).eq('id', p.id);
  if (sentiment !== 'positive' || p.status === 'won') return { ...result, forceCategory: 'client_enquiry' };

  // Positive: lead + diagnostic-booking follow-up draft + Nova prep job.
  const excerpt = stripQuoted(payload?.body || row?.body || '').slice(0, 800);
  let leadId = p.lead_id || null;
  if (!leadId) {
    const { data: lead, error } = await db.from('leads').insert({
      name: extracted.senderName || null, email: from, company: p.company_name || extracted.organisation || p.domain,
      challenge: excerpt.slice(0, 500), status: 'new', score: Math.max(3, Math.min(5, p.fit_score || 3)), track: 'automation',
      source_url: p.website || `https://${p.domain}`,
      intake_data: { source: 'marketer', prospectId: p.id, market: p.market, city: p.city, sector: p.sector, inboundMessageId: row?.id || null },
    }).select('id').single();
    if (error) await d.notifyOps(`:warning: Marketer — lead insert failed for ${p.company_name || p.domain}: ${error.message}`);
    leadId = lead?.id || null;
    if (leadId) await db.from('marketer_prospect').update({ lead_id: leadId }).eq('id', p.id);
  }
  await d.enqueue({
    agentId: 'nova', createdBy: 'marketer', priority: 2, type: 'intake_review', db,
    title: `Diagnostic prep — ${p.company_name || p.domain} replied to outreach`,
    description: `Positive reply to Marketer outreach. Prepare for the free diagnostic session.`,
    input: {
      action: 'intake_review', leadId,
      leadState: { name: extracted.senderName || null, company: p.company_name || p.domain, challenge: excerpt.slice(0, 300) },
      intake: { Source: 'Marketer outreach reply', Sector: p.sector || '—', City: p.city || '—', Website: p.website || p.domain, Reply: excerpt.slice(0, 600) },
    },
  }).catch(() => null);
  const draft = bookingFollowUp({ name: extracted.senderName, company: p.company_name, subject: payload?.subject || row?.subject, persona });
  return { ...result, leadId, draft };
}

// ═════════════════════════════════════════════════════════════════════════════
// 5. OUTCOMES, OPT-OUT LINK, STATUS
// ═════════════════════════════════════════════════════════════════════════════

/** Tosin marks a prospect won/lost. Won → delivery handoff jobs (v1 stub). */
export async function setProspectOutcome(id, outcome, { note = '', db = getSupabase(), deps } = {}) {
  const d = withDeps(deps);
  if (!['won', 'lost'].includes(outcome)) return { ok: false, error: 'outcome must be won or lost' };
  const { data: p } = await db.from('marketer_prospect').select('*').eq('id', id).maybeSingle();
  if (!p) return { ok: false, error: 'prospect not found' };
  const nowIso = iso(d.now());
  const { stopSequence } = await import('./sequence.js');
  await stopSequence(db, id, outcome, { now: d.now() });
  if (outcome === 'lost') {
    await db.from('marketer_prospect').update({ status: 'lost', lost_reason: note || 'marked lost', updated_at: nowIso }).eq('id', id);
    return { ok: true, status: 'lost' };
  }
  const client = p.company_name || p.domain;
  const ctx = `Won via Marketer outreach. ${p.sector || ''} in ${p.city || ''}. Website ${p.website || p.domain}. Offer: 14-day automation sprint after the free diagnostic. ${note}`.trim();
  const jobs = [];
  jobs.push(await d.enqueue({
    agentId: 'nova', createdBy: 'marketer', priority: 2, type: 'delivery_handoff', db,
    title: `[Delivery] 14-day sprint kickoff — ${client}`, description: ctx,
    input: { action: 'phase1_diagnose', clientName: client, industry: p.sector || 'general', processes: note || null, leadId: p.lead_id, prospectId: p.id },
  }).catch(() => null));
  jobs.push(await d.enqueue({
    agentId: 'atlas', createdBy: 'marketer', priority: 3, type: 'delivery_handoff', db,
    title: `[Delivery] Account plan — ${client}`, description: ctx,
    input: { action: 'prospect_analysis', company: client, context: ctx, leadId: p.lead_id, prospectId: p.id },
  }).catch(() => null));
  await db.from('marketer_prospect').update({ status: 'won', won_at: nowIso, handoff_job_ids: jobs.filter(Boolean), updated_at: nowIso }).eq('id', id);
  if (p.lead_id) await db.from('leads').update({ status: 'won', updated_at: nowIso }).eq('id', p.lead_id);
  // Ops room (when on): the won client becomes a brief the team turns into a blueprint.
  let briefId = null;
  try {
    const { createBrief } = await import('../opsRoom/opsRoom.js');
    const r = await createBrief({ text: `New client won: ${client}. ${ctx} Plan the delivery across the tracks it needs.`, source: 'marketer', sourceRef: p.id, db });
    briefId = r.ok ? r.briefId || null : null;
  } catch (e) { console.warn('[Marketer] ops-room brief skipped:', e.message); }
  return { ok: true, status: 'won', handoffJobIds: jobs.filter(Boolean), briefId };
}

export async function unsubscribeProspect(prospectId, token, { db = getSupabase() } = {}) {
  if (!verifyUnsubscribeToken(prospectId, token)) return { ok: false, error: 'invalid link' };
  const { data: p } = await db.from('marketer_prospect').select('id, contact_email, status').eq('id', prospectId).maybeSingle();
  if (!p) return { ok: true }; // nothing to do, don't leak existence
  if (p.contact_email) await suppress(db, p.contact_email, { reason: 'opt_out', source: 'link' });
  const { stopSequence } = await import('./sequence.js');
  await stopSequence(db, prospectId, 'unsubscribed');
  if (!['won'].includes(p.status)) {
    await db.from('marketer_prospect').update({ status: 'lost', lost_reason: 'opted_out', updated_at: new Date().toISOString() }).eq('id', prospectId);
  }
  return { ok: true };
}

export async function getMarketerStatus({ db = getSupabase(), deps } = {}) {
  const d = withDeps(deps);
  if (!db) return null;
  const now = d.now();
  const dayStart = lagosDayStartIso(now);
  const weekAgo = iso(now - 7 * DAY_MS);
  const { limits } = await loadConfig(db).catch(() => ({ limits: {} }));
  const count = async (q) => (await rows(q)).length;
  const [foundToday, qualified, draftsPending, approvedQueued, sentToday, repliesWeek, positiveWeek, won, searchesToday] = await Promise.all([
    count(db.from('marketer_prospect').select('id').gte('created_at', dayStart)),
    count(db.from('marketer_prospect').select('id').eq('status', 'qualified')),
    count(db.from('marketer_prospect').select('id').eq('status', 'drafted')),
    count(db.from('marketer_prospect').select('id').eq('status', 'approved')),
    sentTodayCount(db, now),
    count(db.from('marketer_prospect').select('id').gte('replied_at', weekAgo)),
    count(db.from('marketer_prospect').select('id').gte('replied_at', weekAgo).eq('reply_sentiment', 'positive')),
    count(db.from('marketer_prospect').select('id').eq('status', 'won')),
    count(db.from('marketer_search_log').select('id').eq('run_date', utcDate(now))),
  ]);
  let followupsPending = 0, followupsQueued = 0;
  try {
    followupsPending = await count(db.from('marketer_followup').select('id').eq('status', 'drafted'));
    followupsQueued = await count(db.from('marketer_followup').select('id').eq('status', 'approved'));
  } catch { /* migration 0053 not applied yet */ }
  return {
    enabled: isMarketerEnabled(),
    senderReady: await d.senderReady(),
    cap: dailyCap({ ...limits, go_live_at: limits.go_live_at || null }, now),
    goLiveAt: limits.go_live_at || null,
    foundToday, qualified, draftsPending, approvedQueued, sentToday, repliesWeek, positiveWeek, won,
    followupsPending, followupsQueued, searchesToday, searchBudget: limits.tavily_daily_credits ?? null,
  };
}

export function formatMarketerStatusLine(s) {
  if (!s) return 'Marketer: status unavailable.';
  const state = s.enabled ? (s.senderReady ? 'on' : 'on, sender not connected (Zoho)') : 'off (MARKETER_ENABLED not set)';
  return `Marketer (${state}): ${s.foundToday} prospects found today, ${s.qualified} qualified, ${s.draftsPending} drafts awaiting your approval, ` +
    `${s.approvedQueued} approved and queued, ${s.sentToday}/${s.cap} sent today, ${s.repliesWeek} replies this week (${s.positiveWeek} positive), ${s.won} won.` +
    (s.followupsPending || s.followupsQueued ? ` Follow-ups: ${s.followupsPending || 0} awaiting your approval, ${s.followupsQueued || 0} queued.` : '');
}

/**
 * Enqueue today's prospect run on the job bus, at most once per UTC day
 * (timer, cron route and manual trigger all go through here; force=manual).
 */
export async function scheduleDailyRun({ db = getSupabase(), deps, force = false } = {}) {
  const d = withDeps(deps);
  if (!db) return { ok: false, error: 'no_db' };
  if (!isMarketerEnabled()) return { ok: false, skipped: 'disabled (MARKETER_ENABLED is not 1)' };
  const dayStart = `${utcDate(d.now())}T00:00:00.000Z`;
  if (!force) {
    const existing = await rows(db.from('tasks').select('id, status').eq('agent_id', 'marketer').eq('type', 'marketer_run').gte('created_at', dayStart).limit(1));
    if (existing.length) return { ok: true, skipped: 'already scheduled today', taskId: existing[0].id };
  }
  const taskId = await d.enqueue({
    agentId: 'marketer', createdBy: 'nexus', priority: 3, type: 'marketer_run', db,
    title: `Marketer prospect run — ${utcDate(d.now())}${force ? ' (manual)' : ''}`,
    input: { action: 'prospect_run', force },
  });
  return { ok: Boolean(taskId), taskId };
}
