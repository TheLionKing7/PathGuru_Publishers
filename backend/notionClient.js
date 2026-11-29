/**
 * DigiFusion Intelligence Network — Notion Client
 * =================================================
 * Lightweight wrapper around the Notion REST API (no npm package required).
 *
 * Requires:
 *   NOTION_API_KEY          — Integration token from notion.so/my-integrations
 *   NOTION_LEADS_DB_ID      — Database for leads / intake submissions
 *   NOTION_CLIENTS_DB_ID    — Database for active client projects
 *   NOTION_EVALUATIONS_DB_ID — Database for post-service evaluations
 *   NOTION_TASKS_DB_ID      — Database for agent task log (optional)
 *
 * Usage:
 *   import { notion } from './notionClient.js';
 *   await notion.createLead({ name, company, challenge, track, score, intake });
 *   await notion.createEvaluation({ clientName, track, responses });
 *   await notion.updateClientStatus(pageId, status);
 */

const NOTION_VERSION = '2022-06-28';
const BASE_URL = 'https://api.notion.com/v1';

function headers() {
  return {
    'Authorization': `Bearer ${process.env.NOTION_API_KEY}`,
    'Content-Type': 'application/json',
    'Notion-Version': NOTION_VERSION,
  };
}

// ── Failure accounting ─────────────────────────────────────────────────────
// Every Notion call goes through notionFetch, so this is the one place that
// counts failures. Callers still get null back (a Notion outage must never kill
// a task), but the failure is logged with a [Notion] prefix and counted here so
// Pulse can alert instead of the error vanishing silently.
const FAILURE_WINDOW_MS = 24 * 60 * 60 * 1000;
const _stats = { calls: 0, failures: [], lastError: null, lastErrorAt: null, lastOkAt: null };

function recordFailure(message) {
  const now = Date.now();
  _stats.failures.push(now);
  while (_stats.failures.length && now - _stats.failures[0] > FAILURE_WINDOW_MS) _stats.failures.shift();
  _stats.lastError = String(message || '').slice(0, 300);
  _stats.lastErrorAt = new Date(now).toISOString();
}

/** Snapshot of Notion call health since boot (failures counted over 24 h). */
export function getNotionClientStats() {
  const now = Date.now();
  const failures24h = _stats.failures.filter((t) => now - t <= FAILURE_WINDOW_MS).length;
  return { calls: _stats.calls, failures24h, lastError: _stats.lastError, lastErrorAt: _stats.lastErrorAt, lastOkAt: _stats.lastOkAt };
}

/** Test hook. */
export function _resetNotionClientStats() {
  _stats.calls = 0; _stats.failures = []; _stats.lastError = null; _stats.lastErrorAt = null; _stats.lastOkAt = null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function notionFetch(path, method = 'GET', body = null, { fetchImpl = fetch, retries = 2 } = {}) {
  const opts = {
    method,
    headers: headers(),
  };
  if (body) opts.body = JSON.stringify(body);

  for (let attempt = 0; ; attempt++) {
    _stats.calls++;
    let res;
    try {
      res = await fetchImpl(`${BASE_URL}${path}`, opts);
    } catch (e) {
      recordFailure(e.message);
      console.error(`[Notion] ${method} ${path} network error: ${e.message}`);
      throw e;
    }
    // Rate limited or a transient 5xx: honour Retry-After, then retry (bounded).
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      const ra = parseFloat(res.headers?.get?.('retry-after') || '');
      await sleep(Number.isFinite(ra) ? Math.min(ra * 1000, 30_000) : 1000 * (attempt + 1));
      continue;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`Notion API ${res.status}: ${text.slice(0, 200)}`);
      err.status = res.status;
      recordFailure(err.message);
      console.error(`[Notion] ${method} ${path} failed: ${err.message}`);
      throw err;
    }
    _stats.lastOkAt = new Date().toISOString();
    return res.json();
  }
}

// ── Property builders ──────────────────────────────────────────────────────

function title(text)         { return { title: [{ text: { content: String(text || '').slice(0, 2000) } }] }; }
function richText(text)      { return { rich_text: [{ text: { content: String(text || '').slice(0, 2000) } }] }; }
function select(name)        { return { select: { name: String(name || 'Unknown') } }; }
function multiSelect(names)  { return { multi_select: (names || []).map(n => ({ name: String(n) })) }; }
function number(val)         { return { number: typeof val === 'number' ? val : null }; }
function date(d)             { return { date: { start: d ? new Date(d).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10) } }; }
function dateTime(d)         { return d ? { date: { start: new Date(d).toISOString() } } : { date: null }; }
function checkbox(val)       { return { checkbox: Boolean(val) }; }
function url(href)           { return { url: href || null }; }
function email(addr)         { return { email: addr || null }; }
function phone(num)          { return { phone_number: num || null }; }

