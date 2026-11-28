/**
 * Nexus content suggestions from search intent
 * =============================================
 * Tosin's rule: blog posts come from what prospects are actually searching for
 * around DigiFusion's offerings, so content captures buying intent. Nexus may
 * now SUGGEST — it still never publishes or even researches without a human:
 *
 *   1. every BLOG_CADENCE_DAYS, run a few Tavily searches built from the
 *      offerings below (basic depth = 1 credit each, inside the free tier)
 *   2. pick the strongest fresh source (not commissioned in the last 90 days)
 *   3. open a content_commission (commissioned_by = 'nexus') in a new Slack
 *      thread in SLACK_APPROVAL_CHANNEL and run the normal assessment, which
 *      posts candidate angles
 *   4. Gate 1 is unchanged: nothing moves until Tosin replies 1/2/3, a revised
 *      angle, or "abandon"; Gate 2 (publish approval) is unchanged too.
 *
 * Kill switch: NEXUS_CONTENT_SUGGESTIONS=0. Respects the 3-commission cap and
 * the global pause, and keeps at most one open Nexus suggestion at a time.
 */

import { getSupabase } from '../supabaseClient.js';

/** Offerings → the problems prospects type into a search box. */
export const OFFERING_INTENT_QUERIES = [
  { offering: 'AI automation (AVE)',        query: 'how small businesses in Nigeria use AI to automate operations' },
  { offering: 'AI automation (AVE)',        query: 'workflow automation for SMEs Africa cost savings case study' },
  { offering: 'AI readiness / FrictionIQ',  query: 'is my company ready for AI adoption assessment Africa' },
  { offering: 'AI readiness / FrictionIQ',  query: 'why AI projects fail in African enterprises' },
  { offering: 'BD / Deal Engine',           query: 'B2B sales pipeline problems African companies how to fix' },
  { offering: 'BD / Deal Engine',           query: 'how to win enterprise contracts Nigeria procurement' },
  { offering: 'Digital media / C2C',        query: 'content marketing that generates leads for B2B companies in Africa' },
  { offering: 'AI agents for business',     query: 'AI agents customer service small business Lagos Nairobi' },
  { offering: 'SaaS / systems build',       query: 'replace spreadsheets with software SME Africa' },
];

const EXCLUDE_DOMAINS = ['pinterest.com', 'quora.com', 'reddit.com', 'facebook.com', 'instagram.com', 'tiktok.com', 'youtube.com', 'x.com', 'twitter.com', 'linkedin.com'];

export function isEnabled() {
  return String(process.env.NEXUS_CONTENT_SUGGESTIONS ?? '1').trim() !== '0';
}

/** Rotate through the query list so successive runs cover every offering. */
export function queriesForRun(now = new Date(), perRun = 3) {
  const day = Math.floor(now.getTime() / 86400000);
  const n = OFFERING_INTENT_QUERIES.length;
  const start = (day * perRun) % n;
  return Array.from({ length: Math.min(perRun, n) }, (_, i) => OFFERING_INTENT_QUERIES[(start + i) % n]);
}

