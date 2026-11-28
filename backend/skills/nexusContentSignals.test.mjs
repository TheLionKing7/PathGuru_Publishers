/**
 * Run:  node backend/skills/nexusContentSignals.test.mjs
 * Nexus suggests from search intent, but only through the human angle gate.
 */
import { makeFakeDb } from './_fakeSupabase.mjs';
import { pickSignal, queriesForRun, proposeContentFromSearchIntent, OFFERING_INTENT_QUERIES } from './nexusContentSignals.js';

let pass = 0, fail = 0;
const t = (name, cond) => { cond ? (pass++, console.log('  PASS', name)) : (fail++, console.log('  FAIL', name)); };
const NOW = new Date('2026-12-01T09:05:00Z');

console.log('— ranking —');
{
  const pick = pickSignal([
    { query: 'q1', offering: 'A', results: [
      { url: 'https://example.com/generic', title: 'AI for business', content: 'generic', score: 0.7 },
      { url: 'https://www.reddit.com/r/x', title: 'thread', content: 'x', score: 0.99 },
    ] },
    { query: 'q2', offering: 'B', results: [{ url: 'https://ng.example/ai-sme', title: 'AI for SMEs in Nigeria', content: 'Lagos', score: 0.6 }] },
  ]);
  t('Africa-specific source wins a close race; social domains dropped', pick.url === 'https://ng.example/ai-sme' && pick.query === 'q2');
  const none = pickSignal([{ query: 'q', results: [{ url: 'https://a.example/x', score: 1 }] }], { excludeUrls: new Set(['https://a.example/x']) });
  t('already-commissioned URL is never re-suggested', none === null);
}
{
  const a = queriesForRun(new Date('2026-12-01T00:00:00Z'));
  const b = queriesForRun(new Date('2026-12-02T00:00:00Z'));
  t('3 queries per run, rotating daily', a.length === 3 && a[0].query !== b[0].query);
  t('every offering query is reachable', new Set(Array.from({ length: 9 }, (_, d) => queriesForRun(new Date(Date.UTC(2026, 11, 1 + d)))[0].query)).size >= 3 && OFFERING_INTENT_QUERIES.length >= 6);
}

console.log('— proposal flow —');
const baseDeps = (over = {}) => ({
  paused: async () => false,
  capacity: async () => ({ ok: true, count: 0 }),
  search: async (q) => ({ answer: 'searchers want X', results: [{ url: `https://src.example/${encodeURIComponent(q).slice(0, 20)}`, title: 'Nigeria SMEs AI', content: 'lagos', score: 0.8 }] }),
  postSlack: async () => ({ ok: true, providerId: '1700000000.0001', channelId: 'C123' }),
  createCommission: async (args) => { baseDeps.created = args; return { ok: true, commission: { id: 'cc1' } }; },
  assess: async () => ({ ok: true }),
  ...over,
});
{
  const db = makeFakeDb({ content_commission: [] });
  const r = await proposeContentFromSearchIntent({ db, now: NOW, deps: baseDeps() });
  t('opens a commission', r.ok && r.commissionId === 'cc1');
  t('commissioned_by nexus, threaded in Slack by channel ID', baseDeps.created.commissionedBy === 'nexus' && baseDeps.created.slackChannel === 'C123' && baseDeps.created.slackThreadTs === '1700000000.0001');
  t('no angle preset — Tosin chooses at Gate 1', baseDeps.created.angle === undefined);
  t('search intent recorded in the note', /Search: "/.test(baseDeps.created.sourceNote));
}
{
  const db = makeFakeDb({ content_commission: [{ id: 'x', commissioned_by: 'nexus', status: 'angle_review', commissioned_at: '2026-11-20T00:00:00Z' }] });
  const r = await proposeContentFromSearchIntent({ db, now: NOW, deps: baseDeps() });
  t('skips while a suggestion awaits Tosin', r.skipped && /waiting/.test(r.reason));
}
{
  const db = makeFakeDb({ content_commission: [{ id: 'x', commissioned_by: 'nexus', status: 'published', commissioned_at: '2026-11-30T12:00:00Z' }] });
  const r = await proposeContentFromSearchIntent({ db, now: NOW, deps: baseDeps() });
  t('respects blog cadence', r.skipped && /days ago/.test(r.reason));
}
{
  const db = makeFakeDb({ content_commission: [] });
  const r = await proposeContentFromSearchIntent({ db, now: NOW, deps: baseDeps({ capacity: async () => ({ ok: false, count: 3 }) }) });
  t('respects the 3-commission cap', r.skipped && /capacity/.test(r.reason));
  const p = await proposeContentFromSearchIntent({ db, now: NOW, deps: baseDeps({ paused: async () => true }) });
  t('respects the global pause', p.skipped && /paused/.test(p.reason));
}
{
  process.env.NEXUS_CONTENT_SUGGESTIONS = '0';
  const r = await proposeContentFromSearchIntent({ db: makeFakeDb({}), now: NOW, deps: baseDeps() });
  t('kill switch', r.skipped && /disabled/.test(r.reason));
  delete process.env.NEXUS_CONTENT_SUGGESTIONS;
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
