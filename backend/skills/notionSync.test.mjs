/**
 * Run:  node backend/skills/notionSync.test.mjs
 * Nexus Notion mirror: pure mappers, idempotent upsert by Supabase ID (create →
 * skip unchanged → update), recreate when a page was deleted in Notion, job
 * scheduling once per slot, health alerts, and the notionClient payload fixes
 * (Email as email type, "Case Study Permission" column, failure counting).
 */
import { makeFakeDb } from './_fakeSupabase.mjs';
import {
  mapLead, mapEngagement, mapNps, mapProspect, mapApproval, mapPost, mapCommission, mapAgent, agentHealth,
  runNotionSync, scheduleNotionSync, checkNotionSyncHealth, probeNotionDatabases, hashProperties,
} from './notionSync.js';
import { notion, toClientStatus, getNotionClientStats, _resetNotionClientStats } from '../notionClient.js';

let pass = 0, fail = 0;
const t = (name, cond) => { cond ? (pass++, console.log('  PASS', name)) : (fail++, console.log('  FAIL', name)); };

process.env.NOTION_API_KEY = 'test-key';
const ENV = { NOTION_API_KEY: 'test-key', NOTION_LEADS_DB_ID: 'db-leads', NOTION_PROSPECTS_DB_ID: 'db-prospects' };

// ── Fake Notion API (global fetch) ──────────────────────────────────────────
function fakeNotion() {
  const api = { pages: {}, calls: [], seq: 0, failNext: null };
  globalThis.fetch = async (url, opts = {}) => {
    const path = url.replace('https://api.notion.com/v1', '');
    const body = opts.body ? JSON.parse(opts.body) : null;
    api.calls.push({ method: opts.method, path, body });
    const reply = (status, json) => ({ ok: status < 300, status, headers: { get: () => null }, json: async () => json, text: async () => JSON.stringify(json) });
    if (api.failNext) { const f = api.failNext; api.failNext = null; return reply(f, { message: 'boom' }); }
    let m;
    if ((m = path.match(/^\/databases\/([^/]+)\/query$/))) {
      const key = body?.filter?.rich_text?.equals;
      const hit = Object.values(api.pages).find((p) => p.db === m[1] && !p.archived && p.props['Supabase ID']?.rich_text?.[0]?.text?.content === key);
      return reply(200, { results: hit ? [{ id: hit.id }] : [] });
    }
    if (path === '/pages' && opts.method === 'POST') {
      const id = `page-${++api.seq}`;
      api.pages[id] = { id, db: body.parent.database_id, props: body.properties, archived: false };
      return reply(200, { id });
    }
    if ((m = path.match(/^\/pages\/(.+)$/)) && opts.method === 'PATCH') {
      const p = api.pages[m[1]];
      if (!p || p.archived) return reply(404, { message: 'Could not find page' });
      Object.assign(p.props, body.properties);
      return reply(200, { id: p.id });
    }
    if ((m = path.match(/^\/databases\/([^/]+)$/))) {
      if (m[1] === 'db-missing') return reply(404, { message: 'not shared with integration' });
      return reply(200, { id: m[1], title: [{ plain_text: 'DB ' + m[1] }], properties: { 'Supabase ID': { type: 'rich_text' } } });
    }
    return reply(400, { message: `unmocked ${opts.method} ${path}` });
  };
  return api;
}

