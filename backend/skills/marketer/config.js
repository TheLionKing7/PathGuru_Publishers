/**
 * Marketer config: ICP + limits live in public.marketer_config (seeded by 0048),
 * with env overrides for the knobs Tosin may want to flip without SQL.
 */

export const HARD_DAILY_CAP = 50;        // ceiling no setting can exceed
export const DAY_MS = 86_400_000;
export const LAGOS_OFFSET_MS = 60 * 60_000; // WAT = UTC+1, no DST

export const DEFAULT_LIMITS = Object.freeze({
  go_live_at: null,
  ramp_days: 14,
  daily_cap_initial: 10,
  daily_cap_after_ramp: 20,
  tavily_daily_credits: 8,
  max_new_prospects_per_run: 15,
  max_enrich_per_run: 8,
  max_pending_drafts: 20,
});

export function isMarketerEnabled() {
  return String(process.env.MARKETER_ENABLED || '').trim() === '1';
}

export async function loadConfig(db) {
  const out = { icp: null, limits: { ...DEFAULT_LIMITS } };
  if (!db) return out;
  const { data, error } = await db.from('marketer_config').select('key, value').in('key', ['icp', 'limits']);
  if (error) throw new Error(`marketer_config: ${error.message}`);
  for (const r of data || []) {
    if (r.key === 'icp') out.icp = r.value;
    if (r.key === 'limits') out.limits = { ...DEFAULT_LIMITS, ...(r.value || {}) };
  }
  const envInt = (k) => { const v = parseInt(process.env[k] || '', 10); return Number.isFinite(v) && v >= 0 ? v : null; };
  if (envInt('MARKETER_TAVILY_DAILY_CREDITS') != null) out.limits.tavily_daily_credits = envInt('MARKETER_TAVILY_DAILY_CREDITS');
  if (envInt('MARKETER_DAILY_CAP') != null) out.limits.daily_cap_override = envInt('MARKETER_DAILY_CAP');
  return out;
}

/** Stamp go_live_at the first time the Marketer runs enabled (starts the 14-day ramp). */
export async function ensureGoLive(db, limits, now = Date.now()) {
  if (limits.go_live_at || !db) return limits;
  const next = { ...limits, go_live_at: new Date(now).toISOString() };
  const { daily_cap_override, ...persist } = next;
  await db.from('marketer_config').update({ value: persist, updated_at: new Date(now).toISOString() }).eq('key', 'limits');
  return next;
}

/** 10/day for the first ramp_days after go-live, then 20/day (or MARKETER_DAILY_CAP). */
export function dailyCap(limits, now = Date.now()) {
  if (limits.daily_cap_override != null) return Math.min(HARD_DAILY_CAP, limits.daily_cap_override);
  const goLive = Date.parse(limits.go_live_at || '') || now;
  const inRamp = now - goLive < (limits.ramp_days ?? 14) * DAY_MS;
  return Math.min(HARD_DAILY_CAP, inRamp ? limits.daily_cap_initial : limits.daily_cap_after_ramp);
}

/** Start of the current Lagos calendar day, as an ISO string. */
export function lagosDayStartIso(now = Date.now()) {
  const local = now + LAGOS_OFFSET_MS;
  return new Date(Math.floor(local / DAY_MS) * DAY_MS - LAGOS_OFFSET_MS).toISOString();
}

export function utcDate(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

/** Business-hours send window per market (Mon–Fri). */
export function inSendWindow(market, now = Date.now()) {
  const d = new Date(now);
  const h = d.getUTCHours();
  if (market === 'us') {
    const day = new Date(now - 5 * 3600_000).getUTCDay(); // US Eastern-ish weekday
    return day >= 1 && day <= 5 && h >= 14 && h < 21;      // ~9:00–16:00 ET
  }
  const day = new Date(now + LAGOS_OFFSET_MS).getUTCDay();
  return day >= 1 && day <= 5 && h >= 8 && h < 16;          // 9:00–17:00 Lagos / 8:00–16:00 UK (winter)
}
