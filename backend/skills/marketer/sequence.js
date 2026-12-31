/**
 * Marketer follow-up sequence
 * ===========================
 * After a first touch (the Marketer's own send, or a proposal Tosin sent by hand
 * and logged through the import), the Marketer follows up on days 3, 7 and 14
 * (config: marketer_config "sequence").
 *
 *   plan   (daily, after the prospect run): for every prospect still in
 *          sequence, draft the latest DUE step → Slack approval card
 *          (approvalType marketer_followup). Missed earlier steps are skipped,
 *          never sent late; a step overdue by > max_overdue_days is dropped.
 *   decide (Slack Approve / Reject / Edit): approved → queued; rejected →
 *          redraft once with the note, then dropped.
 *   send   (inside runSendTick, BEFORE new first touches): approved follow-ups go
 *          out in the same thread when we have the first touch's message id,
 *          signed by the prospect's own persona, Boroji on CC, inside the
 *          business-hours window, the sector campaign window/cap and the shared
 *          daily cap (a follow-up counts as one send).
 *   stop   a reply, bounce, unsubscribe, booking, won/lost or suppression ends the
 *          sequence and cancels anything waiting (including its Slack card).
 *
 * Auto-send is OFF by default (sequence.auto_send_followups, or
 * MARKETER_FOLLOWUP_AUTOSEND=1). Every path degrades quietly if migration 0053
 * has not been applied: first-touch sending is never affected.
 */

import { getSupabase } from '../../supabaseClient.js';
import { ensurePersona, signAsPersona, outreachCc } from './persona.js';
import {
  loadConfig, isMarketerEnabled, inSendWindow, campaignFor, inCampaignWindow, lagosDayStartIso, DAY_MS,
} from './config.js';
import { complianceFooter, sendBlocker, isSuppressed, normaliseEmail, emailDomain, bareDomain, isFreemail } from './compliance.js';
import { withDeps, toEmailHtml, diagnosticUrl, MAX_SEND_ATTEMPTS } from './marketer.js';
import { countWords } from '../inboundEmailPipeline.js';
import { computeBackoffMs } from '../retryPolicy.js';

export const MAX_FOLLOWUP_REJECTIONS = 2;
const STALE_CLAIM_MS = 15 * 60_000;
const OPEN = ['drafted', 'approved', 'redraft'];

const iso = (ms) => new Date(ms).toISOString();
const chunk = (a, n) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };

async function rows(q) {
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return data || [];
}

/** First touch time: the manual proposal date if logged, else the Marketer's send. */
export function anchorMs(p) {
  const t = Date.parse(p?.first_touch_at || p?.sent_at || '');
  return Number.isFinite(t) ? t : null;
}

