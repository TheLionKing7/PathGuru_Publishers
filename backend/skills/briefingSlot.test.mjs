/**
 * Run:  node backend/skills/briefingSlot.test.mjs
 * Two schedulers firing the same morning must produce ONE briefing.
 */
import { runBriefingOnce, slotDateFor, msUntilUtcHour } from './briefingSlot.js';

let pass = 0, fail = 0;
const t = (name, cond) => { cond ? (pass++, console.log('  PASS', name)) : (fail++, console.log('  FAIL', name)); };

/** briefing_run with a real primary key on (period, slot_date). */
function slotDb() {
  const rows = new Map();
  const key = (p, d) => `${p}|${d}`;
  return {
    rows,
    from() {
      const st = { op: null, patch: null, eqs: {}, or: null };
      const q = {
        insert(row) {
          const k = key(row.period, row.slot_date);
          if (rows.has(k)) return Promise.resolve({ error: { code: '23505', message: 'duplicate key value violates unique constraint' } });
          rows.set(k, { ...row });
          return Promise.resolve({ error: null });
        },
        update(patch) { st.op = 'update'; st.patch = patch; return q; },
        eq(c, v) { st.eqs[c] = v; return q; },
        or(expr) { st.or = expr; return q; },
        select() { return q; },
        then(res, rej) {
          const r = rows.get(key(st.eqs.period, st.eqs.slot_date));
          let ok = !!r;
          if (ok && st.or) {
            const m = st.or.match(/started_at\.lt\."([^"]+)"/);
            ok = r.status === 'failed' || (r.status === 'running' && m && r.started_at < m[1]);
          }
          if (ok) Object.assign(r, st.patch);
          return Promise.resolve({ data: ok ? [r] : [], error: null }).then(res, rej);
        },
      };
      return q;
    },
  };
}

const morning = new Date('2026-11-29T06:00:05Z');
const later = new Date('2026-11-29T07:00:00Z');

{
  const db = slotDb();
  let generated = 0, delivered = 0;
  const opts = (source, now) => ({ db, source, now, generate: async () => { generated++; return { summary: 'x' }; }, deliver: async () => { delivered++; } });
  const a = await runBriefingOnce('morning', opts('external 06:00 caller', morning));
  const b = await runBriefingOnce('morning', opts('in-process 07:00 timer', later));
  t('first trigger runs', a.ran === true);
  t('second trigger same UTC day is skipped', b.ran === false && b.skipped === true);
  t('exactly one generation + one WhatsApp', generated === 1 && delivered === 1);
  t('slot marked done', db.rows.get('morning|2026-11-29').status === 'done');

  const e = await runBriefingOnce('evening', opts('in-process 18:00 timer', new Date('2026-11-29T18:00:00Z')));
  t('evening is its own slot', e.ran === true && generated === 2);
  const next = await runBriefingOnce('morning', opts('timer', new Date('2026-11-30T07:00:00Z')));
  t('next day runs again', next.ran === true && generated === 3);

  const f = await runBriefingOnce('morning', { ...opts('manual', later), force: true, deliver: null });
  t('force regenerates without consuming/blocking', f.ran === true && f.forced === true && generated === 4 && delivered === 3);
}

{
  const db = slotDb();
  let n = 0;
  const gen = async () => { n++; if (n === 1) throw new Error('LLM down'); return { summary: 'ok' }; };
  await runBriefingOnce('morning', { db, now: morning, generate: gen }).catch(() => {});
  t('failed run recorded as failed', db.rows.get('morning|2026-11-29').status === 'failed');
  const r = await runBriefingOnce('morning', { db, now: later, generate: gen });
  t('a failed slot can be retaken the same day', r.ran === true && n === 2);
}

{
  const db = slotDb();
  db.rows.set('morning|2026-11-29', { period: 'morning', slot_date: '2026-11-29', status: 'running', started_at: '2026-11-29T05:00:00.000Z' });
  const r = await runBriefingOnce('morning', { db, now: later, generate: async () => ({}) });
  t('a run stuck >30 min (dead process) is retaken', r.ran === true);
  db.rows.set('evening|2026-11-29', { period: 'evening', slot_date: '2026-11-29', status: 'running', started_at: '2026-11-29T18:00:00.000Z' });
  const r2 = await runBriefingOnce('evening', { db, now: new Date('2026-11-29T18:05:00Z'), generate: async () => ({}) });
  t('a run in flight (<30 min) is not duplicated', r2.ran === false);
}

{
  let n = 0;
  const brokenDb = { from() { return { insert: async () => ({ error: { code: '42P01', message: 'relation "briefing_run" does not exist' } }) }; } };
  const r = await runBriefingOnce('morning', { db: brokenDb, now: morning, generate: async () => { n++; return {}; } }).catch((e) => ({ err: e.message }));
  t('missing table fails open (briefing still sent)', n === 1 && r.ran === true);
}

t('slot date is the UTC date', slotDateFor(new Date('2026-11-29T23:30:00-05:00')) === '2026-11-30');
t('msUntilUtcHour hits 07:00 UTC', msUntilUtcHour(7, new Date('2026-11-29T06:00:00Z')) === 3600_000);
t('msUntilUtcHour rolls to tomorrow', msUntilUtcHour(7, new Date('2026-11-29T07:00:00Z')) === 24 * 3600_000);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
