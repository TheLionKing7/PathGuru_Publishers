/**
 * Briefings exactly once per (period, UTC day).
 *
 * Every briefing trigger — the in-process 07:00 / 18:00 UTC timers (the source
 * of truth), the external cron routes, the POST routes — goes through
 * runBriefingOnce(). It claims a row in public.briefing_run keyed by
 * (period, slot_date); the primary key makes a second claim fail, so a second
 * scheduler firing the same morning is a no-op instead of a duplicate Notion
 * dashboard + WhatsApp message.
 *
 * A failed run (or one stuck 'running' > 30 min, i.e. the process died) can be
 * re-claimed, so a crash never costs the day's briefing.
 */

import { getSupabase } from '../supabaseClient.js';

export const PERIODS = ['morning', 'evening'];
const STALE_RUNNING_MS = 30 * 60_000;

/** The UTC calendar date a briefing belongs to. */
export function slotDateFor(now = new Date()) {
  return new Date(now).toISOString().slice(0, 10);
}

/** Try to own today's slot. Returns { claimed, slotDate, reason? }. */
export async function claimBriefingSlot(period, { db = getSupabase(), source = 'unknown', now = new Date() } = {}) {
  if (!PERIODS.includes(period)) throw new Error(`unknown briefing period: ${period}`);
  const slotDate = slotDateFor(now);
  if (!db) return { claimed: true, slotDate, reason: 'no_db (cannot dedupe)' };

  const { error } = await db.from('briefing_run')
    .insert({ period, slot_date: slotDate, source, status: 'running', started_at: new Date(now).toISOString() });
  if (!error) return { claimed: true, slotDate };

  const duplicate = error.code === '23505' || /duplicate key|already exists/i.test(error.message || '');
  if (!duplicate) {
    // Table missing / DB hiccup: fail OPEN — a duplicate briefing beats none.
    console.warn(`[Briefing] slot claim error (${period} ${slotDate}), running anyway:`, error.message);
    return { claimed: true, slotDate, reason: `claim_error: ${error.message}` };
  }

  // Someone owns it. Re-claim only if that run failed or died mid-way.
  const staleBefore = new Date(new Date(now).getTime() - STALE_RUNNING_MS).toISOString();
  const { data: retaken } = await db.from('briefing_run')
    .update({ status: 'running', source, started_at: new Date(now).toISOString(), error: null, finished_at: null })
    .eq('period', period).eq('slot_date', slotDate)
    .or(`status.eq.failed,and(status.eq.running,started_at.lt."${staleBefore}")`)
    .select('period');
  if (retaken?.length) return { claimed: true, slotDate, reason: 'retaken' };
  return { claimed: false, slotDate, reason: 'already ran' };
}

export async function finishBriefingSlot(period, slotDate, { db = getSupabase(), ok = true, error = null } = {}) {
  if (!db) return;
  try {
    await db.from('briefing_run')
      .update({ status: ok ? 'done' : 'failed', finished_at: new Date().toISOString(), error: error ? String(error).slice(0, 500) : null })
      .eq('period', period).eq('slot_date', slotDate);
  } catch (e) {
    console.warn('[Briefing] finish update failed:', e.message);
  }
}

/**
 * Generate + deliver a briefing unless today's slot already ran.
 * @param {'morning'|'evening'} period
 * @param {{ generate: () => Promise<object>, deliver?: (b: object) => Promise<void>, source?: string, force?: boolean, db?: any, now?: Date }} opts
 */
export async function runBriefingOnce(period, { generate, deliver = null, source = 'unknown', force = false, db = getSupabase(), now = new Date() }) {
  if (force) {
    const briefing = await generate();
    if (deliver) await deliver(briefing);
    return { ran: true, forced: true, period, briefing };
  }
  const slot = await claimBriefingSlot(period, { db, source, now });
  if (!slot.claimed) {
    console.log(`[Briefing] ${period} ${slot.slotDate} already ran — skipping duplicate trigger from ${source}`);
    return { ran: false, skipped: true, period, slotDate: slot.slotDate, reason: slot.reason };
  }
  try {
    const briefing = await generate();
    if (deliver) await deliver(briefing);
    await finishBriefingSlot(period, slot.slotDate, { db, ok: true });
    return { ran: true, period, slotDate: slot.slotDate, briefing };
  } catch (e) {
    await finishBriefingSlot(period, slot.slotDate, { db, ok: false, error: e.message });
    throw e;
  }
}

/** ms until the next HH:00 UTC (for the in-process timers; Render runs in UTC anyway). */
export function msUntilUtcHour(hour, now = new Date()) {
  const next = new Date(now);
  next.setUTCHours(hour, 0, 0, 0);
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next - now;
}