export const props = { title, richText, select, multiSelect, number, date, dateTime, checkbox, url, email, phone };

// ── Page content helpers ───────────────────────────────────────────────────

function paragraphBlock(text) {
  return {
    object: 'block',
    type: 'paragraph',
    paragraph: { rich_text: [{ type: 'text', text: { content: String(text || '').slice(0, 2000) } }] },
  };
}

function headingBlock(text, level = 2) {
  const type = `heading_${level}`;
  return {
    object: 'block',
    type,
    [type]: { rich_text: [{ type: 'text', text: { content: String(text).slice(0, 2000) } }] },
  };
}

function dividerBlock() {
  return { object: 'block', type: 'divider', divider: {} };
}

function bulletBlock(text) {
  return {
    object: 'block',
    type: 'bulleted_list_item',
    bulleted_list_item: { rich_text: [{ type: 'text', text: { content: String(text || '').slice(0, 2000) } }] },
  };
}

function calloutBlock(text, emoji = '📌') {
  return {
    object: 'block',
    type: 'callout',
    callout: {
      rich_text: [{ type: 'text', text: { content: String(text || '').slice(0, 2000) } }],
      icon: { type: 'emoji', emoji },
    },
  };
}

function chunkText(text, maxLen = 1900) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  const chunks = [];
  for (let i = 0; i < raw.length; i += maxLen) {
    chunks.push(raw.slice(i, i + maxLen));
  }
  return chunks;
}

// ── Notion is not configured? return graceful no-op ───────────────────────

function isConfigured() {
  return Boolean(process.env.NOTION_API_KEY);
}

const CLIENT_STATUS = {
  discovery: 'Discovery', intake_complete: 'Intake Complete', 'intake complete': 'Intake Complete',
  strategy_session_booked: 'Strategy Session Booked', 'session booked': 'Strategy Session Booked',
  'strategy session booked': 'Strategy Session Booked', active: 'Active', renewed: 'Active',
  on_hold: 'On Hold', 'on hold': 'On Hold', evaluation_triggered: 'Completed', 'evaluation triggered': 'Completed',
  evaluation_complete: 'Completed', 'evaluation complete': 'Completed', completed: 'Completed', churned: 'Churned',
};

/** Map a lifecycle milestone or label onto the Client Pipeline "Status" options. */
export function toClientStatus(value) {
  const key = String(value || '').trim().toLowerCase();
  return CLIENT_STATUS[key] || CLIENT_STATUS[key.replace(/\s+/g, '_')] || 'Discovery';
}

// ══════════════════════════════════════════════════════════════════════════
// PUBLIC API
// ══════════════════════════════════════════════════════════════════════════