// ── Mappers ─────────────────────────────────────────────────────────────────
{
  const l = mapLead({ id: 'L1', company: 'Acme', email: '', track: 'automation', status: 'unqualified', lead_score: 3, intake_data: { q: 'a' }, created_at: '2026-11-01T10:00:00Z' });
  t('lead key is the Supabase id', l.key === 'L1' && l.properties['Supabase ID'].rich_text[0].text.content === 'L1');
  t('lead empty email is {email:null} (email type, not rich_text)', l.properties.Email.email === null && !('rich_text' in l.properties.Email));
  t('lead track label + status', l.properties.Track.select.name === 'AI Automation & SaaS' && l.properties.Status.select.name === 'unqualified');
  t('lead intake checkbox', l.properties['Intake Submitted'].checkbox === true);

  const e1 = mapEngagement({ id: 'E1', lead_id: 'L1', client_name: 'Acme', status: 'active', health: 'Amber', created_at: '2026-11-02T00:00:00Z' });
  t('engagement keyed by lead (one row per client)', e1.key === 'lead:L1');
  t('engagement status mapped to pipeline label', e1.properties.Status.select.name === 'Active' && e1.properties.Health.select.name === 'amber');
  t('engagement Date is create-only', !e1.properties.Date && e1.createOnly.Date.date.start === '2026-11-02');
  t('engagement without lead keyed by eng:', mapEngagement({ id: 'E2', status: 'paused' }).key === 'eng:E2');
  t('paused engagement → On Hold', mapEngagement({ id: 'E2', status: 'paused' }).properties.Status.select.name === 'On Hold');

  const n = mapNps({ id: 'N1', email: 'c@x.com', score: 9, comment: 'great', responded_at: '2026-11-03T00:00:00Z' });
  t('nps → evaluation keyed nps:, review status create-only', n.key === 'nps:N1' && n.properties.NPS.number === 9 && n.createOnly.Status.select.name === 'Pending' && !n.properties.Status);

  const p = mapProspect({ id: 'P1', company_name: 'Bee', website: 'bee.com', contact_email: 'x', status: 'drafted', market: 'NG', fit_score: 0.8 });
  t('prospect stage + invalid url/email nulled', p.properties.Stage.select.name === 'drafted' && p.properties.Website.url === null && p.properties['Contact Email'].email === null);

  const a = mapApproval({ id: 'T1', title: '[APPROVAL] Send outreach', status: 'completed', created_by: 'Marketer', input: '{"approval_type":"outreach"}', created_at: '2026-11-04T00:00:00Z' },
    { decision: 'Rejected', feedback: 'tone', slack_username: 'tosin', decided_at: '2026-11-04T01:00:00Z' });
  t('approval: prefix stripped, rejected decision → status rejected', a.properties.Name.title[0].text.content === 'Send outreach' && a.properties.Status.select.name === 'rejected' && a.properties.Decision.select.name === 'rejected');
  t('approval: requester lowercased, type from input', a.properties['Requested By'].select.name === 'marketer' && a.properties['Approval Type'].rich_text[0].text.content === 'outreach');
  t('pending approval has no decision', mapApproval({ id: 'T2', title: 'x', status: 'pending' }).properties.Decision.select === null);

  const post = mapPost({ id: 'B1', title: 'Hello', slug: 'hello', status: 'published', published_at: '2026-11-05T00:00:00Z' }, 'https://www.digitafusion.com/');
  t('post keyed post:, published URL', post.key === 'post:B1' && post.properties.URL.url === 'https://www.digitafusion.com/blog/hello');
  t('scheduled post status', mapPost({ id: 'B2', status: 'draft', scheduled_publish_at: '2026-12-01T00:00:00Z' }).properties.Status.select.name === 'scheduled');
  t('commission keyed commission:', mapCommission({ id: 'C1', angle: 'Why X', status: 'drafting' }).key === 'commission:C1');

  const now = Date.parse('2026-11-28T12:00:00Z');
  t('agent health: failing / degraded / idle / healthy',
    agentHealth({ failed: 2 }, now) === 'failing' && agentHealth({ done: 3, dead: 1 }, now) === 'degraded'
    && agentHealth({ lastActiveAt: '2026-11-01T00:00:00Z' }, now) === 'idle' && agentHealth({ done: 1, lastActiveAt: '2026-11-28T11:00:00Z' }, now) === 'healthy');
  const ag = mapAgent({ id: 'atlas', display_name: 'Atlas', last_active_at: '2026-11-28T11:59:00Z' }, { done: 4, pending: 2 }, now);
  t('agent row counts + day-precision Last Active', ag.properties['Done 24h'].number === 4 && ag.properties.Pending.number === 2 && ag.properties['Last Active'].date.start === '2026-11-28');
  t('hash ignores nothing but is stable', hashProperties({ a: 1 }) === hashProperties({ a: 1 }) && hashProperties({ a: 1 }) !== hashProperties({ a: 2 }));
  t('toClientStatus maps milestones', toClientStatus('intake_complete') === 'Intake Complete' && toClientStatus('active') === 'Active');
}

