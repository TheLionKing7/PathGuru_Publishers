/**
 * DigiFusion Intelligence Network — Nexus Notion mirror (Supabase -> Notion)
 * =========================================================================
 * Supabase is the source of truth. Every 15 minutes Nexus mirrors it one way
 * into the GuruCMS oversight board in Notion so Tosin can see the whole system
 * in one place. Approvals still happen in Slack; nothing here reads Notion back
 * into the system or calls an AI model.
 *
 *   schedule   scheduleNotionSync() enqueues one `notion_sync` job for Nexus on
 *              the job runner per 15-minute slot (idempotent)
 *   run        runNotionSync() — for each configured database: load source rows,
 *              map them to Notion properties, and upsert by "Supabase ID"
 *   idempotent notion_sync_state remembers each record's Notion page id and a
 *              hash of what was last written, so unchanged rows cost 0 API calls
 *              and no record ever gets a second page
 *   gentle     writes are spaced (Notion allows ~3 req/s); 429s honour Retry-After
 *   health     every pass is a notion_sync_run row; Pulse calls
 *              checkNotionSyncHealth() and alerts Slack when the mirror is stale
 *              or failing (plus Notion call failures counted in notionClient)
 *
 * CEO briefings are written straight into the CEO Briefings DB when they are
 * generated (nexusCeoOps.syncNotionCeoDashboard), not by this mirror.
 */

import crypto from 'node:crypto';
import { getSupabase } from '../supabaseClient.js';
import { notion as defaultNotion, props as P, toClientStatus, getNotionClientStats, notionFetch } from '../notionClient.js';

export const SYNC_SLOT_MS = 15 * 60 * 1000;
const WRITE_GAP_MS = parseInt(process.env.NOTION_SYNC_WRITE_GAP_MS || '400', 10);

/** Every Notion database GuruCMS uses, by env var. */
export const NOTION_DATABASES = Object.freeze([
  { key: 'leads',       env: 'NOTION_LEADS_DB_ID',        label: 'Inbound Leads & Intake' },
  { key: 'clients',     env: 'NOTION_CLIENTS_DB_ID',      label: 'Client Pipeline & Engagements' },
  { key: 'evaluations', env: 'NOTION_EVALUATIONS_DB_ID',  label: 'Client Evaluation Results' },
  { key: 'prospects',   env: 'NOTION_PROSPECTS_DB_ID',    label: 'Prospects & Outreach' },
  { key: 'approvals',   env: 'NOTION_APPROVALS_DB_ID',    label: 'Approvals Queue' },
  { key: 'content',     env: 'NOTION_CONTENT_DB_ID',      label: 'Content Calendar' },
  { key: 'briefings',   env: 'NOTION_BRIEFINGS_DB_ID',    label: 'CEO Briefings' },
  { key: 'agents',      env: 'NOTION_AGENT_HEALTH_DB_ID', label: 'Agent Health' },
  { key: 'tasks',       env: 'NOTION_TASKS_DB_ID',        label: 'AI Agent Task Log' },
  { key: 'blueprints',  env: 'NOTION_BLUEPRINTS_DB_ID',   label: 'Blueprints (ops room)' },
]);