export function stepsFor(sequence) {
  const s = (sequence?.steps_days || []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  return [...new Set(s)].sort((a, b) => a - b).slice(0, 5);
}

export function inSequence(p) {
  return p?.status === 'sent' && p.sequence_status !== 'stopped' && p.sequence_status !== 'completed' && Boolean(p.contact_email) && anchorMs(p) != null;
}

// ═════════════════════════════════════════════════════════════════════════════
// STOP
// ═════════════════════════════════════════════════════════════════════════════

/**
 * End a prospect's sequence and cancel everything still waiting: open follow-up
 * rows and their Slack approval tasks. Best effort and never throws: it is
 * called from reply, bounce and opt-out paths that must not fail because of it.
 */
export async function stopSequence(db, prospectId, reason, { now = Date.now() } = {}) {
  const out = { cancelled: 0 };
  if (!db || !prospectId) return out;
  try {
    const { data, error } = await db.from('marketer_followup').select('id, status, approval_task_id').eq('prospect_id', prospectId).in('status', OPEN);
    if (!error) {
      for (const f of data || []) {
        await db.from('marketer_followup').update({ status: 'cancelled', skip_reason: reason, updated_at: iso(now) }).eq('id', f.id);
        if (f.approval_task_id) {
          await db.from('tasks').update({ status: 'cancelled', output: { decision: 'cancelled', reason, resolvedAt: iso(now) }, completed_at: iso(now) })
            .eq('id', f.approval_task_id).eq('status', 'pending');
        }
        out.cancelled++;
      }
    }
    await db.from('marketer_prospect').update({ sequence_status: 'stopped', sequence_stop_reason: reason, updated_at: iso(now) }).eq('id', prospectId);
  } catch (e) { out.error = e.message; }
  return out;
}

/** Prospects (with a first touch) whose email or domain booked a diagnostic since their first touch. */
export async function loadBookings(db) {
  try {
    const list = await rows(db.from('intake_submission').select('work_email, company_website, booked_at').not('booked_at', 'is', null).limit(1000));
    return list.map((b) => ({
      email: normaliseEmail(b.work_email), domain: bareDomain(b.company_website || '') || null, at: Date.parse(b.booked_at),
    })).filter((b) => Number.isFinite(b.at));
  } catch { return []; }
}

export function hasBooked(p, bookings) {
  const anchor = anchorMs(p);
  if (anchor == null) return false;
  const email = normaliseEmail(p.contact_email);
  return (bookings || []).some((b) => {
    if (b.at < anchor) return false;
    if (b.email && email && b.email === email) return true;
    const bd = b.email ? emailDomain(b.email) : null;
    const same = (d) => d && p.domain && !isFreemail(d) && (d === p.domain || d.endsWith(`.${p.domain}`));
    return same(bd) || same(b.domain);
  });
}

// ═════════════════════════════════════════════════════════════════════════════
// DRAFT
// ═════════════════════════════════════════════════════════════════════════════

const FOLLOWUP_SYSTEM = 'You write short, plain, honest B2B follow-up emails for a small automation consultancy. Return JSON only.';

const STEP_ANGLES = [
  'a gentle nudge: one line recalling the earlier note and one easy question. No pressure.',
  'a different angle: one specific, general example of what the 30-minute diagnostic maps for this kind of organisation (enquiries, follow-ups, admin leaks). No invented numbers or clients.',
  'a polite close: say this is the last note, the offer stands, and they can reply any time. No guilt.',
];

export function buildFollowupPrompt(p, { step, steps, dueDay }) {
  const idx = Math.min(step - 1, STEP_ANGLES.length - 1);
  const angle = step >= steps ? STEP_ANGLES[2] : STEP_ANGLES[Math.min(idx, 1)];
  const manual = p.first_touch_source === 'manual';
  const first = anchorMs(p);
  const when = first ? new Date(first).toISOString().slice(0, 10) : 'recently';
  const notes = String(p.evidence?.import?.notes || '').slice(0, 300);
  return `Write follow-up number ${step} of ${steps} (about day ${dueDay} after the first contact) to ${p.company_name || p.domain}'s inbox (${p.contact_email}).

Context:
- ${manual ? `We sent them a proposal by email on ${when}. Do not restate or invent its contents.` : `Our first note went out on ${when}; it offered a free 30-minute diagnostic.`}
- Sector: ${p.sector || '—'} | City: ${p.city || '—'}${p.contact_name ? `\n- Contact: ${p.contact_name}` : ''}${notes ? `\n- Operator notes: ${notes}` : ''}
- Offer: a free 30-minute diagnostic (${diagnosticUrl()}) that maps where enquiries, follow-ups and admin leak time; afterwards, optionally, a fixed-scope 14-day automation sprint.
- Earlier message we sent (for tone and continuity only):
"""
${String(p.draft_body || '(not on file)').slice(0, 700)}
"""
${p.boss_feedback ? `\nTosin's note on the previous draft of this follow-up (apply it):\n${p.boss_feedback}\n` : ''}
This follow-up is ${angle}

Rules:
- Under 70 words, plain text. ${p.contact_name ? `Open with "Hello ${String(p.contact_name).split(/\s+/)[0]},"` : `Open with "Hello ${p.company_name || 'there'} team,"`}
- No invented statistics, clients, results, deadlines or guarantees. At most one link: the diagnostic URL.
- No signature and no unsubscribe text (both are added automatically).

Return JSON only: {"body": "..."}`;
}

function parseJson(raw) {
  try { const m = String(raw || '').match(/\{[\s\S]*\}/); return m ? JSON.parse(m[0]) : {}; } catch { return {}; }
}

/** The thread subject: "Re: <the first touch's subject>". */
export function followupSubject(p) {
  const base = String(p.draft_subject || '').replace(/^(re|fwd?):\s*/i, '').trim();
  return (base ? `Re: ${base}` : `Following up — ${p.company_name || p.domain}`).slice(0, 140);
}

async function draftFollowup(p, ctx, d, persona) {
  let out = parseJson(await d.llm(buildFollowupPrompt(p, ctx), FOLLOWUP_SYSTEM));
  if (!out.body) throw new Error(`follow-up generation returned no body for ${p.domain}`);
  if (countWords(out.body) > 90) {
    const again = parseJson(await d.llm(`${buildFollowupPrompt(p, ctx)}\n\nYour previous draft was ${countWords(out.body)} words. Rewrite it under 70 words.`, FOLLOWUP_SYSTEM));
    if (again.body) out = again;
  }
  const body = signAsPersona(String(out.body).trim(), persona);
  if (!body) throw new Error(`follow-up for ${p.domain} was empty after guards`);
  return { subject: followupSubject(p), body };
}

export function followupApprovalRequest(p, f, { step, steps, dueDay }) {
  const footer = complianceFooter(p);
  const cc = outreachCc();
  const from = process.env.ZOHO_FROM || 'enquiries@digitafusion.com';
  const threaded = Boolean(p.provider_message_id);
  return {
    approvalType: 'marketer_followup',
    subject: `Follow-up ${step}/${steps} — ${p.company_name || p.domain}${p.city ? ` (${p.city})` : ''}`,
    detail: [
      `Company: ${p.company_name || '—'} — ${p.website || p.domain}`,
      `Follow-up ${step} of ${steps} (day ${dueDay}); first touch ${p.first_touch_source === 'manual' ? 'sent by hand' : 'sent by the Marketer'} on ${(p.first_touch_at || p.sent_at || '').slice(0, 10)}`,
      `To: ${p.contact_email} | From: ${from} — signed by ${p.sender_persona || '—'} | CC: ${cc || 'none'}`,
      `Thread: ${threaded ? 'replies in the original thread' : 'new message (no original message id on file)'}`,
      '',
      `Subject: ${f.draft_subject}`,
      '',
      f.draft_body,
      '',
      footer,
    ].join('\n'),
    payload: {
      kind: 'followup', followupId: f.id, prospectId: p.id, step, steps, dueDay,
      to: p.contact_email, company: p.company_name, website: p.website, sector: p.sector, city: p.city,
      senderPersona: p.sender_persona || null, cc, threaded,
      firstTouchAt: p.first_touch_at || p.sent_at || null, firstTouchSource: p.first_touch_source || 'marketer',
      draftSubject: f.draft_subject, draftBody: f.draft_body,
    },
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// PLAN: decide which follow-up is due for each prospect and draft it
// ═════════════════════════════════════════════════════════════════════════════

export async function planFollowups({ db = getSupabase(), deps, force = false } = {}) {
  const d = withDeps(deps);
  const out = { scanned: 0, drafted: 0, autoApproved: 0, skipped: 0, stopped: 0, errors: [] };
  if (!db) return { ...out, skipped_reason: 'no_db' };
  if (!isMarketerEnabled()) return { ...out, skipped_reason: 'disabled (MARKETER_ENABLED is not 1)' };
  if (await d.paused(db)) return { ...out, skipped_reason: 'paused' };
  const { sequence } = await loadConfig(db);
  if (!sequence.enabled) return { ...out, skipped_reason: 'sequence disabled' };
  const steps = stepsFor(sequence);
  if (!steps.length) return { ...out, skipped_reason: 'no steps configured' };
  const now = d.now();

  let prospects;
  const probe = await db.from('marketer_followup').select('id').limit(1);
  if (probe.error) return { ...out, skipped_reason: `follow-ups not available (apply migration 0053): ${probe.error.message}` };
  try {
    prospects = await rows(db.from('marketer_prospect').select('*').eq('status', 'sent').not('contact_email', 'is', null).order('sent_at', { ascending: true }).limit(500));
  } catch (e) { return { ...out, errors: [`load prospects: ${e.message}`] }; }
  const enrolFrom = sequence.enrol_from ? Date.parse(sequence.enrol_from) : null;
  prospects = prospects.filter((p) => inSequence(p) && (!enrolFrom || anchorMs(p) >= enrolFrom));
  out.scanned = prospects.length;
  if (!prospects.length) return out;

  const byProspect = new Map();
  for (const ids of chunk(prospects.map((p) => p.id), 100)) {
    for (const f of await rows(db.from('marketer_followup').select('*').in('prospect_id', ids))) {
      if (!byProspect.has(f.prospect_id)) byProspect.set(f.prospect_id, []);
      byProspect.get(f.prospect_id).push(f);
    }
  }
  const pendingNow = (await rows(db.from('marketer_followup').select('id').eq('status', 'drafted'))).length;
  let budget = Math.max(0, Math.min((sequence.max_drafts_per_run ?? 15), (sequence.max_pending_followups ?? 20) - pendingNow));
  const bookings = await loadBookings(db);
  const auto = Boolean(sequence.auto_send_followups);
  const nowIso = iso(now);

  for (const p of prospects) {
    try {
      if (await isSuppressed(db, p.contact_email)) { await stopSequence(db, p.id, 'suppressed', { now }); out.stopped++; continue; }
      if (hasBooked(p, bookings)) { await stopSequence(db, p.id, 'booked', { now }); out.stopped++; continue; }

      const anchor = anchorMs(p);
      const mine = byProspect.get(p.id) || [];
      const rowOf = (n) => mine.find((f) => f.step === n);
      const settled = (f) => f && !OPEN.includes(f.status);
      // Which steps are due and have no settled row?
      const due = steps.map((days, i) => ({ step: i + 1, days, dueAt: anchor + days * DAY_MS })).filter((s) => s.dueAt <= now && !settled(rowOf(s.step)));
      if (!due.length) {
        if (steps.every((_, i) => settled(rowOf(i + 1)))) await db.from('marketer_prospect').update({ sequence_status: 'completed', updated_at: nowIso }).eq('id', p.id);
        continue;
      }
      const latest = due[due.length - 1];
      const mineLatest = rowOf(latest.step);
      if (mineLatest && mineLatest.status === 'drafted') continue;   // waiting on Tosin
      if (mineLatest && mineLatest.status === 'approved') continue;  // queued to send
      // Supersede earlier unsent steps (open rows and steps never drafted).
      for (const s of due.slice(0, -1)) {
        const r = rowOf(s.step);
        if (r && OPEN.includes(r.status)) {
          await db.from('marketer_followup').update({ status: 'skipped', skip_reason: 'superseded by a later step', updated_at: nowIso }).eq('id', r.id);
          if (r.approval_task_id) await db.from('tasks').update({ status: 'cancelled', output: { decision: 'cancelled', reason: 'superseded', resolvedAt: nowIso }, completed_at: nowIso }).eq('id', r.approval_task_id).eq('status', 'pending');
          out.skipped++;
        } else if (!r) {
          await db.from('marketer_followup').insert({ prospect_id: p.id, step: s.step, due_day: s.days, due_at: iso(s.dueAt), status: 'skipped', skip_reason: 'overdue; a later step is due' });
          out.skipped++;
        }
      }
      if (now - latest.dueAt > (sequence.max_overdue_days ?? 21) * DAY_MS) {
        if (!mineLatest) await db.from('marketer_followup').insert({ prospect_id: p.id, step: latest.step, due_day: latest.days, due_at: iso(latest.dueAt), status: 'skipped', skip_reason: 'overdue too long' });
        await db.from('marketer_prospect').update({ sequence_status: 'completed', sequence_stop_reason: 'overdue', updated_at: nowIso }).eq('id', p.id);
        out.skipped++;
        continue;
      }
      if (budget <= 0) continue;

      const persona = await ensurePersona(db, p);
      const withPersona = { ...p, sender_persona: persona };
      const draft = await draftFollowup(withPersona, { step: latest.step, steps: steps.length, dueDay: latest.days }, d, persona);

      let row = mineLatest;
      if (row && row.status === 'redraft') {
        await db.from('marketer_followup').update({ draft_subject: draft.subject, draft_body: draft.body, status: auto ? 'approved' : 'drafted', drafted_at: nowIso, approved_at: auto ? nowIso : null, auto_approved: auto, approval_task_id: null, updated_at: nowIso }).eq('id', row.id);
        row = { ...row, draft_subject: draft.subject, draft_body: draft.body };
      } else {
        const { data: ins, error } = await db.from('marketer_followup').insert({
          prospect_id: p.id, step: latest.step, due_day: latest.days, due_at: iso(latest.dueAt), status: auto ? 'approved' : 'drafted',
          draft_subject: draft.subject, draft_body: draft.body, drafted_at: nowIso, approved_at: auto ? nowIso : null, auto_approved: auto,
        }).select('id').single();
        if (error) { if (!/duplicate|23505|unique/i.test(`${error.code} ${error.message}`)) out.errors.push(`insert ${p.domain}: ${error.message}`); continue; }
        row = { id: ins.id, draft_subject: draft.subject, draft_body: draft.body };
      }
      budget--;
      if (auto) {
        out.autoApproved++; out.drafted++;
        await d.notifyOps(`:envelope: Follow-up ${latest.step}/${steps.length} to ${p.company_name || p.domain} auto-queued (auto-send is ON).`);
        continue;
      }
      try {
        const { approvalId } = await d.createApproval(followupApprovalRequest(withPersona, row, { step: latest.step, steps: steps.length, dueDay: latest.days }));
        if (!approvalId) throw new Error('no approval id');
        await db.from('marketer_followup').update({ approval_task_id: approvalId, updated_at: nowIso }).eq('id', row.id);
        out.drafted++;
      } catch (e) {
        await db.from('marketer_followup').delete().eq('id', row.id);   // retry tomorrow
        out.errors.push(`approval ${p.domain}: ${e.message}`);
      }
    } catch (e) {
      out.errors.push(`${p.domain}: ${e.message}`);
      if (e?.status === 429 || /429|rate/i.test(e.message)) throw e;
    }
  }
  return out;
}

// ═════════════════════════════════════════════════════════════════════════════
// APPROVAL DECISION
// ═════════════════════════════════════════════════════════════════════════════

export async function onFollowupDecision(approval, { db = getSupabase(), deps } = {}) {
  const d = withDeps(deps);
  const id = approval?.payload?.followupId;
  if (!db || !id) return 'Follow-up decision recorded, but the follow-up reference was missing.';
  const { data: f } = await db.from('marketer_followup').select('*').eq('id', id).maybeSingle();
  if (!f) return 'Follow-up decision recorded, but the follow-up no longer exists.';
  const { data: p } = await db.from('marketer_prospect').select('*').eq('id', f.prospect_id).maybeSingle();
  const who = p?.company_name || p?.domain || 'the prospect';
  if (f.status !== 'drafted') return `Noted — the follow-up to ${who} is already ${f.status}.`;
  const nowIso = iso(d.now());

  if (approval.decision === 'approved') {
    const persona = p ? await ensurePersona(db, p) : null;
    const text = String(approval.payload.draftBody || f.draft_body || '').trim();
    const body = (persona && signAsPersona(text, persona)) || f.draft_body;
    await db.from('marketer_followup').update({ status: 'approved', approved_at: nowIso, draft_body: body, boss_feedback: approval.feedback || null, next_attempt_at: null, updated_at: nowIso }).eq('id', id);
    return `✅ Approved — follow-up ${f.step} to ${who} is queued. It sends in business hours (campaigns such as schools use their own days and hours), within the daily cap.` +
      (isMarketerEnabled() ? '' : '\n⚠️ MARKETER_ENABLED is off, so nothing sends until it is set to 1.');
  }
  const rejections = (f.draft_rejections || 0) + 1;
  const drop = rejections >= MAX_FOLLOWUP_REJECTIONS;
  await db.from('marketer_followup').update({
    status: drop ? 'cancelled' : 'redraft', skip_reason: drop ? 'rejected twice by Tosin' : null,
    draft_rejections: rejections, boss_feedback: approval.feedback || null, approval_task_id: null, updated_at: nowIso,
  }).eq('id', id);
  return drop ? `❌ Rejected — follow-up ${f.step} to ${who} is dropped (second rejection).` : `❌ Rejected — I'll redraft follow-up ${f.step} to ${who} on the next run using your note.`;
}

// ═════════════════════════════════════════════════════════════════════════════
// SEND (called from runSendTick, before new first touches)
// ═════════════════════════════════════════════════════════════════════════════

/** Sends made today (Lagos day) per campaign, computed lazily and kept current as we send. */
export function makeCampaignCounter(db, campaigns, now) {
  let cache = null;
  const load = async () => {
    if (cache) return cache;
    cache = {};
    if (!(campaigns || []).length) return cache;
    const log = await rows(db.from('outbound_send_log').select('prospect_id').not('prospect_id', 'is', null).gte('sent_at', lagosDayStartIso(now)));
    const ids = [...new Set(log.map((r) => r.prospect_id))];
    const sectorOf = new Map();
    for (const part of chunk(ids, 100)) for (const r of await rows(db.from('marketer_prospect').select('id, sector').in('id', part))) sectorOf.set(r.id, r.sector);
    for (const l of log) {
      const c = campaignFor({ sector: sectorOf.get(l.prospect_id) }, campaigns);
      if (c) cache[c.name] = (cache[c.name] || 0) + 1;
    }
    return cache;
  };
  return {
    async count(name) { return (await load())[name] || 0; },
    async bump(name) { const c = await load(); c[name] = (c[name] || 0) + 1; },
  };
}

/** True when this prospect may not be sent to right now because of its campaign. Returns a reason or null. */
export async function campaignHold(p, campaigns, counter, now) {
  const c = campaignFor(p, campaigns);
  if (!c) return null;
  if (!inCampaignWindow(c, now)) return `${c.name} window`;
  if (c.daily_cap > 0 && (await counter.count(c.name)) >= c.daily_cap) return `${c.name} daily cap`;
  return null;
}

export async function sendDueFollowups({ db, d, now, remaining, campaigns, counter }) {
  const out = { sent: 0, deferred: 0, blocked: 0, cancelled: 0, errors: [], remaining, rateLimited: false };
  const probe = await db.from('marketer_followup').select('id').limit(1);
  if (probe.error) return { ...out, skipped: 'follow-ups not available (migration 0053 not applied)' };

  await db.from('marketer_followup').update({ send_claimed_at: null }).eq('status', 'approved').lt('send_claimed_at', iso(now - STALE_CLAIM_MS));
  const queue = await rows(db.from('marketer_followup').select('*').eq('status', 'approved').is('send_claimed_at', null)
    .or(`next_attempt_at.is.null,next_attempt_at.lte.${iso(now)}`).order('approved_at', { ascending: true }).limit(Math.max(1, remaining * 3)));
  if (!queue.length) return out;
  const bookings = await loadBookings(db);

  for (const f of queue) {
    if (out.remaining <= 0) break;
    const { data: p } = await db.from('marketer_prospect').select('*').eq('id', f.prospect_id).maybeSingle();
    const cancel = async (reason) => {
      await db.from('marketer_followup').update({ status: 'cancelled', skip_reason: reason, send_claimed_at: null, updated_at: iso(d.now()) }).eq('id', f.id);
      if (f.approval_task_id) await db.from('tasks').update({ status: 'cancelled', output: { decision: 'cancelled', reason, resolvedAt: iso(d.now()) }, completed_at: iso(d.now()) }).eq('id', f.approval_task_id).eq('status', 'pending');
      out.cancelled++;
    };
    if (!p || p.status !== 'sent' || p.sequence_status === 'stopped') { await cancel('prospect left the sequence'); continue; }
    if (await isSuppressed(db, p.contact_email)) { await cancel('suppressed'); await stopSequence(db, p.id, 'suppressed', { now }); out.blocked++; continue; }
    if (hasBooked(p, bookings)) { await cancel('booked'); await stopSequence(db, p.id, 'booked', { now }); continue; }
    if (!inSendWindow(p.market, now)) continue;
    if (await campaignHold(p, campaigns, counter, now)) continue;

    const claimed = await rows(db.from('marketer_followup').update({ send_claimed_at: iso(d.now()) }).eq('id', f.id).eq('status', 'approved').is('send_claimed_at', null).select('id'));
    if (!claimed.length) continue;
    const release = (patch) => db.from('marketer_followup').update({ send_claimed_at: null, updated_at: iso(d.now()), ...patch }).eq('id', f.id);

    const blocker = sendBlocker(p);
    if (blocker) { await release({ last_error: blocker, next_attempt_at: iso(now + 6 * 3600_000) }); out.blocked++; continue; }
    if ((await d.countRecipientSends(db, p.contact_email)) >= 1) { await release({ next_attempt_at: iso(now + DAY_MS), last_error: 'recipient already emailed in the last 24h' }); out.deferred++; continue; }

    const persona = await ensurePersona(db, p);
    const signed = signAsPersona(f.draft_body, persona) || f.draft_body;
    const html = toEmailHtml(`${signed}\n\n${complianceFooter(p)}`);
    const cc = outreachCc();
    let res; let threaded = false;
    if (p.provider_message_id) {
      res = await d.replyMail({ messageId: p.provider_message_id, to: p.contact_email, cc, subject: f.draft_subject, html });
      threaded = Boolean(res?.ok);
      // The original message is not replyable (moved, deleted, other mailbox): fall back to a fresh "Re:" message.
      if (!res.ok && !res.rateLimited && !res.disabled && [400, 404].includes(res.status)) res = await d.sendMail({ to: p.contact_email, cc, subject: f.draft_subject, html });
    } else {
      res = await d.sendMail({ to: p.contact_email, cc, subject: f.draft_subject, html });
    }
    if (res.ok) {
      const sentAt = iso(d.now());
      await release({ status: 'sent', sent_at: sentAt, provider_message_id: res.messageId || null, threaded, last_error: null, next_attempt_at: null, draft_body: signed });
      const { error } = await db.from('outbound_send_log').insert({ to_addr: p.contact_email, prospect_id: p.id, sent_at: sentAt });
      if (error) out.errors.push(`send log ${p.id}: ${error.message}`);
      const c = campaignFor(p, campaigns); if (c) await counter.bump(c.name);
      out.remaining--; out.sent++;
      continue;
    }
    if (res.disabled) { await release({}); out.skipped = 'sender not configured'; break; }
    if (res.rateLimited) { await release({ last_error: res.error, next_attempt_at: iso(now + 30 * 60_000) }); out.deferred++; out.rateLimited = true; break; }
    const attempts = (f.send_attempts || 0) + 1;
    const exhausted = attempts >= MAX_SEND_ATTEMPTS;
    await release({
      send_attempts: attempts, last_error: res.error,
      next_attempt_at: exhausted ? iso(now + 7 * DAY_MS) : iso(now + computeBackoffMs(attempts, { baseMs: 10 * 60_000, capMs: 6 * 3600_000, jitter: false })),
    });
    out.errors.push(`${p.contact_email}: ${res.error}`);
    if (exhausted) await d.notifyOps(`:warning: *Follow-up send failed ${attempts}×* — ${p.company_name || p.domain} (${p.contact_email}): ${String(res.error).slice(0, 200)}. Parked for 7 days.`);
  }
  return out;
}