// ── runNotionSync: create → skip → update, idempotent by Supabase ID ────────
{
  const api = fakeNotion();
  const db = makeFakeDb({
    leads: [{ id: 'L1', company: 'Acme', email: 'a@acme.com', status: 'new', track: 'bd', created_at: '2026-11-01', updated_at: '2026-11-01' }],
    marketer_prospect: [{ id: 'P1', company_name: 'Bee', status: 'found', updated_at: '2026-11-01' }],
    notion_sync_state: [], notion_sync_run: [],
  });
  const r1 = await runNotionSync({ db, env: ENV, gapMs: 0 });
  t('first pass creates one page per record', r1.created === 2 && r1.failed === 0 && Object.keys(api.pages).length === 2 && r1.status === 'ok');
  t('unconfigured DBs are skipped, not failed', r1.detail.clients.skipped === 'NOTION_CLIENTS_DB_ID not set');
  t('state remembers page id + hash', db.tables.notion_sync_state.length === 2 && db.tables.notion_sync_state.every((s) => s.notion_page_id && s.content_hash));
  t('run row recorded ok', db.tables.notion_sync_run[0].status === 'ok' && db.tables.notion_sync_run[0].created === 2);

  const callsBefore = api.calls.length;
  const r2 = await runNotionSync({ db, env: ENV, gapMs: 0 });
  t('second pass with no changes makes zero Notion API calls', r2.unchanged === 2 && api.calls.length === callsBefore);

  db.tables.leads[0].status = 'qualified';
  const r3 = await runNotionSync({ db, env: ENV, gapMs: 0 });
  const leadPage = Object.values(api.pages).find((p) => p.db === 'db-leads');
  t('changed record is PATCHed in place (no duplicate page)', r3.updated === 1 && r3.created === 0 && Object.keys(api.pages).length === 2 && leadPage.props.Status.select.name === 'qualified');

  // Fresh state table (e.g. state wiped) still finds the existing page by Supabase ID.
  db.tables.notion_sync_state = [];
  db.tables.leads[0].status = 'booked';
  await runNotionSync({ db, env: ENV, gapMs: 0, only: ['leads'] });
  t('lost state → found by Supabase ID query, still no duplicate', Object.values(api.pages).filter((p) => p.db === 'db-leads').length === 1 && leadPage.props.Status.select.name === 'booked');

  // Someone deletes the page in Notion → recreated.
  leadPage.archived = true;
  db.tables.leads[0].status = 'unqualified';
  const r4 = await runNotionSync({ db, env: ENV, gapMs: 0, only: ['leads'] });
  t('deleted page is recreated once', r4.created === 1 && r4.failed === 0 && Object.values(api.pages).filter((p) => p.db === 'db-leads' && !p.archived).length === 1);

  // A Notion failure is counted, stored, and does not throw.
  db.tables.leads[0].status = 'new';
  api.failNext = 400;
  const r5 = await runNotionSync({ db, env: ENV, gapMs: 0, only: ['leads'] });
  const st = db.tables.notion_sync_state.find((s) => s.entity === 'leads');
  t('failure counted on run + state, run marked failed', r5.failed === 1 && r5.status === 'failed' && st.error_count === 1 && /400/.test(st.last_error));

  const skipped = await runNotionSync({ db, env: {}, gapMs: 0 });
  t('no NOTION_API_KEY → skipped, no calls', skipped.skipped && skipped.ok === false);
}