async function tavilyBasic(query, maxResults = 5) {
  const key = process.env.TAVILY_API_KEY;
  if (!key) throw new Error('TAVILY_API_KEY not set');
  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ query, search_depth: 'basic', max_results: maxResults, include_answer: true, exclude_domains: EXCLUDE_DOMAINS }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Tavily search failed: ${res.status}`);
  const p = await res.json();
  return { answer: p.answer || '', results: (p.results || []).map((r) => ({ title: r.title || '', url: r.url || '', content: r.content || '', score: Number(r.score) || 0 })) };
}

/**
 * Rank candidate sources: Tavily relevance, a bonus for Africa-specific pages
 * (DigiFusion's market), and drop anything already commissioned.
 */
export function pickSignal(signals, { excludeUrls = new Set() } = {}) {
  const candidates = [];
  for (const s of signals) {
    for (const r of s.results || []) {
      const url = String(r.url || '').trim();
      if (!/^https?:\/\//i.test(url) || excludeUrls.has(url)) continue;
      if (EXCLUDE_DOMAINS.some((d) => url.includes(d))) continue;
      const text = `${r.title} ${r.content}`.toLowerCase();
      const africa = /africa|nigeria|lagos|kenya|nairobi|ghana|south africa|egypt|rwanda/.test(text) ? 0.25 : 0;
      candidates.push({ ...r, url, query: s.query, offering: s.offering, answer: s.answer, rank: (r.score || 0) + africa });
    }
  }
  candidates.sort((a, b) => b.rank - a.rank);
  return candidates[0] || null;
}

/**
 * One suggestion pass. Returns { ok, skipped?, reason?, commissionId? }.
 * deps are injectable for tests: { search, postSlack, createCommission, assess, capacity, paused }.
 */
export async function proposeContentFromSearchIntent({ db = getSupabase(), now = new Date(), force = false, deps = {} } = {}) {
  if (!isEnabled() && !force) return { ok: true, skipped: true, reason: 'disabled (NEXUS_CONTENT_SUGGESTIONS=0)' };
  if (!db) return { ok: false, error: 'Supabase not configured' };

  const paused = deps.paused ?? (async () => (await import('./systemFlags.js')).isPaused({ db }));
  if (await paused()) return { ok: true, skipped: true, reason: 'estate paused' };

  const { BLOG_CADENCE_DAYS } = await import('./nexusCeoDoctrine.js');
  const { data: mine } = await db.from('content_commission')
    .select('id, status, commissioned_at')
    .eq('commissioned_by', 'nexus')
    .order('commissioned_at', { ascending: false })
    .limit(5);
  if ((mine || []).some((c) => c.status === 'intake' || c.status === 'assessing' || c.status === 'angle_review')) {
    return { ok: true, skipped: true, reason: 'a Nexus suggestion is already waiting for Tosin' };
  }
  const last = (mine || [])[0];
  const cadenceMs = Math.max(1, BLOG_CADENCE_DAYS) * 86400000;
  if (!force && last?.commissioned_at && now.getTime() - Date.parse(last.commissioned_at) < cadenceMs) {
    return { ok: true, skipped: true, reason: `last suggestion < ${BLOG_CADENCE_DAYS} days ago` };
  }

  const capacity = deps.capacity ?? (async () => (await import('./contentCommission.js')).assertCommissionCapacity({ db }));
  const cap = await capacity();
  if (!cap.ok) return { ok: true, skipped: true, reason: `commission capacity full (${cap.count})` };

  const { slackChannelFor, postSlackMessage } = await import('./slackNotify.js');
  const channel = slackChannelFor('approval');
  if (!channel && !deps.postSlack) return { ok: false, error: 'SLACK_APPROVAL_CHANNEL unset — nowhere to ask Tosin' };

  // Search signals
  const search = deps.search ?? tavilyBasic;
  const signals = [];
  for (const q of queriesForRun(now)) {
    try { signals.push({ ...q, ...(await search(q.query)) }); }
    catch (e) { console.warn(`[NexusSignals] search "${q.query}" failed:`, e.message); }
  }
  if (!signals.length) return { ok: false, error: 'no search signals (Tavily unavailable)' };

  const since = new Date(now.getTime() - 90 * 86400000).toISOString();
  const { data: recent } = await db.from('content_commission').select('source_url').gte('commissioned_at', since).limit(500);
  const excludeUrls = new Set((recent || []).map((r) => r.source_url).filter(Boolean));
  const pick = pickSignal(signals, { excludeUrls });
  if (!pick) return { ok: true, skipped: true, reason: 'no fresh source in today\'s search results' };

  const note = [
    `Nexus suggestion from search intent (${pick.offering}).`,
    `Search: "${pick.query}"`,
    pick.answer ? `What searchers are told today: ${String(pick.answer).slice(0, 400)}` : '',
    'Angle should answer the searcher\'s problem and lead to a DigiFusion offering.',
  ].filter(Boolean).join(' ');

  const post = deps.postSlack ?? postSlackMessage;
  const root = await post({
    channel,
    text: `:bulb: *Nexus content suggestion* — from what prospects are searching for\n*Offering:* ${pick.offering}\n*Search:* "${pick.query}"\n*Source:* ${pick.url}\nAssessing angles… reply in this thread to pick one (1/2/3), revise it, or "abandon". Nothing is researched or published without your reply.`,
  });
  if (!root?.ok || !root.providerId) return { ok: false, error: `could not open Slack thread: ${root?.error || 'unknown'}` };

  const { createContentCommission, assessContentCommission } = await import('./contentCommission.js');
  const create = deps.createCommission ?? createContentCommission;
  const created = await create({
    sourceUrl: pick.url, sourceNote: note.slice(0, 1000), commissionedBy: 'nexus',
    slackChannel: root.channelId || channel, slackThreadTs: root.providerId, mirror: false, db,
  });
  if (!created?.ok) return { ok: false, error: created?.error || 'commission create failed' };

  const assess = deps.assess ?? assessContentCommission;
  const assessed = await assess({ id: created.commission.id, db }).catch((e) => ({ ok: false, error: e.message }));
  import('./agentActivity.js').then(({ touchAgent }) => touchAgent('nexus')).catch(() => {});

  return { ok: true, commissionId: created.commission.id, source: pick.url, query: pick.query, offering: pick.offering, assessed: !!assessed?.ok, assessError: assessed?.ok ? undefined : assessed?.error };
}