const TRACK = { bd: 'Business Development', automation: 'AI Automation & SaaS', digital_media: 'Digital Media', general: 'General Enquiry' };
const trackLabel = (t) => (t ? TRACK[t] || String(t) : null);
const txt = (v) => P.richText(v == null ? '' : String(v));
const sel = (v) => (v ? P.select(String(v).slice(0, 100)) : { select: null });
const num = (v) => P.number(v == null || v === '' ? null : Number(v));
const when = (v) => P.dateTime(v || null);
const mail = (v) => ({ email: v && /@/.test(String(v)) ? String(v) : null });
const link = (v) => ({ url: v && /^https?:\/\//i.test(String(v)) ? String(v) : null });
const day = (v) => (v ? P.date(v) : { date: null });

// ── Mappers (pure) ──────────────────────────────────────────────────────────
// Each returns { key, properties, createOnly? }. `key` is the "Supabase ID".

export function mapLead(r) {
  const tl = trackLabel(r.track) || 'General Enquiry';
  const intake = r.intake_data && typeof r.intake_data === 'object' ? r.intake_data : {};
  return {
    key: String(r.id),
    properties: {
      'Name':             P.title(`${r.company || r.name || r.email || 'Unknown'} — ${tl}`),
      'Company':          txt(r.company),
      'Email':            mail(r.email),
      'Track':            sel(tl),
      'Score':            num(r.lead_score ?? r.score ?? 0),
      'Status':           sel(r.status || 'new'),
      'Source URL':       txt(r.source_url),
      'Intake Submitted': P.checkbox(Object.keys(intake).length > 0),
      'Date':             day(r.created_at),
      'Booked At':        when(r.booked_at),
      'Company Size':     txt(r.company_size),
      'Timeline':         txt(r.timeline),
      'Supabase ID':      txt(r.id),
    },
  };
}

export function mapEngagement(r) {
  const key = r.lead_id ? `lead:${r.lead_id}` : `eng:${r.id}`;
  const tl = trackLabel(r.track);
  const status = String(r.status || '').toLowerCase() === 'paused' ? 'On Hold' : toClientStatus(r.status || 'Discovery');
  const properties = {
    'Name':           P.title(`${r.client_name || 'Client'}${tl ? ` — ${tl}` : ''}`),
    'Company':        txt(r.client_name),
    'Status':         sel(status),
    'Current Phase':  txt(r.current_phase),
    'Health':         sel(r.health && ['green', 'amber', 'red'].includes(String(r.health).toLowerCase()) ? String(r.health).toLowerCase() : null),
    'Contract Value': num(r.contract_value),
    'Lead ID':        txt(r.lead_id),
    'Supabase ID':    txt(key),
  };
  if (tl) properties['Track'] = sel(tl);
  return { key, properties, createOnly: { 'Date': day(r.started_at || r.created_at) } };
}

export function mapNps(r) {
  const key = `nps:${r.id}`;
  return {
    key,
    properties: {
      'Name':        P.title(`Evaluation — ${r.email || 'client'} (NPS ${r.score ?? '—'})`),
      'Client':      txt(r.email),
      'NPS':         num(r.score),
      'Comment':     txt(r.comment),
      'Date':        day(r.responded_at || r.sent_at || r.created_at),
      'Supabase ID': txt(key),
    },
    // Tosin owns the review status once a row exists.
    createOnly: { 'Status': P.select('Pending') },
  };
}

export function mapProspect(r) {
  return {
    key: String(r.id),
    properties: {
      'Name':            P.title(r.company_name || r.domain || 'Prospect'),
      'Stage':           sel(r.status || 'found'),
      'Domain':          txt(r.domain),
      'Website':         link(r.website),
      'Market':          sel(r.market),
      'City':            txt(r.city),
      'Sector':          sel(r.sector),
      'Contact Email':   mail(r.contact_email),
      'Fit Score':       num(r.fit_score),
      'Sender':          sel(r.sender_persona),
      'Consent Basis':   txt(r.consent_basis),
      'Reply Sentiment': sel(r.reply_sentiment),
      'Lost Reason':     txt(r.lost_reason),
      'Drafted At':      when(r.drafted_at),
      'Sent At':         when(r.sent_at),
      'Replied At':      when(r.replied_at),
      'Lead ID':         txt(r.lead_id),
      'Supabase ID':     txt(r.id),
    },
  };
}

function parseJson(v) {
  if (!v) return {};
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return {}; }
}

export function mapApproval(task, event = null) {
  const input = parseJson(task.input);
  const decision = event?.decision ? String(event.decision).toLowerCase() : null;
  let status = task.status || 'pending';
  if (status === 'completed' && decision) status = decision.startsWith('reject') ? 'rejected' : 'approved';
  return {
    key: String(task.id),
    properties: {
      'Name':          P.title(String(task.title || 'Approval').replace(/^\[APPROVAL\]\s*/i, '').slice(0, 200)),
      'Status':        sel(status),
      'Requested By':  sel(String(task.created_by || task.agent_id || '').toLowerCase() || null),
      'Approval Type': txt(event?.approval_type || input.approval_type || input.approvalType || input.kind || ''),
      'Decision':      sel(decision ? (decision.startsWith('reject') ? 'rejected' : decision.startsWith('edit') ? 'edited' : 'approved') : null),
      'Decided By':    txt(event?.slack_username || event?.slack_user_id || ''),
      'Feedback':      txt(event?.feedback || ''),
      'Requested At':  when(task.created_at),
      'Decided At':    when(event?.decided_at || (task.status !== 'pending' ? task.completed_at : null)),
      'Supabase ID':   txt(task.id),
    },
  };
}

export function mapPost(r, siteBase = 'https://www.digitafusion.com') {
  const key = `post:${r.id}`;
  const status = r.status === 'published' ? 'published' : (r.scheduled_publish_at ? 'scheduled' : (r.status || 'draft'));
  return {
    key,
    properties: {
      'Name':          P.title(r.title || r.slug || 'Untitled post'),
      'Kind':          P.select('Post'),
      'Status':        sel(status),
      'Scheduled For': when(r.scheduled_publish_at),
      'Published At':  when(r.published_at),
      'URL':           link(r.status === 'published' && r.slug ? `${siteBase.replace(/\/$/, '')}/blog/${r.slug}` : null),
      'Focus Keyword': txt(r.focus_keyword),
      'Supabase ID':   txt(key),
    },
  };
}

export function mapCommission(r) {
  const key = `commission:${r.id}`;
  return {
    key,
    properties: {
      'Name':          P.title(String(r.angle || r.source_note || r.source_url || 'Content commission').slice(0, 200)),
      'Kind':          P.select('Commission'),
      'Status':        sel(r.status),
      'Published At':  when(r.closed_at && r.published_url ? r.closed_at : null),
      'URL':           link(r.published_url),
      'Angle':         txt(r.angle),
      'Supabase ID':   txt(key),
    },
  };
}

/** Health per agent from its task counts. */
export function agentHealth({ done = 0, failed = 0, dead = 0, lastActiveAt = null }, now = Date.now()) {
  if ((failed + dead) > 0 && done === 0) return 'failing';
  if ((failed + dead) > 0) return 'degraded';
  if (!lastActiveAt || now - new Date(lastActiveAt).getTime() > 24 * 60 * 60 * 1000) return done > 0 ? 'healthy' : 'idle';
  return 'healthy';
}

export function mapAgent(a, stats = {}, now = Date.now()) {
  const s = { done: 0, failed: 0, dead: 0, pending: 0, ...stats };
  return {
    key: String(a.id),
    properties: {
      'Name':         P.title(a.display_name || a.id),
      'Health':       sel(agentHealth({ ...s, lastActiveAt: a.last_active_at }, now)),
      'Role':         txt(a.role),
      'Agent Status': txt(a.status),
      // Day precision so an agent being busy every few minutes does not force a write.
      'Last Active':  day(a.last_active_at),
      'Done 24h':     num(s.done),
      'Failed 24h':   num(s.failed),
      'Pending':      num(s.pending),
      'Dead Letters': num(s.dead),
      'Supabase ID':  txt(a.id),
    },
  };
}

// ── Loaders (Supabase reads) ────────────────────────────────────────────────

async function rows(q) {
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return data || [];
}

const LOADERS = {
  leads: async (db) => (await rows(db.from('leads')
    .select('id, name, email, company, status, score, lead_score, track, source_url, company_size, timeline, booked_at, intake_data, created_at, updated_at')
    .order('updated_at', { ascending: false }).limit(200))).map(mapLead),

  clients: async (db) => (await rows(db.from('engagements')
    .select('id, client_name, lead_id, track, status, current_phase, health, contract_value, started_at, created_at, updated_at')
    .order('updated_at', { ascending: false }).limit(200))).map(mapEngagement),

  evaluations: async (db) => (await rows(db.from('nps_surveys')
    .select('id, email, score, comment, sent_at, responded_at, status, created_at')
    .order('created_at', { ascending: false }).limit(200)))
    .filter((r) => r.score != null || r.responded_at).map(mapNps),

  prospects: async (db) => (await rows(db.from('marketer_prospect')
    .select('id, domain, company_name, website, market, city, sector, contact_email, consent_basis, fit_score, status, lost_reason, drafted_at, sent_at, replied_at, reply_sentiment, lead_id, sender_persona, updated_at')
    .order('updated_at', { ascending: false }).limit(300))).map(mapProspect),

  approvals: async (db) => {
    const tasks = await rows(db.from('tasks')
      .select('id, title, status, created_by, agent_id, input, created_at, completed_at, updated_at')
      .eq('type', 'pending_approval').order('created_at', { ascending: false }).limit(100));
    if (!tasks.length) return [];
    const events = await rows(db.from('approval_event')
      .select('approval_id, approval_type, decision, feedback, slack_user_id, slack_username, decided_at')
      .in('approval_id', tasks.map((t) => t.id)));
    const latest = {};
    for (const e of events) {
      if (!latest[e.approval_id] || String(e.decided_at) > String(latest[e.approval_id].decided_at)) latest[e.approval_id] = e;
    }
    return tasks.map((t) => mapApproval(t, latest[t.id] || null));
  },

  content: async (db) => {
    const siteBase = process.env.DIGIFUSION_API_URL || 'https://www.digitafusion.com';
    const posts = await rows(db.from('posts')
      .select('id, title, slug, status, scheduled_publish_at, published_at, focus_keyword, updated_at')
      .order('updated_at', { ascending: false }).limit(100));
    const commissions = await rows(db.from('content_commission')
      .select('id, angle, status, source_note, source_url, published_url, commissioned_at, closed_at')
      .order('commissioned_at', { ascending: false }).limit(100));
    return [...posts.map((p) => mapPost(p, siteBase)), ...commissions.map(mapCommission)];
  },

  agents: async (db, now) => {
    const agents = await rows(db.from('agents').select('id, display_name, role, status, last_active_at'));
    const since = new Date(now - 24 * 60 * 60 * 1000).toISOString();
    const recent = await rows(db.from('tasks').select('agent_id, status, updated_at')
      .gte('updated_at', since).limit(2000));
    const open = await rows(db.from('tasks').select('agent_id, status')
      .in('status', ['pending', 'in_progress', 'dead_letter']).limit(2000));
    const stats = {};
    const bump = (id, k) => { const s = (stats[id] ||= { done: 0, failed: 0, dead: 0, pending: 0 }); s[k]++; };
    for (const t of recent) {
      if (t.status === 'completed') bump(t.agent_id, 'done');
      else if (t.status === 'failed') bump(t.agent_id, 'failed');
    }
    for (const t of open) {
      if (t.status === 'dead_letter') bump(t.agent_id, 'dead');
      else bump(t.agent_id, 'pending');
    }
    return agents.map((a) => mapAgent(a, stats[a.id], now));
  },
};

/** Which databases the mirror fills (briefings and the task log are written directly). */
export const MIRRORED = Object.freeze(['leads', 'clients', 'evaluations', 'prospects', 'approvals', 'content', 'agents']);

export function mapCommandOverview(row = {}, extras = {}) {
  const key = 'cc:overview';
  return {
    key,
    properties: {
      'Name':          P.title('Command Center Status'),
      'Health':        sel((row.jobs_dead_letter || 0) > 0 || (row.workers_online || 0) === 0 ? 'degraded' : 'healthy'),
      'Role':          txt(`workers_online=${row.workers_online ?? 0}; pending=${row.jobs_pending ?? 0}; dead_letter=${row.jobs_dead_letter ?? 0}; runs_24h_ok=${row.runs_24h_ok ?? 0}; runs_24h_err=${row.runs_24h_err ?? 0}${extras.quota ? `; quota=${extras.quota}` : ''}`),
      'Agent Status':  txt((row.workers_online || 0) > 0 ? 'online' : 'idle'),
      'Last Active':   day(new Date().toISOString()),
      'Done 24h':      num(row.runs_24h_ok ?? 0),
      'Failed 24h':    num(row.runs_24h_err ?? 0),
      'Pending':       num(row.jobs_pending ?? 0),
      'Dead Letters':  num(row.jobs_dead_letter ?? 0),
      'Supabase ID':   txt(key),
    },
  };
}

async function mirrorCommandOverview({ db, client, env, now, gapMs, totals }) {
  const databaseId = env.NOTION_COMMAND_DB_ID || env.NOTION_AGENT_HEALTH_DB_ID;
  if (!databaseId) return { skipped: 'NOTION_AGENT_HEALTH_DB_ID not set' };
  let overview;
  try {
    const { data, error } = await db.from('cc_command_overview').select('*').maybeSingle();
    if (error) {
      if (/does not exist|schema cache|Could not find/i.test(error.message || '')) return { skipped: 'migration 0054 not applied' };
      throw new Error(error.message);
    }
    overview = data;
  } catch (e) {
    if (/does not exist|schema cache|Could not find/i.test(e.message || '')) return { skipped: 'migration 0054 not applied' };
    throw e;
  }
  if (!overview) return { skipped: 'cc_command_overview empty' };

  let quota = '';
  try {
    const { data: qrows } = await db.from('cc_llm_quota_state').select('provider, rpd_used, rpd_limit');
    quota = (qrows || []).map((q) => `${q.provider}:${q.rpd_used}/${q.rpd_limit}`).join(',');
  } catch { /* quota table optional */ }

  const rec = mapCommandOverview(overview, { quota });
  const state = await loadState(db, 'agents').catch(() => ({}));
  const hash = hashProperties({ p: rec.properties, c: rec.createOnly || {} });
  const st = state[rec.key];
  const d = { created: 0, updated: 0, unchanged: 0, failed: 0 };
  if (st && st.notion_page_id && st.content_hash === hash) { d.unchanged++; totals.unchanged++; return d; }
  try {
    const pageId = await client.upsertPage({
      databaseId,
      supabaseId: rec.key,
      pageId: st?.notion_page_id || null,
      properties: { ...rec.properties, 'Synced At': P.dateTime(new Date(now())) },
      createOnly: rec.createOnly || {},
    });
    if (st?.notion_page_id && st.notion_page_id === pageId) { d.updated++; totals.updated++; }
    else { d.created++; totals.created++; }
    await saveState(db, 'agents', rec.key, st, {
      notion_page_id: pageId, content_hash: hash, synced_at: new Date(now()).toISOString(),
      last_error: null, error_count: 0,
    });
  } catch (e) {
    d.failed++; totals.failed++;
    console.error(`[NotionSync] command overview failed: ${e.message}`);
  }
  if (gapMs) await sleep(gapMs);
  return d;
}

export function hashProperties(properties) {
  return crypto.createHash('sha1').update(JSON.stringify(properties)).digest('hex');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function loadState(db, entity) {
  const list = await rows(db.from('notion_sync_state').select('source_id, notion_page_id, content_hash, error_count').eq('entity', entity));
  return Object.fromEntries(list.map((s) => [s.source_id, s]));
}

async function saveState(db, entity, sourceId, existing, patch) {
  const row = { ...patch, updated_at: new Date().toISOString() };
  if (existing) {
    const { error } = await db.from('notion_sync_state').update(row).eq('entity', entity).eq('source_id', sourceId);
    if (error) console.warn('[NotionSync] state update error:', error.message);
  } else {
    const { error } = await db.from('notion_sync_state').insert({ entity, source_id: sourceId, ...row });
    if (error) console.warn('[NotionSync] state insert error:', error.message);
  }
}

/**
 * One mirror pass. Never throws for a Notion failure: failures are counted,
 * stored on the record's state row and on the run row, and logged.
 */
export async function runNotionSync({
  db = getSupabase(), client = defaultNotion, env = process.env, now = () => Date.now(),
  only = null, gapMs = WRITE_GAP_MS,
} = {}) {
  if (!db) return { ok: false, error: 'no_db' };
  if (!env.NOTION_API_KEY) return { ok: false, skipped: 'NOTION_API_KEY not set' };

  const totals = { created: 0, updated: 0, unchanged: 0, failed: 0 };
  const detail = {};
  const { data: run } = await db.from('notion_sync_run').insert({ status: 'running' }).select('id').single();
  const runId = run?.id || null;

  for (const entity of MIRRORED) {
    if (only && !only.includes(entity)) continue;
    const cfg = NOTION_DATABASES.find((d) => d.key === entity);
    const databaseId = env[cfg.env];
    if (!databaseId) { detail[entity] = { skipped: `${cfg.env} not set` }; continue; }

    const d = (detail[entity] = { created: 0, updated: 0, unchanged: 0, failed: 0 });
    let records;
    let state;
    try {
      records = await LOADERS[entity](db, now());
      state = await loadState(db, entity);
    } catch (e) {
      d.error = `load: ${e.message}`;
      console.warn(`[NotionSync] ${entity} load failed:`, e.message);
      continue;
    }

    for (const rec of records) {
      const hash = hashProperties({ p: rec.properties, c: rec.createOnly || {} });
      const st = state[rec.key];
      if (st && st.notion_page_id && st.content_hash === hash) { d.unchanged++; continue; }
      try {
        const pageId = await client.upsertPage({
          databaseId,
          supabaseId: rec.key,
          pageId: st?.notion_page_id || null,
          properties: { ...rec.properties, 'Synced At': P.dateTime(new Date(now())) },
          createOnly: rec.createOnly || {},
        });
        if (st?.notion_page_id && st.notion_page_id === pageId) d.updated++; else d.created++;
        await saveState(db, entity, rec.key, st, {
          notion_page_id: pageId, content_hash: hash, synced_at: new Date(now()).toISOString(),
          last_error: null, error_count: 0,
        });
      } catch (e) {
        d.failed++;
        console.error(`[NotionSync] ${entity} ${rec.key} failed: ${e.message}`);
        await saveState(db, entity, rec.key, st, {
          last_error: String(e.message).slice(0, 500), last_error_at: new Date(now()).toISOString(),
          error_count: (st?.error_count || 0) + 1,
        });
      }
      if (gapMs) await sleep(gapMs);
    }
    for (const k of Object.keys(totals)) totals[k] += d[k];
  }

  /* Command Center overview — no-op until 0054 is applied. Zero extra LLM calls. */
  try {
    const cc = await mirrorCommandOverview({ db, client, env, now, gapMs, totals });
    if (cc) detail.command = cc;
  } catch (e) {
    detail.command = { skipped: e.message };
    console.warn('[NotionSync] command overview skipped:', e.message);
  }

  const anyLoadError = Object.values(detail).some((x) => x.error);
  const status = totals.failed === 0 && !anyLoadError ? 'ok'
    : (totals.created + totals.updated + totals.unchanged) > 0 ? 'partial' : 'failed';
  if (runId) {
    await db.from('notion_sync_run').update({
      ...totals, status, detail, finished_at: new Date(now()).toISOString(),
    }).eq('id', runId);
  }
  // Keep the run log bounded (96 rows/day): drop runs older than 30 days.
  await db.from('notion_sync_run').delete()
    .lt('started_at', new Date(now() - 30 * 24 * 60 * 60 * 1000).toISOString())
    .then(() => {}, () => {});
  if (totals.created || totals.updated || totals.failed) {
    console.log('[NotionSync]', JSON.stringify({ status, ...totals }));
  }
  return { ok: status !== 'failed', status, ...totals, detail, runId };
}

/** Enqueue one Nexus `notion_sync` job per 15-minute slot (idempotent). */
export async function scheduleNotionSync({ db = getSupabase(), env = process.env, now = () => Date.now(), enqueue = null } = {}) {
  if (!db) return { ok: false, error: 'no_db' };
  if (!env.NOTION_API_KEY) return { ok: false, skipped: 'NOTION_API_KEY not set' };
  const since = new Date(now() - SYNC_SLOT_MS + 30_000).toISOString();
  const open = await rows(db.from('tasks').select('id, status, created_at')
    .eq('agent_id', 'nexus').eq('type', 'notion_sync').gte('created_at', since).limit(1));
  if (open.length) return { ok: true, skipped: 'already scheduled this slot', taskId: open[0].id };
  const stuck = await rows(db.from('tasks').select('id')
    .eq('agent_id', 'nexus').eq('type', 'notion_sync').in('status', ['pending', 'in_progress']).limit(1));
  if (stuck.length) return { ok: true, skipped: 'previous sync still queued', taskId: stuck[0].id };
  const doEnqueue = enqueue || (await import('./jobRunner.js')).enqueueAgentJob;
  const taskId = await doEnqueue({
    agentId: 'nexus', createdBy: 'nexus', type: 'notion_sync', priority: 4, maxAttempts: 2, db,
    title: `Notion sync — ${new Date(now()).toISOString().slice(0, 16)}Z`,
    input: { action: 'notion_sync' },
  });
  return { ok: Boolean(taskId), taskId };
}

/** Pulse check: is the mirror running and are Notion writes succeeding? */
export async function checkNotionSyncHealth({
  db = getSupabase(), env = process.env, now = () => Date.now(), clientStats = getNotionClientStats(),
  uptimeSec = process.uptime(),
} = {}) {
  if (!env.NOTION_API_KEY) return { configured: false, alert: false };
  const since24 = new Date(now() - 24 * 60 * 60 * 1000).toISOString();
  const runs = db ? await rows(db.from('notion_sync_run').select('status, started_at, finished_at, failed, error')
    .gte('started_at', since24).order('started_at', { ascending: false }).limit(200)).catch(() => []) : [];
  const lastOk = runs.find((r) => r.status === 'ok' || r.status === 'partial');
  const syncFailures = runs.reduce((n, r) => n + (r.failed || 0), 0);
  const failures24h = syncFailures + (clientStats?.failures24h || 0);
  const lastOkAgeMin = lastOk ? Math.round((now() - new Date(lastOk.finished_at || lastOk.started_at).getTime()) / 60000) : null;
  const stale = uptimeSec > 3600 && (lastOkAgeMin == null || lastOkAgeMin > 120);
  const failing = failures24h > 3;
  const reasons = [];
  if (stale) reasons.push(lastOkAgeMin == null ? 'no successful Notion sync in the last 24 h' : `last successful Notion sync ${lastOkAgeMin} min ago`);
  if (failing) reasons.push(`${failures24h} Notion write failure(s) in 24 h${clientStats?.lastError ? ` — last: ${clientStats.lastError}` : ''}`);
  return {
    configured: true, alert: stale || failing, stale, failing, failures24h, lastOkAgeMin,
    runs24h: runs.length,
    title: 'Notion oversight board is not syncing',
    body: `${reasons.join('; ')}. Check NOTION_API_KEY and that the PathGuru integration is connected to the GuruCMS page in Notion (••• → Connections). GET /api/agents/notion/health shows each database.`,
  };
}

/** Post a Notion health alert to the Slack ops channel (best effort). */
export async function alertNotionSync(health) {
  try {
    const { postSlackMessage, slackChannelFor } = await import('./slackNotify.js');
    const channel = slackChannelFor('ops');
    if (!channel) return { ok: false, error: 'SLACK_OPS_CHANNEL unset' };
    return await postSlackMessage({ channel, text: `:warning: *${health.title}* — ${health.body}` });
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** Read-only probe of every configured database (no writes). */
export async function probeNotionDatabases({ env = process.env, fetchDb = (id) => notionFetch(`/databases/${id}`) } = {}) {
  const out = [];
  for (const d of NOTION_DATABASES) {
    const id = env[d.env];
    if (!id) { out.push({ ...d, configured: false, reachable: false }); continue; }
    try {
      const meta = await fetchDb(id);
      const title = meta?.title?.map?.((t) => t.plain_text).join('') || null;
      const hasKey = Boolean(meta?.properties?.['Supabase ID']) || d.key === 'tasks';
      out.push({ ...d, configured: true, reachable: true, title, hasSupabaseId: hasKey });
    } catch (e) {
      out.push({ ...d, configured: true, reachable: false, error: e.message.slice(0, 200) });
    }
  }
  return out;
}