// ── Evaluation review status is never overwritten by the mirror ─────────────
{
  const api = fakeNotion();
  const db = makeFakeDb({ nps_surveys: [{ id: 'N1', email: 'c@x.com', score: 8, created_at: '2026-11-01' }], notion_sync_state: [], notion_sync_run: [] });
  const env = { NOTION_API_KEY: 'k', NOTION_EVALUATIONS_DB_ID: 'db-eval' };
  await runNotionSync({ db, env, gapMs: 0 });
  const page = Object.values(api.pages)[0];
  t('evaluation created with Status Pending', page.props.Status.select.name === 'Pending');
  page.props.Status = { select: { name: 'Reviewed' } };
  db.tables.nps_surveys[0].comment = 'added later';
  await runNotionSync({ db, env, gapMs: 0 });
  t('later sync updates comment but keeps Tosin\'s Status', page.props.Status.select.name === 'Reviewed' && page.props.Comment.rich_text[0].text.content === 'added later');
}

// ── scheduleNotionSync: one job per slot ────────────────────────────────────
{
  const db = makeFakeDb({ tasks: [] });
  const enq = [];
  const enqueue = async (job) => { enq.push(job); db.tables.tasks.push({ id: `t${enq.length}`, agent_id: 'nexus', type: job.type, status: 'pending', created_at: new Date().toISOString() }); return `t${enq.length}`; };
  const a = await scheduleNotionSync({ db, env: { NOTION_API_KEY: 'k' }, enqueue });
  const b = await scheduleNotionSync({ db, env: { NOTION_API_KEY: 'k' }, enqueue });
  t('first call enqueues a nexus notion_sync job', a.taskId === 't1' && enq[0].agentId === 'nexus' && enq[0].input.action === 'notion_sync' && enq[0].priority === 4);
  t('second call in the same slot is a no-op', b.skipped && enq.length === 1);
  db.tables.tasks[0].created_at = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  const c = await scheduleNotionSync({ db, env: { NOTION_API_KEY: 'k' }, enqueue });
  t('previous job still pending → no pile-up', c.skipped === 'previous sync still queued' && enq.length === 1);
  db.tables.tasks[0].status = 'completed';
  const d = await scheduleNotionSync({ db, env: { NOTION_API_KEY: 'k' }, enqueue });
  t('next slot enqueues again', d.taskId === 't2');
  const e = await scheduleNotionSync({ db, env: {}, enqueue });
  t('no key → never enqueues', e.skipped && enq.length === 2);
}

// ── Health check (Pulse) ────────────────────────────────────────────────────
{
  const now = Date.parse('2026-11-28T12:00:00Z');
  const okDb = makeFakeDb({ notion_sync_run: [{ status: 'ok', started_at: '2026-11-28T11:45:00Z', finished_at: '2026-11-28T11:46:00Z', failed: 0 }] });
  const h1 = await checkNotionSyncHealth({ db: okDb, env: { NOTION_API_KEY: 'k' }, now: () => now, clientStats: { failures24h: 0 }, uptimeSec: 7200 });
  t('healthy mirror → no alert', h1.alert === false && h1.lastOkAgeMin === 14);
  const staleDb = makeFakeDb({ notion_sync_run: [{ status: 'failed', started_at: '2026-11-28T11:45:00Z', failed: 5 }] });
  const h2 = await checkNotionSyncHealth({ db: staleDb, env: { NOTION_API_KEY: 'k' }, now: () => now, clientStats: { failures24h: 2, lastError: 'Notion API 401' }, uptimeSec: 7200 });
  t('stale + failing → alert with reason', h2.alert && h2.stale && h2.failing && /401/.test(h2.body) && /Connections/.test(h2.body));
  const h3 = await checkNotionSyncHealth({ db: staleDb, env: { NOTION_API_KEY: 'k' }, now: () => now, clientStats: { failures24h: 0 }, uptimeSec: 600 });
  t('fresh boot is not "stale"', h3.stale === false);
  t('no key → not configured, no alert', (await checkNotionSyncHealth({ db: okDb, env: {} })).alert === false);
}

