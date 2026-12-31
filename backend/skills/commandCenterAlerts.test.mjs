/**
 * Run:  node backend/skills/commandCenterAlerts.test.mjs
 * Pulse Command Center alerts no-op until 0054 exists, then fire on stale workers.
 */
import { makeFakeDb } from './_fakeSupabase.mjs';
import { sweepCommandCenter } from './commandCenterAlerts.js';

let pass = 0, fail = 0;
const t = (name, cond) => { cond ? (pass++, console.log('  PASS', name)) : (fail++, console.log('  FAIL', name)); };

{
  const db = makeFakeDb({});
  db.from = () => ({
    select: () => ({
      maybeSingle: async () => ({ data: null, error: { message: 'relation "cc_command_overview" does not exist' } }),
      eq: () => ({ eq: () => ({ eq: async () => ({ data: [] }) }) }),
    }),
  });
  const r = await sweepCommandCenter({ db, post: async () => ({ ok: true }) });
  t('missing migration no-ops', r.skipped === 'migration 0054 not applied' && r.alerts.length === 0);
}

{
  const stale = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const db = makeFakeDb({
    cc_command_overview: [{ workers_online: 0, jobs_pending: 1, jobs_dead_letter: 0, runs_24h_ok: 0, runs_24h_err: 0 }],
    cc_workers: [{ worker_id: 'instabox-1', runtime: 'instabox', status: 'online', last_heartbeat_at: stale }],
    tasks: [{ id: 't1', runnable: true, status: 'pending', target_runtime: 'instabox', created_at: stale }],
  });
  const posted = [];
  const r = await sweepCommandCenter({
    db, shouldAlert: () => true, markAlerted: () => {},
    post: async (text) => { posted.push(text); return { ok: true }; },
  });
  t('stale instabox worker raises an alert', r.alerts.some((a) => /offline/i.test(a.title)));
  t('alert is posted to Slack ops helper', posted.length >= 1);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
