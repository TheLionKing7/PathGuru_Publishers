/**
 * Run:  node backend/skills/retryBackoff.test.mjs
 * Webhook queue 429 backoff and content-commission draft_failed retries.
 */
import { makeFakeDb } from './_fakeSupabase.mjs';
import { planRetry, MAX_RATE_LIMIT_DEFERS } from './webhookQueue.js';
import { markDraftFailed, retryFailedCommissionDrafts, MAX_DRAFT_ATTEMPTS } from './contentCommissionPipeline.js';
import { ACTIVE_STATUSES, CONTENT_COMMISSION_STATUSES } from './contentCommission.js';

let pass = 0, fail = 0;
const t = (name, cond) => { cond ? (pass++, console.log('  PASS', name)) : (fail++, console.log('  FAIL', name)); };
const NOW = Date.parse('2026-11-28T12:00:00Z');
const rl = () => Object.assign(new Error('groq generation failed with 429: Rate limit reached (TPM)'), { status: 429 });

console.log('— webhook queue retry plan —');
{
  const { rateLimited, patch } = planRetry({ attempts: 1, rate_limit_hits: 0 }, rl(), NOW);
  t('429 → pending, not failed', rateLimited && patch.status === 'pending');
  t('429 refunds the attempt', patch.attempts === 0);
  t('429 counts a deferral', patch.rate_limit_hits === 1);
  t('429 backs off ≥ ~2 min', Date.parse(patch.next_attempt_at) - NOW >= 100_000);
}
{
  const { patch } = planRetry({ attempts: 5, rate_limit_hits: 0 }, rl(), NOW);
  t('429 at attempt 5 still deferred, never failed', patch.status === 'pending' && patch.attempts === 4);
}
{
  const { patch } = planRetry({ attempts: 2, rate_limit_hits: MAX_RATE_LIMIT_DEFERS }, rl(), NOW);
  t('after max deferrals a 429 spends attempts like any error', patch.status === 'pending' && patch.attempts === undefined);
}
{
  const p1 = planRetry({ attempts: 1 }, new Error('boom'), NOW).patch;
  const p3 = planRetry({ attempts: 3 }, new Error('boom'), NOW).patch;
  t('plain error backs off exponentially', Date.parse(p3.next_attempt_at) - NOW > Date.parse(p1.next_attempt_at) - NOW);
  const p5 = planRetry({ attempts: 5 }, new Error('boom'), NOW).patch;
  t('plain error fails at MAX_ATTEMPTS', p5.status === 'failed' && p5.next_attempt_at === null);
}

console.log('— content commission draft_failed —');
t('draft_failed is a legal status', CONTENT_COMMISSION_STATUSES.includes('draft_failed'));
t('draft_failed counts toward capacity', ACTIVE_STATUSES.includes('draft_failed'));
{
  const c = { id: 'c1', status: 'drafting', angle: 'A', draft_attempts: 0 };
  const db = makeFakeDb({ content_commission: [c] });
  const r = await markDraftFailed(c, 'draft failed: 429', db, { err: rl(), nowMs: NOW });
  t('failed draft → draft_failed (not draft_review)', c.status === 'draft_failed');
  t('attempt recorded + retry scheduled', c.draft_attempts === 1 && r.nextAttemptAt && Date.parse(c.next_attempt_at) > NOW);
  t('error kept', /429/.test(c.last_error));
}
{
  const c = { id: 'c2', status: 'drafting', angle: 'A', draft_attempts: MAX_DRAFT_ATTEMPTS - 1 };
  const db = makeFakeDb({ content_commission: [c] });
  const r = await markDraftFailed(c, 'still failing', db, { nowMs: NOW });
  t('exhausted → stops retrying', r.exhausted && c.next_attempt_at === null && c.status === 'draft_failed');
}
{
  const db = makeFakeDb({ content_commission: [
    { id: 'due', status: 'draft_failed', next_attempt_at: '2026-11-28T11:00:00Z' },
    { id: 'later', status: 'draft_failed', next_attempt_at: '2026-11-28T13:00:00Z' },
    { id: 'stopped', status: 'draft_failed', next_attempt_at: null },
  ] });
  // The due row is moved to drafting and re-run; with no AI provider configured
  // the draft fails again and is rescheduled (attempt recorded), never draft_review.
  const res = await retryFailedCommissionDrafts({ db, now: new Date(NOW), limit: 5 }).catch((e) => ({ error: e.message }));
  const byId = (id) => db.tables.content_commission.find((r) => r.id === id);
  t('only due commissions are retried', byId('later').status === 'draft_failed' && byId('stopped').status === 'draft_failed');
  t('due commission was re-run', res.retried === 1 && byId('due').draft_attempts >= 1);
  t('re-run failure is draft_failed again, not a fake draft_review', byId('due').status === 'draft_failed');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
