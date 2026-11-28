/**
 * Tiny in-memory Supabase stand-in for tests (no dependency).
 * Supports from(t).select/insert/update/delete with eq/neq/in/lt/lte/gte/is/or(basic)
 * /order/limit/single/maybeSingle, awaitable at any point, plus rpc(name) handlers.
 */
let _seq = 0;
export function makeFakeDb(tables = {}, rpcHandlers = {}) {
  const db = { tables, calls: [], rpcCalls: [] };
  for (const k of Object.keys(tables)) tables[k] = tables[k] || [];

  db.rpc = async (name, args) => {
    db.rpcCalls.push({ name, args });
    const h = rpcHandlers[name];
    if (!h) return { data: null, error: { message: `rpc ${name} not mocked` } };
    try { return { data: await h(args, db), error: null }; } catch (e) { return { data: null, error: { message: e.message } }; }
  };

  db.from = (table) => {
    if (!tables[table]) tables[table] = [];
    const st = { table, op: 'select', filters: [], patch: null, rows: null, single: false, maybe: false, limit: null, returning: false, order: null };
    const rowsOf = () => tables[table];
    const match = (r) => st.filters.every((f) => f(r));
    const exec = async () => {
      db.calls.push({ table, op: st.op, patch: st.patch, rows: st.rows });
      let data;
      if (st.op === 'insert') {
        const list = (Array.isArray(st.rows) ? st.rows : [st.rows]).map((r) => ({ id: r.id || `id-${++_seq}`, created_at: new Date().toISOString(), ...r }));
        rowsOf().push(...list);
        data = list;
      } else if (st.op === 'update') {
        data = rowsOf().filter(match);
        data.forEach((r) => Object.assign(r, st.patch));
      } else if (st.op === 'delete') {
        data = rowsOf().filter(match);
        tables[table] = rowsOf().filter((r) => !match(r));
      } else {
        data = rowsOf().filter(match);
        if (st.order) {
          const { col, asc } = st.order;
          data = [...data].sort((a, b) => (a[col] > b[col] ? 1 : a[col] < b[col] ? -1 : 0) * (asc ? 1 : -1));
        }
      }
      if (st.limit != null) data = data.slice(0, st.limit);
      if (st.single || st.maybe) {
        if (!data.length) return { data: null, error: st.single ? { message: 'no rows' } : null };
        return { data: data[0], error: null };
      }
      return { data, error: null, count: data.length };
    };
    const q = {
      select() { if (st.op === 'select') st.op = 'select'; st.returning = true; return q; },
      insert(rows) { st.op = 'insert'; st.rows = rows; return q; },
      update(patch) { st.op = 'update'; st.patch = patch; return q; },
      upsert(rows) { st.op = 'insert'; st.rows = rows; return q; },
      delete() { st.op = 'delete'; return q; },
      eq(c, v) { st.filters.push((r) => r[c] === v); return q; },
      neq(c, v) { st.filters.push((r) => r[c] !== v); return q; },
      in(c, vs) { st.filters.push((r) => vs.includes(r[c])); return q; },
      lt(c, v) { st.filters.push((r) => r[c] != null && r[c] < v); return q; },
      lte(c, v) { st.filters.push((r) => r[c] != null && r[c] <= v); return q; },
      gte(c, v) { st.filters.push((r) => r[c] != null && r[c] >= v); return q; },
      gt(c, v) { st.filters.push((r) => r[c] != null && r[c] > v); return q; },
      is(c, v) { st.filters.push((r) => (r[c] ?? null) === v); return q; },
      not(c, op, v) { if (op === 'is') st.filters.push((r) => (r[c] ?? null) !== v); return q; },
      or(expr) {
        // supports "a.is.null,a.lte.<iso>" style
        const parts = expr.split(',').map((p) => p.split('.'));
        st.filters.push((r) => parts.some(([c, op, ...rest]) => {
          const v = rest.join('.');
          if (op === 'is' && v === 'null') return r[c] == null;
          if (op === 'lte') return r[c] != null && r[c] <= v;
          if (op === 'lt') return r[c] != null && r[c] < v;
          if (op === 'eq') return String(r[c]) === v;
          return false;
        }));
        return q;
      },
      order(col, { ascending = true } = {}) { st.order = { col, asc: ascending }; return q; },
      limit(n) { st.limit = n; return q; },
      single() { st.single = true; return q; },
      maybeSingle() { st.maybe = true; return q; },
      then(res, rej) { return exec().then(res, rej); },
      catch(rej) { return exec().catch(rej); },
    };
    return q;
  };
  return db;
}
