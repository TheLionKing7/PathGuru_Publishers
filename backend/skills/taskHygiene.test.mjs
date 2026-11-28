/**
 * Run:  node backend/skills/taskHygiene.test.mjs
 * Hygiene must never cancel claimable or retrying work — only abandoned inline
 * in_progress rows, and never a plan parent with live children.
 */
import { makeFakeDb } from './_fakeSupabase.mjs';
import { cancelStuckTasks, dedupePendingResearch } from './taskHygiene.js';

let pass = 0, fail = 0;
const t = (name, cond) => { cond ? (pass++, console.log('  PASS', name)) : (fail++, console.log('  FAIL', name)); };

const old = new Date(Date.now() - 5 * 3600 * 1000).toISOString();
const fresh = new Date().toISOString();
const rows = [
  { id: 'bus-pending',   status: 'pending',     runnable: true,  type: 'general', created_at: old },
  { id: 'bus-retrying',  status: 'pending',     runnable: true,  type: 'general', created_at: old, next_attempt_at: fresh, attempts: 2 },
  { id: 'bus-running',   status: 'in_progress', runnable: true,  type: 'general', created_at: old, started_at: old },
  { id: 'boss-todo',     status: 'pending',     runnable: false, type: 'client_blueprint', created_at: old },
  { id: 'approval',      status: 'pending',     runnable: false, type: 'pending_approval', created_at: old },
  { id: 'inline-dead',   status: 'in_progress', runnable: false, type: 'research', created_at: old, started_at: old },
  { id: 'inline-fresh',  status: 'in_progress', runnable: false, type: 'research', created_at: fresh, started_at: fresh },
  { id: 'plan-parent',   status: 'in_progress', runnable: false, type: 'general', created_at: old, started_at: old },
  { id: 'plan-child',    status: 'pending',     runnable: true,  type: 'general', created_at: old, parent_task_id: 'plan-parent' },
];
const db = makeFakeDb({ tasks: rows.map((r) => ({ ...r })) });
const byId = (id) => db.tables.tasks.find((r) => r.id === id);

const res = await cancelStuckTasks({ olderThanMinutes: 120, db });
t('only the abandoned inline row is reaped', res.cancelled.length === 1 && res.cancelled[0].id === 'inline-dead');
t('reaped as failed (kept by purge), not cancelled', byId('inline-dead').status === 'failed');
for (const id of ['bus-pending', 'bus-retrying', 'bus-running', 'boss-todo', 'approval', 'inline-fresh', 'plan-parent', 'plan-child']) {
  t(`untouched: ${id}`, byId(id).status === rows.find((r) => r.id === id).status);
}

const db2 = makeFakeDb({ tasks: [
  { id: 'r1', type: 'research', status: 'pending', runnable: false, created_at: fresh },
  { id: 'r2', type: 'research', status: 'pending', runnable: false, created_at: old },
  { id: 'r3', type: 'research', status: 'pending', runnable: true,  created_at: old },
  { id: 'r4', type: 'research', status: 'in_progress', runnable: false, created_at: old },
] });
await dedupePendingResearch({ dryRun: false, db: db2 }).catch(() => {});
t('dedupe never cancels bus or running research', db2.tables.tasks.find((r) => r.id === 'r3').status === 'pending' && db2.tables.tasks.find((r) => r.id === 'r4').status === 'in_progress');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