export const notion = {

  // ── Health check ──────────────────────────────────────────────────────

  async ping() {
    if (!isConfigured()) return { ok: false, reason: 'NOTION_API_KEY not set' };
    try {
      const me = await notionFetch('/users/me');
      const tasksOk = !!process.env.NOTION_TASKS_DB_ID;
      const leadsOk = !!process.env.NOTION_LEADS_DB_ID;
      return {
        ok: true,
        workspace: process.env.NOTION_WORKSPACE_ID || me?.bot?.workspace_name || 'connected',
        tasksDb:  tasksOk,
        leadsDb:  leadsOk,
        clientsDb: !!process.env.NOTION_CLIENTS_DB_ID,
      };
    } catch (e) {
      return { ok: false, reason: e.message };
    }
  },

  // ── LEADS & INTAKE ─────────────────────────────────────────────────────

  /**
   * Create or update a lead / intake record in the Notion Leads DB.
   * @param {object} p
   * @param {string} p.name
   * @param {string} p.email
   * @param {string} p.company
   * @param {string} p.track — 'bd' | 'automation' | 'digital_media' | 'general'
   * @param {number} p.score — 0–5 qualification score
   * @param {string} p.status — 'cold' | 'warm' | 'qualified'
   * @param {string} p.challenge
   * @param {string} p.sourceUrl
   * @param {object} p.intake — full intake question/answer map
   * @param {string} p.sessionId
   * @returns {string|null} — Notion page ID of the created record
   */
  async createLead({ name, email, company, track, score, status, challenge, sourceUrl, intake = {}, sessionId, leadId } = {}) {
    if (!isConfigured() || !process.env.NOTION_LEADS_DB_ID) return null;

    const trackLabel = { bd: 'Business Development', automation: 'AI Automation & SaaS', digital_media: 'Digital Media', general: 'General Enquiry' }[track] || 'General Enquiry';
    const pageTitle = `${company || name || 'Unknown'} — ${trackLabel}`;

    const intakeSections = Object.entries(intake).map(([q, a]) => [
      headingBlock(q, 3),
      paragraphBlock(a || '—'),
    ]).flat();

    const children = [
      calloutBlock(`Qualification score: ${score || 0}/5 · Status: ${status || 'cold'} · Track: ${trackLabel}`, '🎯'),
      dividerBlock(),
      headingBlock('Business Challenge'),
      paragraphBlock(challenge || '—'),
      dividerBlock(),
      ...(intakeSections.length ? [headingBlock('Intake Responses'), ...intakeSections, dividerBlock()] : []),
      headingBlock('Source'),
      paragraphBlock(sourceUrl || '—'),
    ];

    const trackProp = { BD: 'Business Development', automation: 'AI Automation & SaaS', digital_media: 'Digital Media', general: 'General Enquiry' }[track] || 'General Enquiry';

    // Email is an email-type property: an empty value must be { email: null }.
    // Sending rich_text here made Notion reject every lead without an email.
    const properties = {
      'Name':             title(pageTitle),
      'Company':          richText(company || ''),
      'Email':            { email: email || null },
      'Track':            select(trackLabel),
      'Score':            number(score || 0),
      'Status':           select(status || 'cold'),
      'Source URL':       richText(sourceUrl || ''),
      'Intake Submitted': checkbox(Object.keys(intake || {}).length > 0),
      'Date':             date(new Date()),
    };
    if (leadId) properties['Supabase ID'] = richText(String(leadId));

    try {
      const pageId = await this.upsertPage({
        databaseId: process.env.NOTION_LEADS_DB_ID,
        supabaseId: leadId ? String(leadId) : null,
        properties,
        children,
        updateOmit: ['Date'],
      });
      console.log(`[Notion] Lead upserted: ${pageId} — ${pageTitle}`);
      return pageId;
    } catch (e) {
      console.error('[Notion] createLead error:', e.message);
      return null;
    }
  },

  // ── POST-SERVICE EVALUATIONS ───────────────────────────────────────────

  /**
   * Save a post-service evaluation to Notion.
   * @param {object} p
   * @param {string} p.clientName
   * @param {string} p.clientId
   * @param {string} p.track — 'bd' | 'automation' | 'digital_media'
   * @param {string} p.evaluatorName
   * @param {string} p.deploymentDate
   * @param {object} p.responses — question → answer map
   * @param {number} p.nps — 0–10
   * @param {string} p.nextBottleneck
   * @param {boolean} p.caseStudyPermission
   */
  async createEvaluation({ clientName, clientId, track, evaluatorName, deploymentDate, responses = {}, nps, nextBottleneck, caseStudyPermission } = {}) {
    if (!isConfigured() || !process.env.NOTION_EVALUATIONS_DB_ID) return null;

    const trackLabel = { bd: 'Business Development', automation: 'AI Automation & SaaS', digital_media: 'Digital Media' }[track] || track;
    const pageTitle = `Evaluation — ${clientName || 'Unknown'} (${trackLabel})`;

    const responseSections = Object.entries(responses).map(([q, a]) => [
      headingBlock(q, 3),
      paragraphBlock(String(a) || '—'),
    ]).flat();

    const children = [
      calloutBlock(`NPS: ${nps ?? '—'}/10 · Track: ${trackLabel} · Case Study: ${caseStudyPermission ? 'Yes' : 'No'}`, '📊'),
      dividerBlock(),
      ...(responseSections.length ? [headingBlock('Evaluation Responses'), ...responseSections, dividerBlock()] : []),
      headingBlock('Next Bottleneck Identified'),
      paragraphBlock(nextBottleneck || '—'),
      dividerBlock(),
      headingBlock('Evaluator'),
      paragraphBlock(evaluatorName || '—'),
    ];

    try {
      // The live column is "Case Study Permission" — writing "Case Study" made
      // Notion reject every evaluation (0 rows ever landed).
      const evalDate = new Date(deploymentDate || Date.now()).toISOString().slice(0, 10);
      const supabaseId = `eval:${clientId || clientName || 'unknown'}:${evalDate}`;
      const pageId = await this.upsertPage({
        databaseId: process.env.NOTION_EVALUATIONS_DB_ID,
        supabaseId,
        properties: {
          'Name':                  title(pageTitle),
          'Client':                richText(clientName || ''),
          'Track':                 select(trackLabel || 'Unknown'),
          'NPS':                   number(nps ?? null),
          'Case Study Permission': checkbox(caseStudyPermission || false),
          'Date':                  date(deploymentDate || new Date()),
          'Supabase ID':           richText(supabaseId),
        },
        createOnly: { 'Status': select('Pending') },  // Tosin owns the review status
        children,
      });
      console.log(`[Notion] Evaluation upserted: ${pageId} — ${pageTitle}`);
      return pageId;
    } catch (e) {
      console.error('[Notion] createEvaluation error:', e.message);
      return null;
    }
  },

  // ── AGENT TASK LOG ─────────────────────────────────────────────────────

  /**
   * Log a completed agent task to Notion (optional audit trail).
   */
  async logTask({ agentId, agentName, taskTitle, taskType, outcome, duration, notes } = {}) {
    if (!isConfigured() || !process.env.NOTION_TASKS_DB_ID) return null;

    try {
      const page = await notionFetch('/pages', 'POST', {
        parent: { database_id: process.env.NOTION_TASKS_DB_ID },
        properties: {
          'Name':     title(`[${agentName || agentId}] ${taskTitle || 'Task'}`),
          'Agent':    select(agentName || agentId || 'Unknown'),
          'Type':     select(taskType || 'general'),
          'Outcome':  select(outcome || 'completed'),
          'Date':     date(new Date()),
        },
        children: notes ? [paragraphBlock(notes)] : [],
      });
      return page.id;
    } catch (e) {
      console.warn('[Notion] logTask error (non-critical):', e.message);
      return null;
    }
  },

  /**
   * Log an Orion research deliverable — invoked via Nexus only (nexusNotionOps.js).
   * Creates a rich page in NOTION_TASKS_DB_ID with instruction, brief, and sources.
   */
  async logResearchDeliverable({
    taskId,
    instruction,
    brief,
    sources = [],
    gaps = [],
    qualityScore = null,
    depth = 'standard',
    forAgent = 'nexus',
  } = {}) {
    if (!isConfigured() || !process.env.NOTION_TASKS_DB_ID) return null;
    if (!brief || String(brief).trim().length < 20) return null;

    try {
      const children = [
        calloutBlock(`Orion research logged by Nexus. PathGuru task ${taskId || 'n/a'}. Depth: ${depth}. For: ${forAgent}.`, '🔬'),
        headingBlock('Instruction', 2),
        paragraphBlock(instruction || '—'),
        headingBlock('Brief', 2),
        ...chunkText(brief, 1900).slice(0, 8).map((c) => paragraphBlock(c)),
      ];

      if (sources?.length) {
        children.push(headingBlock('Sources', 2));
        for (const s of sources.slice(0, 12)) {
          children.push(bulletBlock(`${s.title || 'Source'}: ${s.url || '—'}`));
        }
      }

      if (gaps?.length) {
        children.push(headingBlock('Gaps', 2));
        for (const g of gaps.slice(0, 8)) {
          children.push(bulletBlock(g));
        }
      }

      const grade = qualityScore?.grade || 'completed';
      const page = await notionFetch('/pages', 'POST', {
        parent: { database_id: process.env.NOTION_TASKS_DB_ID },
        properties: {
          'Name':    title(`[Orion] ${String(instruction || 'Research').slice(0, 120)}`),
          'Agent':   select('Nexus (Digital CEO)'),
          'Type':    select('research_deliverable'),
          'Outcome': select(grade),
          'Date':    date(new Date()),
        },
        children: children.slice(0, 100),
      });
      return page.id;
    } catch (e) {
      console.warn('[Notion] logResearchDeliverable error:', e.message);
      return null;
    }
  },

  // ── CLIENTS ────────────────────────────────────────────────────────────

  /**
   * Create a client project record in Notion when intake is complete and
   * the lead has been passed to a specialist agent.
   */
  async createClientProject({
    clientName, company, track, intakePageId, leadId, assignedAgent,
    status, stage, notes, leadScore, email: clientEmail,
  } = {}) {
    if (!isConfigured() || !process.env.NOTION_CLIENTS_DB_ID) return null;

    const trackLabel = { bd: 'Business Development', automation: 'AI Automation & SaaS', digital_media: 'Digital Media' }[track] || track;
    const pageTitle = `${company || clientName || 'New Client'} — ${trackLabel || 'General'}`;
    // One row per client: the upsert key is the Supabase lead id when we have it.
    const supabaseId = leadId ? `lead:${leadId}` : null;
    const statusLabel = toClientStatus(status || stage || 'Discovery');

    const properties = {
      'Name':           title(pageTitle),
      'Company':        richText(company || clientName || ''),
      'Status':         select(statusLabel),
      'Date':           date(new Date()),
    };
    if (trackLabel) properties['Track'] = select(trackLabel);
    if (assignedAgent) properties['Assigned Agent'] = select(assignedAgent);
    if (typeof leadScore === 'number') properties['Lead Score'] = number(leadScore);
    if (notes) properties['Notes'] = richText(notes);
    if (clientEmail) properties['Email'] = { email: clientEmail };
    if (leadId) {
      properties['Lead ID'] = richText(String(leadId));
      properties['Supabase ID'] = richText(supabaseId);
    }

    try {
      const pageId = await this.upsertPage({
        databaseId: process.env.NOTION_CLIENTS_DB_ID,
        supabaseId,
        properties,
        children: intakePageId ? [calloutBlock(`Intake record: ${intakePageId}`, '📋')] : [],
        // On update keep the original start Date and agent if not supplied.
        updateOmit: ['Date'],
      });
      console.log(`[Notion] Client project upserted: ${pageId} — ${pageTitle} (${statusLabel})`);
      return pageId;
    } catch (e) {
      console.error('[Notion] createClientProject error:', e.message);
      return null;
    }
  },

  /** Move a client's single pipeline row to a new Status (creates it if missing). */
  async upsertClientByLead({ leadId, clientName, track, status, notes } = {}) {
    return this.createClientProject({ leadId, clientName, track, status, notes });
  },

  // ── UPSERT BY SUPABASE ID ──────────────────────────────────────────────

  /** Find the page in a database whose "Supabase ID" equals key. Throws on API error. */
  async findPageBySupabaseId(databaseId, key) {
    if (!isConfigured() || !databaseId || !key) return null;
    const result = await notionFetch(`/databases/${databaseId}/query`, 'POST', {
      page_size: 1,
      filter: { property: 'Supabase ID', rich_text: { equals: String(key) } },
    });
    return result.results?.[0]?.id || null;
  },

  /**
   * Create or update one row keyed by its "Supabase ID". With a known pageId
   * (from notion_sync_state) it PATCHes directly; otherwise it looks the key up
   * first so a record never gets two pages. Throws on API error.
   */
  async upsertPage({ databaseId, supabaseId = null, pageId = null, properties, children = [], updateOmit = [], createOnly = {} } = {}) {
    if (!isConfigured() || !databaseId) return null;
    let target = pageId;
    if (!target && supabaseId) target = await this.findPageBySupabaseId(databaseId, supabaseId);
    if (target) {
      const patch = { ...properties };
      for (const k of updateOmit) delete patch[k];
      try {
        await notionFetch(`/pages/${target}`, 'PATCH', { properties: patch });
        return target;
      } catch (e) {
        // The remembered page was deleted/archived in Notion: fall through and recreate.
        if (!(pageId && (e.status === 404 || /archived/i.test(e.message)))) throw e;
        const found = supabaseId ? await this.findPageBySupabaseId(databaseId, supabaseId) : null;
        if (found && found !== pageId) {
          await notionFetch(`/pages/${found}`, 'PATCH', { properties: patch });
          return found;
        }
      }
    }
    // createOnly holds human-owned fields (e.g. a review Status) that are only
    // seeded on create and never overwritten by later syncs.
    const page = await notionFetch('/pages', 'POST', {
      parent: { database_id: databaseId },
      properties: { ...createOnly, ...properties },
      children: (children || []).slice(0, 100),
    });
    return page.id;
  },

  /**
   * CEO briefing → one row in the CEO Briefings DB per (period, UTC day).
   * Falls back to the Task Log when NOTION_BRIEFINGS_DB_ID is not set.
   */
  async upsertBriefing({ period = 'manual', slotDate, text = '', metrics = {} } = {}) {
    if (!isConfigured()) return null;
    const dbId = process.env.NOTION_BRIEFINGS_DB_ID;
    const day = slotDate || new Date().toISOString().slice(0, 10);
    if (!dbId) {
      return this.logTask({
        agentId: 'nexus', agentName: 'Nexus (Digital CEO)',
        taskTitle: `CEO Dashboard — ${period} ${day}`, taskType: 'ceo_dashboard', outcome: 'synced',
        notes: String(text).slice(0, 1900),
      });
    }
    const supabaseId = period === 'manual' ? `manual:${new Date().toISOString().slice(0, 16)}` : `${period}:${day}`;
    const properties = {
      'Name':              title(`${period === 'evening' ? 'Evening' : period === 'morning' ? 'Morning' : 'Manual'} briefing — ${day}`),
      'Period':            select(period),
      'Slot Date':         date(day),
      'Supabase ID':       richText(supabaseId),
      'Synced At':         dateTime(new Date()),
    };
    if (typeof metrics.pendingApprovals === 'number') properties['Pending Approvals'] = number(metrics.pendingApprovals);
    if (typeof metrics.stuckTasks === 'number') properties['Stuck Tasks'] = number(metrics.stuckTasks);
    if (typeof metrics.daysSinceBlog === 'number') properties['Days Since Blog'] = number(Math.round(metrics.daysSinceBlog * 10) / 10);
    if (typeof metrics.contentQueued === 'number') properties['Content Queued'] = number(metrics.contentQueued);
    try {
      return await this.upsertPage({
        databaseId: dbId,
        supabaseId,
        properties,
        children: chunkText(text).map((c) => paragraphBlock(c)),
      });
    } catch (e) {
      console.error('[Notion] upsertBriefing error:', e.message);
      return null;
    }
  },

  // ── GENERIC QUERY ──────────────────────────────────────────────────────

  async queryDatabase(databaseId, filter = {}, sorts = []) {
    if (!isConfigured() || !databaseId) return [];
    try {
      const body = { page_size: 50 };
      if (Object.keys(filter).length) body.filter = filter;
      if (sorts.length) body.sorts = sorts;
      const result = await notionFetch(`/databases/${databaseId}/query`, 'POST', body);
      return result.results || [];
    } catch (e) {
      console.error('[Notion] queryDatabase error:', e.message);
      return [];
    }
  },

  /** Summarize a Notion DB page for ops dashboards */
  summarizePage (page) {
    const props = page?.properties || {};
    const read = (names) => {
      for (const n of names) {
        const p = props[n];
        if (!p) continue;
        if (p.type === 'title') return p.title?.[0]?.plain_text || '';
        if (p.type === 'rich_text') return p.rich_text?.[0]?.plain_text || '';
        if (p.type === 'select') return p.select?.name || '';
        if (p.type === 'email') return p.email || '';
        if (p.type === 'number') return p.number;
        if (p.type === 'date') return p.date?.start || '';
      }
      return '';
    };
    return {
      id:      page.id,
      url:     page.url,
      name:    read(['Name', 'Title']),
      company: read(['Company']),
      email:   read(['Email']),
      track:   read(['Track']),
      status:  read(['Status']),
      score:   read(['Score']),
      agent:   read(['Assigned Agent']),
      updated: page.last_edited_time,
    };
  },

  async listWorkspaceRecords () {
    if (!isConfigured()) {
      return { configured: false, leads: [], clients: [], reason: 'NOTION_API_KEY not set' };
    }
    const [leadPages, clientPages] = await Promise.all([
      this.queryDatabase(process.env.NOTION_LEADS_DB_ID, {}, [{ timestamp: 'last_edited_time', direction: 'descending' }]),
      this.queryDatabase(process.env.NOTION_CLIENTS_DB_ID, {}, [{ timestamp: 'last_edited_time', direction: 'descending' }]),
    ]);
    return {
      configured: true,
      leads:    leadPages.map(p => this.summarizePage(p)),
      clients:  clientPages.map(p => this.summarizePage(p)),
    };
  },

  async updatePage(pageId, properties = {}) {
    if (!isConfigured()) return null;
    try {
      return await notionFetch(`/pages/${pageId}`, 'PATCH', { properties });
    } catch (e) {
      console.error('[Notion] updatePage error:', e.message);
      return null;
    }
  },
};