// ── Probe (read-only health endpoint) ───────────────────────────────────────
{
  fakeNotion();
  const out = await probeNotionDatabases({ env: { NOTION_LEADS_DB_ID: 'db-leads', NOTION_PROSPECTS_DB_ID: 'db-missing' } });
  const leads = out.find((d) => d.key === 'leads');
  const pros = out.find((d) => d.key === 'prospects');
  t('probe: reachable DB reports title + Supabase ID', leads.reachable && leads.hasSupabaseId && leads.title === 'DB db-leads');
  t('probe: unshared DB is unreachable with error', pros.configured && !pros.reachable && /404/.test(pros.error));
  t('probe: unset DB is unconfigured', out.find((d) => d.key === 'briefings').configured === false);
}

// ── notionClient payload fixes ──────────────────────────────────────────────
{
  const api = fakeNotion();
  process.env.NOTION_LEADS_DB_ID = 'db-leads';
  process.env.NOTION_EVALUATIONS_DB_ID = 'db-eval';
  process.env.NOTION_CLIENTS_DB_ID = 'db-clients';
  await notion.createLead({ name: 'Ann', company: 'Acme', track: 'bd', status: 'new', leadId: 'L9' });
  const leadPost = api.calls.find((c) => c.path === '/pages' && c.body.parent.database_id === 'db-leads');
  t('createLead without email sends {email:null}', leadPost && leadPost.body.properties.Email.email === null);
  t('createLead keys by Supabase ID', leadPost.body.properties['Supabase ID'].rich_text[0].text.content === 'L9');
  await notion.createLead({ name: 'Ann', company: 'Acme', track: 'bd', status: 'qualified', leadId: 'L9' });
  t('second createLead for same lead updates, no duplicate', Object.values(api.pages).filter((p) => p.db === 'db-leads').length === 1);
  const patch = api.calls.filter((c) => c.method === 'PATCH').pop();
  t('lead update does not move the original Date', patch && !('Date' in patch.body.properties));

  await notion.createEvaluation({ clientName: 'Acme', clientId: 'A1', track: 'bd', nps: 9, caseStudyPermission: true, deploymentDate: '2026-11-20' });
  const ev = api.calls.find((c) => c.path === '/pages' && c.body.parent.database_id === 'db-eval');
  t('createEvaluation writes "Case Study Permission" (not "Case Study")', ev && ev.body.properties['Case Study Permission'].checkbox === true && !('Case Study' in ev.body.properties));
  t('createEvaluation seeds Status Pending + Supabase ID', ev.body.properties.Status.select.name === 'Pending' && ev.body.properties['Supabase ID'].rich_text[0].text.content === 'eval:A1:2026-11-20');

  await notion.upsertClientByLead({ leadId: 'L9', clientName: 'Acme', track: 'bd', status: 'intake_complete' });
  await notion.upsertClientByLead({ leadId: 'L9', clientName: 'Acme', track: 'bd', status: 'active' });
  const clients = Object.values(api.pages).filter((p) => p.db === 'db-clients');
  t('client pipeline: one row per client, Status moves', clients.length === 1 && clients[0].props.Status.select.name === 'Active' && clients[0].props.Date);

  _resetNotionClientStats();
  api.failNext = 400;
  const r = await notion.createLead({ name: 'Bob', leadId: 'L10' });
  const stats = getNotionClientStats();
  t('Notion error is not swallowed: counted + lastError, caller gets null', r === null && stats.failures24h === 1 && /400/.test(stats.lastError));
}

console.log(`\nnotionSync: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
