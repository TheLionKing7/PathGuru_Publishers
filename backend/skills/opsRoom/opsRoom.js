/**
 * Ops room — the firm's staff working a brief together in Slack
 * =============================================================
 *   intake        a brief arrives (/brief, "brief: …" in the ops room, an @mention
 *                 with "brief", a Marketer won client, or POST /api/ops/briefs).
 *                 Nexus, as chief of staff, classifies the track(s) and assembles
 *                 the agents, then opens a thread in the ops room.
 *   deliberation  bounded rounds (≤3). Each round every assembled agent speaks
 *                 once, in order, as a job on the job runner (agent_id = that
 *                 agent), seeing the conversation so far. "@Name" in an agent's
 *                 message routes one reply job to that agent (capped, depth 1:
 *                 replies never trigger further replies). Tosin can talk in the
 *                 thread at any time; his @mentions route too.
 *   blueprint     Synthesizer compiles a structured blueprint → Block Kit card
 *                 (Sign / Request changes / Reject) in the thread + Notion page.
 *   sign-off      only SLACK_OWNER_USER_ID. Changes → one more round + recompile.
 *                 Signed → one job per task for its owner on the job runner,
 *                 announced in the track channel; anything that leaves the firm
 *                 is raised through the existing approval gate, never done here.
 *   completion    when every task job is terminal: summary to Tosin in thread.
 *
 * Guardrails: OPS_ROOM_ENABLED=1 or nothing happens; caps on rounds, agents,
 * active briefs, mention replies, revisions, tasks and LLM calls per day; every
 * state change is a conditional UPDATE so retried/concurrent jobs can't double
 * advance; unique indexes make each turn post at most once; Pulse sweeps stuck
 * briefs (sweepOpsRoom).
 */

import { getSupabase } from '../../supabaseClient.js';
import {
  isOpsRoomEnabled, opsChannels, trackChannel, ownerUserId, opsLimits, ROSTER, TRACKS, TRACK_LABEL,
  assembleAgents, mentionedAgents,
} from './config.js';
import {
  normaliseBlueprint, normaliseTrack, blueprintBlocks, blueprintText, decidedBlocks,
  notionBlueprintProperties, notionBlueprintChildren,
} from './blueprint.js';

const ACTIVE = ['deliberating', 'compiling', 'blueprint_pending', 'changes_requested'];
const AGENT_FILES = { nexus: 'nexus', atlas: 'atlas', nova: 'nova', aether: 'aether', pulse: 'pulse', synthesizer: 'synthesizer', researcher: 'researcher', assistant: 'assistant' };

// ── Dependencies (all injectable for tests) ─────────────────────────────────

async function defaultLlm({ agentId, system, prompt, json = false }) {
  const { callAiProvider, resolveProvider } = await import('../../aiProviders.js');
  return callAiProvider(resolveProvider(), prompt, system, { json, fallback: true });
}

async function agentSystemPrompt(agentId) {
  const a = ROSTER[agentId];
  let base = '';
  if (AGENT_FILES[agentId]) {
    try {
      const mod = await import(`../../agents/${AGENT_FILES[agentId]}.js`);
      base = String(mod[agentId]?.systemPrompt || '');
    } catch { base = ''; }
  }
  // Long personas are trimmed: the ops room needs the voice and mandate, not the whole manual.
  return `${base.slice(0, 3500)}\n\nIn the DigitalFusion Labs ops room you are ${a.name}, ${a.role}. Your mandate here: ${a.mandate}`.trim();
}

function defaultDeps() {
  return {
    now: () => Date.now(),
    llm: defaultLlm,
    systemFor: agentSystemPrompt,
    post: async (a) => (await import('./slackIdentity.js')).postAsAgent(a),
    update: async (a) => (await import('./slackIdentity.js')).updateMessage(a),
    openModal: async (a) => (await import('../slackNotify.js')).slackOpenView(a),
    enqueue: async (a) => (await import('../jobRunner.js')).enqueueAgentJob(a),
    createApproval: async (a) => (await import('../approvalGate.js')).createApprovalRequest(a),
    notion: notionUpsert,
    alert: async (text) => {
      const { postSlackMessage, slackChannelFor } = await import('../slackNotify.js');
      const channel = slackChannelFor('ops');
      return channel ? postSlackMessage({ channel, text }) : { ok: false };
    },
  };
}
const withDeps = (deps) => ({ ...defaultDeps(), ...(deps || {}) });

const iso = (ms) => new Date(ms).toISOString();
const clip = (s, n) => { const t = String(s || '').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

export function parseJsonLoose(raw) {
  if (raw && typeof raw === 'object') return raw;
  const s = String(raw || '');
  try { return JSON.parse(s); } catch {}
  const m = s.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch {} }
  return null;
}

// ── Budget ──────────────────────────────────────────────────────────────────

export async function consumeLlmBudget(db, brief, d) {
  const day = iso(d.now()).slice(0, 10);
  const { data } = await db.from('ops_usage').select('llm_calls').eq('day', day).maybeSingle();
  const used = Number(data?.llm_calls) || 0;
  if (used >= opsLimits().dailyLlmCalls) return false;
  if (data) await db.from('ops_usage').update({ llm_calls: used + 1, updated_at: iso(d.now()) }).eq('day', day);
  else await db.from('ops_usage').insert({ day, llm_calls: 1 });
  if (brief?.id) await db.from('ops_brief').update({ llm_calls: (Number(brief.llm_calls) || 0) + 1 }).eq('id', brief.id);
  return true;
}

async function ask(db, brief, d, { agentId, prompt, json = false }) {
  if (!(await consumeLlmBudget(db, brief, d))) throw Object.assign(new Error('ops room daily LLM budget reached (OPS_DAILY_LLM_CALLS)'), { permanent: true });
  return d.llm({ agentId, system: await d.systemFor(agentId), prompt, json });
}

// ── Persistence helpers ─────────────────────────────────────────────────────

async function getBrief(db, id) {
  const { data } = await db.from('ops_brief').select('*').eq('id', id).maybeSingle();
  return data || null;
}

async function touch(db, id, patch, d) {
  await db.from('ops_brief').update({ ...patch, last_activity_at: iso(d.now()), updated_at: iso(d.now()) }).eq('id', id);
}

/** Conditional update: returns true only for the caller that won the transition. */
async function transition(db, id, where, patch, d) {
  // Any real transition is progress, so the stuck-sweep starts fresh.
  let q = db.from('ops_brief').update({ stuck_alerted_at: null, ...patch, last_activity_at: iso(d.now()), updated_at: iso(d.now()) }).eq('id', id);
  for (const [k, v] of Object.entries(where)) q = Array.isArray(v) ? q.in(k, v) : q.eq(k, v);
  const { data } = await q.select('id');
  return Boolean(data?.length);
}

async function saveMessage(db, row) {
  const { data, error } = await db.from('ops_message').insert(row).select('id').single();
  if (error) return { duplicate: /duplicate|unique|23505/i.test(`${error.code} ${error.message}`), error };
  return { id: data?.id };
}

async function transcript(db, briefId, limitChars = opsLimits().transcriptChars) {
  const { data } = await db.from('ops_message').select('agent_id, role, kind, text, round, created_at')
    .eq('brief_id', briefId).order('created_at', { ascending: true });
  const lines = (data || []).filter((m) => m.kind !== 'blueprint').map((m) => {
    const who = m.role === 'human' ? 'Tosin' : m.role === 'system' ? 'System' : (ROSTER[m.agent_id]?.name || m.agent_id);
    return `[${who}${m.round ? ` · r${m.round}` : ''}] ${m.text}`;
  });
  let out = lines.join('\n');
  if (out.length > limitChars) out = `…\n${out.slice(out.length - limitChars)}`;
  return out;
}

async function postInThread(brief, agentId, text, d, extra = {}) {
  return d.post({ agentId, channel: brief.channel, threadTs: brief.thread_ts, text, ...extra });
}

async function enqueueFor(db, brief, d, { agentId, action, title, input = {}, parentTaskId = null, priority = 2 }) {
  const id = await d.enqueue({
    agentId, createdBy: 'nexus', priority, type: 'ops_room', parentTaskId, db, maxAttempts: 3,
    title: `${title} — ${clip(brief.title || brief.brief_text, 60)}`,
    input: { action, briefId: brief.id, ...input },
  });
  if (id) await db.from('ops_brief').update({ last_job_id: id }).eq('id', brief.id);
  return id;
}

// ── 1. Intake ───────────────────────────────────────────────────────────────

const KEYWORDS = {
  technology: /\b(app|website|platform|automat|integrat|api|software|system|dashboard|ai|workflow|build|data|crm|erp|tech)/i,
  bizdev:     /\b(client|deal|sales|pitch|proposal|pricing|partner|prospect|revenue|tender|contract|bd|lead|market entry|business development)/i,
  media:      /\b(content|blog|social|campaign|brand|video|newsletter|post|media|seo|copy|launch|pr\b|press)/i,
};

export function heuristicTracks(text) {
  const t = TRACKS.filter((k) => KEYWORDS[k].test(String(text || '')));
  return t.length ? t : ['bizdev'];
}

export async function classifyBrief(db, d, text) {
  const prompt = `A brief has arrived for DigitalFusion Labs. Classify it.

Brief:
"""${clip(text, 3000)}"""

Tracks: technology (systems, automation, software), bizdev (business development: clients, deals, pricing, partnerships), media (content, campaigns, brand). A brief can need more than one.
Staff you may add beyond the track defaults: ${Object.values(ROSTER).filter((a) => !['nexus', 'synthesizer'].includes(a.id)).map((a) => `${a.id} (${a.name}: ${a.mandate})`).join('; ')}.

Return JSON only: {"title": "<= 8 words", "tracks": ["technology"|"bizdev"|"media", ...], "agents": ["<id>", ...], "framing": "<2 sentences: the problem and what a good outcome looks like>"}`;
  try {
    const raw = await ask(db, null, d, { agentId: 'nexus', prompt, json: true });
    const j = parseJsonLoose(raw) || {};
    const tracks = [...new Set((Array.isArray(j.tracks) ? j.tracks : []).map(normaliseTrack).filter(Boolean))];
    return {
      title: clip(j.title || text, 80),
      tracks: tracks.length ? tracks : heuristicTracks(text),
      extra: (Array.isArray(j.agents) ? j.agents : []).map((x) => String(x).toLowerCase()).filter((x) => ROSTER[x]),
      framing: clip(j.framing, 500),
    };
  } catch (e) {
    if (e.permanent) throw e;
    return { title: clip(text, 80), tracks: heuristicTracks(text), extra: [], framing: '' };
  }
}

/**
 * Open a brief. `channel/threadTs` = Tosin's own message (we reply in its
 * thread); otherwise Nexus opens a new thread in the ops room.
 */
export async function createBrief({ text, source = 'slack', sourceRef = null, requestedBy = null, channel = null, threadTs = null, db = getSupabase(), deps } = {}) {
  const d = withDeps(deps);
  if (!isOpsRoomEnabled()) return { ok: false, error: 'Ops room is off (OPS_ROOM_ENABLED is not 1)' };
  if (!db) return { ok: false, error: 'no_db' };
  const body = String(text || '').trim();
  if (body.length < 10) return { ok: false, error: 'Brief is too short — say what you want and for whom.' };

  const limits = opsLimits();
  const { data: active } = await db.from('ops_brief').select('id').in('status', ACTIVE);
  if ((active || []).length >= limits.maxActiveBriefs) {
    return { ok: false, error: `${(active || []).length} briefs are already in deliberation (limit ${limits.maxActiveBriefs}). Sign or reject one first.` };
  }
  if (sourceRef) {
    const { data: dup } = await db.from('ops_brief').select('id, status').eq('source', source).eq('source_ref', String(sourceRef)).maybeSingle();
    if (dup) return { ok: true, duplicate: true, briefId: dup.id };
  }

  let cls;
  try { cls = await classifyBrief(db, d, body); }
  catch (e) { return { ok: false, error: e.message }; }
  const agents = assembleAgents(cls.tracks, cls.extra);

  const { data: brief, error } = await db.from('ops_brief').insert({
    title: cls.title, brief_text: body, source, source_ref: sourceRef ? String(sourceRef) : null, requested_by: requestedBy,
    tracks: cls.tracks, agents, status: 'deliberating', round: 1, turn_index: 0, end_round: limits.maxRounds,
    channel: channel || opsChannels().ops, thread_ts: threadTs || null,
  }).select('*').single();
  if (error || !brief) return { ok: false, error: error?.message || 'insert failed' };

  const team = agents.map((id) => `${ROSTER[id].name} (${ROSTER[id].role})`).join(', ');
  const opening = threadTs
    ? `On it. *${cls.title}* — ${cls.tracks.map((t) => TRACK_LABEL[t]).join(' + ')}.\n${cls.framing ? `${cls.framing}\n` : ''}Team: ${team}. Up to ${limits.maxRounds} rounds, then a blueprint for your signature.`
    : `:clipboard: *New brief: ${cls.title}*${requestedBy ? ` from <@${requestedBy}>` : ` (via ${source})`}\n>${clip(body, 600).replace(/\n/g, '\n>')}\n*Tracks:* ${cls.tracks.map((t) => TRACK_LABEL[t]).join(' + ')} · *Team:* ${team}\n${cls.framing || ''}\nWe'll discuss in this thread and bring you a blueprint to sign.`;
  const posted = await d.post({ agentId: 'nexus', channel: brief.channel, threadTs: threadTs || undefined, text: opening });
  if (!threadTs && posted.ok && posted.ts) {
    brief.thread_ts = posted.ts;
    if (posted.channelId) brief.channel = posted.channelId;
    await db.from('ops_brief').update({ thread_ts: posted.ts, channel: brief.channel }).eq('id', brief.id);
  } else if (posted.channelId && threadTs) {
    brief.channel = posted.channelId;
    await db.from('ops_brief').update({ channel: brief.channel }).eq('id', brief.id);
  }
  await saveMessage(db, { brief_id: brief.id, round: 0, agent_id: 'nexus', role: 'agent', kind: 'open', text: clip(`${cls.framing || cls.title}. Team: ${team}.`, 800), slack_ts: posted.ts || null });
  await enqueueFor(db, brief, d, { agentId: agents[0], action: 'ops_room_turn', title: `Ops room r1 — ${ROSTER[agents[0]].name}`, input: { round: 1, turnIndex: 0 } });
  return { ok: true, briefId: brief.id, title: cls.title, tracks: cls.tracks, agents };
}

// ── 2. Deliberation ─────────────────────────────────────────────────────────

function roundGuidance(brief, round) {
  if (brief.revision > 0 && round > brief.end_round - 1) {
    const notes = (brief.change_notes || []).slice(-1)[0]?.text || '';
    return `Tosin asked for changes to blueprint v${brief.blueprint_version}: "${clip(notes, 500)}". Say exactly what you would change in your part of the plan.`;
  }
  if (round === 1) return 'Round 1: give your initial take from your mandate — what matters most, what you would do, what you need to know.';
  if (round < brief.end_round) return `Round ${round}: respond to your colleagues. Agree, challenge or refine specific points. Resolve open questions.`;
  return `Final round: converge. State your concrete recommendation for the blueprint: your deliverables, owner, timeline and the risk you'd watch.`;
}

/** What the firm already runs — so agents build on it instead of reinventing it. */
export const FIRM_STACK = [
  'Backend: PathGuru on Render (free) with Supabase as the source of truth; GuruCMS publishes to digitafusion.com.',
  "Inbound leads: Aria's intake API (POST /api/agents/assistant/intake) writes Supabase leads and scores them — a web form should post there; no Sheets/Make glue needed.",
  'Email: Zoho Mail (Make is retired). Approvals: Slack. Oversight: the Notion GuruCMS board mirrors Supabase.',
  "Prospecting: the Marketer's pipeline (marketer_prospect) already holds qualified Lagos businesses.",
].join('\n');

/** Live pipeline facts for briefs that touch prospects (bizdev / Marketer). Never throws. */
export async function firmContext(db, brief) {
  if (!db || !(brief.tracks || []).includes('bizdev')) return '';
  try {
    const { data } = await db.from('marketer_prospect').select('company_name, city, sector, fit_score, status')
      .order('fit_score', { ascending: false }).limit(200);
    const rows = data || [];
    if (!rows.length) return 'Marketer pipeline: empty.';
    const byStatus = {};
    for (const r of rows) byStatus[r.status || 'unknown'] = (byStatus[r.status || 'unknown'] || 0) + 1;
    const top = rows.filter((r) => !['lost', 'suppressed', 'won'].includes(r.status)).slice(0, 10)
      .map((r) => `${r.company_name || '?'} (${[r.sector, r.city].filter(Boolean).join(', ')}; fit ${r.fit_score ?? '?'}; ${r.status})`);
    return `Marketer pipeline: ${rows.length} prospects (${Object.entries(byStatus).map(([k, v]) => `${v} ${k}`).join(', ')}).`
      + (top.length ? ` Top open by fit: ${top.join('; ')}.` : '');
  } catch { return ''; }
}

export function turnPrompt(brief, agentId, round, convo, context = '') {
  const team = brief.agents.map((id) => `${ROSTER[id].name} — ${ROSTER[id].mandate}`).join('\n');
  return `Ops room brief: "${brief.title}"
${clip(brief.brief_text, 2000)}

Tracks: ${brief.tracks.map((t) => TRACK_LABEL[t]).join(', ')}
Team on this brief:
${team}

What the firm already has:
${FIRM_STACK}${context ? `\n${context}` : ''}

Conversation so far (oldest first):
${convo || '(you are first)'}

${roundGuidance(brief, round)}

Write ONE Slack message as ${ROSTER[agentId].name}, max 120 words, plain text with Slack *bold* if useful. Speak from your mandate only. If you need a specific colleague to answer something, address them as @Name (at most one). No greeting, no sign-off. Use free-tier tools only.
Add something NEW from your mandate: a decision, number, trade-off or objection nobody has made yet. Do not restate colleagues' points or earlier rounds; if you agree, say so in a few words and move on.
Do not mention approvals or "until Tosin clears it" — the system already routes every send, publish and spend to him.`;
}

/**
 * Models sometimes open with their own label ("*Nova* · Automation:" or
 * "Nova:"). Strip only the SPEAKER's own name used that way — never an
 * ordinary bold lead-in ("*Free-tier path*", "*Answer:*") or a colleague
 * being addressed ("Marketer — bring the list").
 */
export function stripSpeakerPrefix(raw, agentId) {
  const text = String(raw || '');
  const a = ROSTER[agentId];
  if (!a) return text;
  const names = [a.name, a.id].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const re = new RegExp(`^\\s*\\*{0,2}_?(?:${names})_?\\*{0,2}(?:\\s*[·(][^\\n:]{0,60}?\\)?)?\\s*[:·—–-]\\s*`, 'i');
  return text.replace(re, '');
}

async function runTurn(db, d, agentId, p) {
  const brief = await getBrief(db, p.briefId);
  if (!brief) return { skipped: 'brief gone' };
  if (!['deliberating', 'changes_requested'].includes(brief.status)) return { skipped: `brief is ${brief.status}` };
  if (brief.round !== p.round || brief.turn_index !== p.turnIndex) return { skipped: 'stale turn' };

  const { data: existing } = await db.from('ops_message').select('id, text').eq('brief_id', brief.id).eq('round', p.round).eq('agent_id', agentId).eq('kind', 'turn').maybeSingle();
  let text = existing?.text;
  if (!existing) {
    const raw = await ask(db, brief, d, { agentId, prompt: turnPrompt(brief, agentId, p.round, await transcript(db, brief.id), await firmContext(db, brief)) });
    text = clip(stripSpeakerPrefix(raw, agentId), opsLimits().turnChars) || '(no comment this round)';
    const saved = await saveMessage(db, { brief_id: brief.id, round: p.round, revision: brief.revision, agent_id: agentId, role: 'agent', kind: 'turn', text });
    if (!saved.duplicate) {
      const posted = await postInThread(brief, agentId, text, d);
      if (posted.ts && saved.id) await db.from('ops_message').update({ slack_ts: posted.ts }).eq('id', saved.id);
      await routeMentions(db, d, brief, { fromAgent: agentId, text, messageId: saved.id });
    }
  }
  return advance(db, d, brief, p);
}

async function advance(db, d, brief, p) {
  const next = p.turnIndex + 1;
  if (next < brief.agents.length) {
    if (await transition(db, brief.id, { round: p.round, turn_index: p.turnIndex }, { turn_index: next }, d)) {
      await enqueueFor(db, brief, d, { agentId: brief.agents[next], action: 'ops_room_turn', title: `Ops room r${p.round} — ${ROSTER[brief.agents[next]].name}`, input: { round: p.round, turnIndex: next } });
    }
    return { advanced: 'next speaker' };
  }
  if (p.round < brief.end_round) {
    if (await transition(db, brief.id, { round: p.round, turn_index: p.turnIndex }, { round: p.round + 1, turn_index: 0 }, d)) {
      await enqueueFor(db, brief, d, { agentId: brief.agents[0], action: 'ops_room_turn', title: `Ops room r${p.round + 1} — ${ROSTER[brief.agents[0]].name}`, input: { round: p.round + 1, turnIndex: 0 } });
    }
    return { advanced: 'next round' };
  }
  if (await transition(db, brief.id, { round: p.round, turn_index: p.turnIndex, status: ['deliberating', 'changes_requested'] }, { status: 'compiling' }, d)) {
    await enqueueFor(db, brief, d, { agentId: 'synthesizer', action: 'ops_room_compile', title: 'Ops room blueprint' });
  }
  return { advanced: 'compile' };
}

/** "@Name" → one reply job per mentioned agent. Agent-originated mentions are capped; replies never chain. */
async function routeMentions(db, d, brief, { fromAgent = null, fromHuman = false, text, messageId }) {
  if (!messageId) return 0;
  const targets = mentionedAgents(text, fromAgent).filter((id) => id !== 'synthesizer' || fromHuman);
  let routed = 0;
  let used = Number(brief.mention_replies) || 0;
  for (const id of targets.slice(0, fromHuman ? 3 : 1)) {
    if (!fromHuman && used >= opsLimits().maxMentionReplies) break;
    await enqueueFor(db, brief, d, { agentId: id, action: 'ops_room_reply', title: `Ops room reply — ${ROSTER[id].name}`, input: { replyTo: messageId, from: fromHuman ? 'Tosin' : ROSTER[fromAgent]?.name, question: clip(text, 800) } });
    if (!fromHuman) used++;
    routed++;
  }
  if (!fromHuman && routed) await db.from('ops_brief').update({ mention_replies: used }).eq('id', brief.id);
  return routed;
}

async function runReply(db, d, agentId, p) {
  const brief = await getBrief(db, p.briefId);
  if (!brief || ['rejected', 'cancelled', 'completed', 'failed'].includes(brief.status)) return { skipped: 'brief closed' };
  const { data: existing } = await db.from('ops_message').select('id').eq('brief_id', brief.id).eq('reply_to', p.replyTo).eq('agent_id', agentId).eq('kind', 'reply').maybeSingle();
  if (existing) return { skipped: 'already replied' };
  const prompt = `${p.from} addressed you in the ops room on the brief "${brief.title}":
"""${p.question}"""

Conversation so far:
${await transcript(db, brief.id)}

Answer ${p.from} directly as ${ROSTER[agentId].name}, max 90 words, from your mandate. Do not address anyone else with @. No greeting or sign-off.`;
  const text = clip(String(await ask(db, brief, d, { agentId, prompt })).replace(/@(\w+)/g, '$1'), opsLimits().turnChars);
  const saved = await saveMessage(db, { brief_id: brief.id, round: brief.round, revision: brief.revision, agent_id: agentId, role: 'agent', kind: 'reply', text, reply_to: p.replyTo });
  if (saved.duplicate) return { skipped: 'already replied' };
  const posted = await postInThread(brief, agentId, text, d);
  if (posted.ts && saved.id) await db.from('ops_message').update({ slack_ts: posted.ts }).eq('id', saved.id);
  await touch(db, brief.id, {}, d);
  return { replied: true };
}

// ── 3. Blueprint ────────────────────────────────────────────────────────────

export function compilePrompt(brief, convo) {
  const prev = brief.blueprint && brief.revision ? `\nPrevious blueprint (v${brief.blueprint_version}) Tosin asked to change:\n${blueprintText(brief.blueprint)}\nHis notes: ${(brief.change_notes || []).map((n) => n.text).join(' | ')}\n` : '';
  const owners = brief.agents.concat(['nova', 'atlas', 'aether']).filter((v, i, a) => a.indexOf(v) === i).map((id) => `${id} (${ROSTER[id].name})`).join(', ');
  return `Compile the implementation blueprint for Tosin's signature from the team's discussion.

Brief: "${brief.title}"
${clip(brief.brief_text, 2000)}
Tracks: ${brief.tracks.join(', ')}
${prev}
Discussion:
${convo}

Return JSON only:
{"title": "...", "objective": "...", "scope": {"in": ["..."], "out": ["..."]},
 "deliverables": ["..."],
 "tasks": [{"track": "technology|bizdev|media", "owner": "<one of: ${owners}>", "title": "...", "description": "what done looks like", "due": "e.g. week 1", "withTosin": true|false}],
 "timeline": [{"phase": "...", "duration": "...", "items": ["..."]}],
 "risks": [{"risk": "...", "mitigation": "..."}],
 "cost": "free-tier cost summary — name any paid item explicitly",
 "tosin_actions": ["what Tosin personally must do or decide"]}
At most ${opsLimits().maxTasks} tasks. Only tracks from the brief. Be specific and grounded in the discussion; no invented facts.`;
}

async function runCompile(db, d, p) {
  const brief = await getBrief(db, p.briefId);
  if (!brief || brief.status !== 'compiling') return { skipped: `brief is ${brief?.status || 'gone'}` };
  const raw = await ask(db, brief, d, { agentId: 'synthesizer', prompt: compilePrompt(brief, await transcript(db, brief.id, 9000)), json: true });
  const parsed = parseJsonLoose(raw);
  if (!parsed) throw new Error('Synthesizer returned no parseable blueprint JSON');
  const bp = normaliseBlueprint(parsed, brief);
  const version = (Number(brief.blueprint_version) || 0) + 1;

  if (!(await transition(db, brief.id, { status: 'compiling' }, { status: 'blueprint_pending', blueprint: bp, blueprint_version: version, decided_note: null }, d))) {
    return { skipped: 'compile lost the race' };
  }
  const updated = { ...brief, status: 'blueprint_pending', blueprint: bp, blueprint_version: version };
  const owner = ownerUserId();
  const posted = await postInThread(updated, 'synthesizer', `${owner ? `<@${owner}> ` : ''}Blueprint v${version} is ready for your signature: *${bp.title}*`, d, { blocks: blueprintBlocks(updated, bp, { version }) });
  if (posted.ts) await db.from('ops_brief').update({ blueprint_ts: posted.ts }).eq('id', brief.id);
  await saveMessage(db, { brief_id: brief.id, round: brief.round, revision: brief.revision, agent_id: 'synthesizer', role: 'agent', kind: 'blueprint', text: clip(blueprintText(bp), 4000), slack_ts: posted.ts || null });
  await syncNotion(db, d, updated);
  return { blueprint: version };
}

async function syncNotion(db, d, brief) {
  try {
    const r = await d.notion({ brief });
    if (r?.pageId && r.pageId !== brief.notion_page_id) await db.from('ops_brief').update({ notion_page_id: r.pageId }).eq('id', brief.id);
    return r;
  } catch (e) { console.warn('[OpsRoom] Notion sync failed:', e.message); return null; }
}

/** Blueprints DB in Notion (NOTION_BLUEPRINTS_DB_ID). No-op when unset. */
export async function notionUpsert({ brief, fetchImpl = fetch }) {
  const key = String(process.env.NOTION_API_KEY || '').trim();
  const dbId = String(process.env.NOTION_BLUEPRINTS_DB_ID || '').trim();
  if (!key || !dbId) return { skipped: 'NOTION_BLUEPRINTS_DB_ID or NOTION_API_KEY unset' };
  const headers = { Authorization: `Bearer ${key}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' };
  const properties = notionBlueprintProperties(brief, brief.blueprint);
  if (brief.notion_page_id) {
    const res = await fetchImpl(`https://api.notion.com/v1/pages/${brief.notion_page_id}`, { method: 'PATCH', headers, body: JSON.stringify({ properties }), signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`Notion update ${res.status}`);
    if (brief.blueprint && brief.status === 'blueprint_pending') {
      await fetchImpl(`https://api.notion.com/v1/blocks/${brief.notion_page_id}/children`, { method: 'PATCH', headers, body: JSON.stringify({ children: [{ object: 'block', type: 'divider', divider: {} }, ...notionBlueprintChildren(brief.blueprint).slice(0, 90)] }), signal: AbortSignal.timeout(15_000) }).catch(() => null);
    }
    return { pageId: brief.notion_page_id };
  }
  const res = await fetchImpl('https://api.notion.com/v1/pages', {
    method: 'POST', headers, signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({ parent: { database_id: dbId }, properties, ...(brief.blueprint ? { children: notionBlueprintChildren(brief.blueprint) } : {}) }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Notion create ${res.status}: ${data.code || ''}`);
  return { pageId: data.id || null };
}

// ── 4. Sign-off ─────────────────────────────────────────────────────────────

function parseValue(v) {
  const [briefId, version] = String(v || '').split(':');
  return { briefId, version: Number(version) || 0 };
}

export function isOwner(userId) {
  const owner = ownerUserId();
  return Boolean(owner) && userId === owner;
}

/** Slack block_actions for ops_sign / ops_changes / ops_reject. */
export async function handleOpsAction({ actionId, value, userId, triggerId, channel, ts, db = getSupabase(), deps } = {}) {
  const d = withDeps(deps);
  const { briefId, version } = parseValue(value);
  const brief = db ? await getBrief(db, briefId) : null;
  if (!brief) return { ok: false, error: 'brief not found' };
  if (!isOwner(userId)) {
    await postInThread(brief, 'nexus', `<@${userId}> only the owner can decide on a blueprint.`, d);
    return { ok: false, error: 'not owner' };
  }
  if (brief.status !== 'blueprint_pending' || brief.blueprint_version !== version) {
    await postInThread(brief, 'nexus', `That card is out of date (blueprint v${version}; current state: ${brief.status}, v${brief.blueprint_version}).`, d);
    return { ok: false, error: 'stale card' };
  }
  if (actionId === 'ops_sign') return signBlueprint({ brief, userId, db, d, channel, ts });
  const kind = actionId === 'ops_reject' ? 'reject' : 'changes';
  const view = {
    type: 'modal', callback_id: kind === 'reject' ? 'ops_reject' : 'ops_changes',
    private_metadata: JSON.stringify({ briefId, version, channel: channel || brief.channel, ts: ts || brief.blueprint_ts }),
    title: { type: 'plain_text', text: kind === 'reject' ? 'Reject blueprint' : 'Request changes' },
    submit: { type: 'plain_text', text: kind === 'reject' ? 'Reject' : 'Send to the team' },
    close: { type: 'plain_text', text: 'Cancel' },
    blocks: [{ type: 'input', block_id: 'note', label: { type: 'plain_text', text: kind === 'reject' ? 'Why? (optional)' : 'What should change?' }, optional: kind === 'reject',
      element: { type: 'plain_text_input', action_id: 'note', multiline: true, max_length: 1500 } }],
  };
  const opened = triggerId ? await d.openModal({ triggerId, view }) : { ok: false };
  if (!opened?.ok) {
    await postInThread(brief, 'nexus', `<@${userId}> reply in this thread with \`${kind === 'reject' ? 'reject:' : 'changes:'} <your note>\` and I'll take it from there.`, d);
  }
  return { ok: true, modal: Boolean(opened?.ok) };
}

/** Modal submissions: ops_changes / ops_reject. */
export async function handleOpsViewSubmission({ callbackId, privateMetadata, note, userId, db = getSupabase(), deps } = {}) {
  let meta = {};
  try { meta = JSON.parse(privateMetadata || '{}'); } catch {}
  const d = withDeps(deps);
  const brief = db ? await getBrief(db, meta.briefId) : null;
  if (!brief) return { ok: false, error: 'brief not found' };
  if (!isOwner(userId)) return { ok: false, error: 'not owner' };
  if (brief.status !== 'blueprint_pending' || brief.blueprint_version !== Number(meta.version)) return { ok: false, error: 'stale card' };
  if (callbackId === 'ops_reject') return rejectBlueprint({ brief, userId, note, db, d });
  return requestChanges({ brief, userId, note, db, d });
}

async function closeCard(brief, d, decision, userId, note) {
  if (!brief.blueprint_ts) return;
  await d.update({ channel: brief.channel, ts: brief.blueprint_ts, text: `Blueprint v${brief.blueprint_version}: ${decision}`,
    blocks: decidedBlocks(brief.blueprint, { version: brief.blueprint_version, decision, user: userId, note }) });
}

export async function requestChanges({ brief, userId, note, db, d }) {
  const text = String(note || '').trim();
  if (!text) return { ok: false, error: 'note required' };
  if ((Number(brief.revision) || 0) >= opsLimits().maxRevisions) {
    await postInThread(brief, 'nexus', `We've revised this ${brief.revision} times (limit ${opsLimits().maxRevisions}). Please sign or reject — or open a fresh brief.`, d);
    return { ok: false, error: 'revision limit' };
  }
  const nextRound = brief.round + 1;
  const notes = [...(brief.change_notes || []), { at: iso(d.now()), by: userId, text: clip(text, 1500) }];
  if (!(await transition(db, brief.id, { status: 'blueprint_pending', blueprint_version: brief.blueprint_version },
    { status: 'changes_requested', revision: (brief.revision || 0) + 1, round: nextRound, turn_index: 0, end_round: nextRound, change_notes: notes, decided_note: clip(text, 500) }, d))) {
    return { ok: false, error: 'already decided' };
  }
  await closeCard(brief, d, 'Changes requested', userId, text);
  await saveMessage(db, { brief_id: brief.id, round: nextRound, revision: (brief.revision || 0) + 1, agent_id: 'tosin', role: 'human', kind: 'decision', text: `Changes requested: ${clip(text, 1500)}` });
  await postInThread(brief, 'nexus', `Team — Tosin wants changes to v${brief.blueprint_version}: _${clip(text, 400)}_. One round, then a revised blueprint.`, d);
  const fresh = { ...brief, round: nextRound, turn_index: 0 };
  await enqueueFor(db, fresh, d, { agentId: brief.agents[0], action: 'ops_room_turn', title: `Ops room revision — ${ROSTER[brief.agents[0]].name}`, input: { round: nextRound, turnIndex: 0 } });
  return { ok: true, revision: (brief.revision || 0) + 1 };
}

export async function rejectBlueprint({ brief, userId, note, db, d }) {
  if (!(await transition(db, brief.id, { status: 'blueprint_pending', blueprint_version: brief.blueprint_version }, { status: 'rejected', decided_note: clip(note, 500), completed_at: iso(d.now()) }, d))) {
    return { ok: false, error: 'already decided' };
  }
  await closeCard(brief, d, 'Rejected', userId, note);
  await saveMessage(db, { brief_id: brief.id, round: brief.round, agent_id: 'tosin', role: 'human', kind: 'decision', text: `Rejected${note ? `: ${clip(note, 800)}` : ''}` });
  await postInThread(brief, 'nexus', 'Understood — brief closed. Nothing will be executed.', d);
  await syncNotion(db, d, { ...brief, status: 'rejected' });
  return { ok: true, rejected: true };
}

export async function signBlueprint({ brief, userId, db, d }) {
  const signedAt = iso(d.now());
  if (!(await transition(db, brief.id, { status: 'blueprint_pending', blueprint_version: brief.blueprint_version }, { status: 'signed', signed_by: userId, signed_at: signedAt }, d))) {
    return { ok: false, error: 'already decided' };
  }
  await closeCard(brief, d, 'Signed', userId);
  await saveMessage(db, { brief_id: brief.id, round: brief.round, agent_id: 'tosin', role: 'human', kind: 'decision', text: `Signed blueprint v${brief.blueprint_version}` });

  const bp = brief.blueprint;
  const { data: parent } = await db.from('tasks').insert({
    title: `[OPS] ${clip(bp.title, 200)}`, description: clip(bp.objective, 1000), agent_id: 'nexus', created_by: 'nexus',
    status: 'in_progress', priority: 2, type: 'ops_brief', runnable: false, input: { briefId: brief.id, version: brief.blueprint_version },
  }).select('id').single();
  const parentId = parent?.id || null;
  await db.from('ops_brief').update({ parent_task_id: parentId, status: 'in_progress' }).eq('id', brief.id);
  const live = { ...brief, status: 'in_progress', signed_at: signedAt, parent_task_id: parentId };

  const owner = ownerUserId();
  let queued = 0;
  for (const [i, t] of bp.tasks.entries()) {
    const id = await enqueueFor(db, live, d, { agentId: t.owner, action: 'ops_room_execute', title: `[${TRACK_LABEL[t.track]}] ${t.title}`, input: { taskIndex: i }, parentTaskId: parentId, priority: 2 });
    if (id) queued++;
  }
  for (const track of bp.tracks) {
    const mine = bp.tasks.filter((t) => t.track === track);
    if (!mine.length) continue;
    const lead = mine[0].owner;
    await d.post({ agentId: lead, channel: trackChannel(track), text:
      `:white_check_mark: *Signed: ${bp.title}* — ${TRACK_LABEL[track]} work starts now.\n${mine.map((t) => `• ${t.title} → ${ROSTER[t.owner]?.name || t.owner}${t.withTosin && owner ? ` + <@${owner}>` : ''}${t.due ? ` _(${t.due})_` : ''}`).join('\n')}\nUpdates land here and in the brief thread. Anything that leaves the firm comes to Tosin for approval first.` });
  }
  await postInThread(live, 'nexus', `Signed. ${queued} task(s) handed to ${[...new Set(bp.tasks.map((t) => ROSTER[t.owner]?.name || t.owner))].join(', ')}. I'll post progress here.`, d);
  await syncNotion(db, d, live);
  return { ok: true, signed: true, tasks: queued, parentTaskId: parentId };
}

// ── 5. Execution ────────────────────────────────────────────────────────────

export function executePrompt(brief, task) {
  return `You are executing a task from a blueprint Tosin has signed.

Blueprint: ${brief.blueprint.title}
Objective: ${brief.blueprint.objective}
Your task (${TRACK_LABEL[task.track]}): ${task.title}
Done looks like: ${task.description || '—'}
${task.withTosin ? 'This task is done together with Tosin — say exactly what you need from him.' : ''}

Produce the work itself where you can (plan, spec, copy, outline, analysis, checklist). Use free-tier tools only.
You cannot send emails, publish, post publicly or spend money. List any such step under external_actions; each becomes a separate approval request to Tosin.

Return JSON only:
{"summary": "<= 40 words: what you did", "deliverable": "the work, markdown, <= 600 words", "next_steps": ["..."], "needs_from_tosin": ["..."], "external_actions": [{"kind": "email|publish|spend|other", "description": "..."}]}`;
}

async function runExecute(db, d, agentId, p, job) {
  const brief = await getBrief(db, p.briefId);
  if (!brief || brief.status !== 'in_progress') return { skipped: `brief is ${brief?.status || 'gone'}` };
  const task = brief.blueprint?.tasks?.[p.taskIndex];
  if (!task) return { skipped: 'task not in blueprint' };
  const taskId = job?.id || null;
  if (taskId) {
    const { data: done } = await db.from('ops_message').select('id').eq('brief_id', brief.id).eq('task_id', taskId).eq('kind', 'work').maybeSingle();
    if (done) return { skipped: 'already executed' };
  }
  const out = parseJsonLoose(await ask(db, brief, d, { agentId, prompt: executePrompt(brief, task), json: true })) || {};
  const summary = clip(out.summary || 'Work done.', 300);
  const deliverable = clip(out.deliverable || '', 2800);
  const needs = (Array.isArray(out.needs_from_tosin) ? out.needs_from_tosin : []).map((x) => clip(x, 200)).slice(0, 5);
  const external = (Array.isArray(out.external_actions) ? out.external_actions : []).filter((x) => x?.description).slice(0, 3);

  const saved = await saveMessage(db, { brief_id: brief.id, round: brief.round, agent_id: agentId, role: 'agent', kind: 'work', task_id: taskId, text: clip(`${task.title}: ${summary}\n${deliverable}`, 6000) });
  if (saved.duplicate) return { skipped: 'already executed' };

  const owner = ownerUserId();
  const approvals = [];
  for (const x of external) {
    const r = await d.createApproval({
      approvalType: 'ops_external_action',
      subject: `${ROSTER[agentId]?.name || agentId}: ${clip(x.description, 70)}`,
      detail: `Brief: ${brief.blueprint.title}\nTask: ${task.title}\nAction (${x.kind || 'other'}): ${clip(x.description, 800)}\n\nApproving records your go-ahead; the owner then carries it out through the normal tools (outreach, publishing) which keep their own gates.`,
      payload: { briefId: brief.id, taskIndex: p.taskIndex, agentId, kind: x.kind || 'other', description: clip(x.description, 800) },
    }).catch(() => null);
    if (r?.approvalId) approvals.push(r.approvalId);
  }
  await d.post({ agentId, channel: trackChannel(task.track), text:
    `*${task.title}* — ${summary}${deliverable ? `\n\n${deliverable}` : ''}${needs.length ? `\n\n*Needed from ${owner ? `<@${owner}>` : 'Tosin'}:*\n${needs.map((n) => `• ${n}`).join('\n')}` : ''}${approvals.length ? `\n\n:lock: ${approvals.length} external step(s) sent to Tosin for approval.` : ''}` });
  await postInThread(brief, agentId, `:white_check_mark: ${task.title} — ${summary}${approvals.length ? ` (${approvals.length} step(s) awaiting your approval)` : ''}`, d);
  await touch(db, brief.id, {}, d);
  await maybeFinish(db, d, brief, { selfTaskId: taskId });
  return { summary, deliverable, needs, approvals };
}

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'dead_letter']);

/** When every task job is terminal (the running one counts as done), close the brief. */
export async function maybeFinish(db, d, brief, { selfTaskId = null } = {}) {
  if (!brief.parent_task_id) return false;
  const { data: kids } = await db.from('tasks').select('id, status, title').eq('parent_task_id', brief.parent_task_id);
  if (!kids?.length) return false;
  const pending = kids.filter((k) => k.id !== selfTaskId && !TERMINAL.has(k.status));
  if (pending.length) return false;
  if (!(await transition(db, brief.id, { status: 'in_progress' }, { status: 'completed', completed_at: iso(d.now()) }, d))) return false;
  const failed = kids.filter((k) => k.id !== selfTaskId && ['failed', 'dead_letter', 'cancelled'].includes(k.status));
  const { data: work } = await db.from('ops_message').select('agent_id, text').eq('brief_id', brief.id).eq('kind', 'work');
  const owner = ownerUserId();
  const lines = (work || []).map((w) => `• ${ROSTER[w.agent_id]?.name || w.agent_id}: ${clip(String(w.text).split('\n')[0], 200)}`);
  await postInThread(brief, 'nexus', `${owner ? `<@${owner}> ` : ''}:checkered_flag: *${brief.blueprint?.title || brief.title} — complete.*\n${lines.join('\n') || '—'}${failed.length ? `\n:warning: ${failed.length} task(s) did not finish: ${failed.map((f) => f.title).join('; ')}` : ''}\nFull outputs are in the track channels and on the Notion blueprint.`, d);
  await saveMessage(db, { brief_id: brief.id, round: brief.round, agent_id: 'nexus', role: 'agent', kind: 'summary', text: clip(lines.join('\n'), 4000) });
  await syncNotion(db, d, { ...brief, status: 'completed' });
  return true;
}

// ── Job-runner entry (jobRunner routes input.action "ops_room_*" here) ─────

export async function executeOpsJob({ agentId, payload, db = getSupabase(), deps } = {}) {
  const d = withDeps(deps);
  if (!db) throw new Error('no_db');
  if (!isOpsRoomEnabled()) return { skipped: 'Ops room is off' };
  switch (payload.action) {
    case 'ops_room_turn':    return runTurn(db, d, agentId, payload);
    case 'ops_room_reply':   return runReply(db, d, agentId, payload);
    case 'ops_room_compile': return runCompile(db, d, payload);
    case 'ops_room_execute': return runExecute(db, d, agentId, payload, payload);
    default: return { type: 'unknown_action', action: payload.action, error: `ops room has no action "${payload.action}"` };
  }
}

// ── Slack message entry points ──────────────────────────────────────────────

const BRIEF_RE = /^\s*(?:<@[A-Z0-9]+>\s*)?brief\s*[:\-–]\s*([\s\S]+)$/i;

/** "brief: …" text (optionally after a bot mention) → the brief body, else null. */
export function briefFromText(text) {
  const m = String(text || '').match(BRIEF_RE);
  return m ? m[1].trim() : null;
}

/**
 * Slack message/app_mention in Slack. Returns true when the ops room took it:
 *   - a reply in a brief thread (recorded; @mentions routed; owner text
 *     commands "changes: …" / "reject: …" / "sign" act on a pending blueprint)
 *   - a top-level "brief: …" from the owner → new brief in that thread
 */
export async function handleOpsMessage(event, { db = getSupabase(), deps } = {}) {
  if (!isOpsRoomEnabled() || !db || !event?.channel) return false;
  const d = withDeps(deps);
  const text = String(event.text || '').trim();

  if (event.thread_ts && event.thread_ts !== event.ts) {
    const { data: brief } = await db.from('ops_brief').select('*').eq('channel', event.channel).eq('thread_ts', event.thread_ts).maybeSingle();
    if (!brief) return false;
    const clean = text.replace(/<@[A-Z0-9]+>/g, '').trim();
    const owner = isOwner(event.user);
    if (owner && brief.status === 'blueprint_pending') {
      const m = clean.match(/^(changes|reject)\s*[:\-–]\s*([\s\S]*)$/i);
      if (m) {
        if (m[1].toLowerCase() === 'reject') await rejectBlueprint({ brief, userId: event.user, note: m[2], db, d });
        else await requestChanges({ brief, userId: event.user, note: m[2], db, d });
        return true;
      }
      if (/^sign(ed)?\.?$/i.test(clean)) { await signBlueprint({ brief, userId: event.user, db, d }); return true; }
    }
    const saved = await saveMessage(db, { brief_id: brief.id, round: brief.round, revision: brief.revision, agent_id: owner ? 'tosin' : `user:${event.user}`, role: 'human', kind: 'human', text: clip(clean, 2000), slack_ts: event.ts });
    if (owner) await routeMentions(db, d, brief, { fromHuman: true, text: clean, messageId: saved.id });
    await touch(db, brief.id, {}, d);
    return true;
  }

  const body = briefFromText(text);
  if (body && isOwner(event.user)) {
    const r = await createBrief({ text: body, source: 'slack', sourceRef: `${event.channel}:${event.ts}`, requestedBy: event.user, channel: event.channel, threadTs: event.ts, db, deps });
    if (!r.ok && !r.duplicate) await d.post({ agentId: 'nexus', channel: event.channel, threadTs: event.ts, text: `I couldn't open that brief: ${r.error}` });
    return true;
  }
  return false;
}

/**
 * /brief <text> — owner only. The Worker has already acked Slack, so the answer
 * also goes to the command's response_url (Slack-signed payload; only
 * hooks.slack.com is ever called) as an ephemeral message.
 */
export async function handleBriefSlashCommand(form, { db = getSupabase(), deps, fetchImpl = fetch } = {}) {
  const reply = async (text) => {
    const url = String(form.response_url || '');
    if (/^https:\/\/hooks\.slack\.com\//.test(url)) {
      await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ response_type: 'ephemeral', text }), signal: AbortSignal.timeout(10_000) }).catch(() => null);
    }
    return { text };
  };
  if (!isOpsRoomEnabled()) return reply('The ops room is switched off (OPS_ROOM_ENABLED).');
  if (!isOwner(String(form.user_id || ''))) return reply('Only the owner can open a brief.');
  const text = String(form.text || '').trim();
  if (!text) return reply('Usage: `/brief <what you want, for whom, by when>`');
  const r = await createBrief({ text, source: 'slash', sourceRef: form.trigger_id || null, requestedBy: form.user_id, db, deps });
  return reply(r.ok ? `:clipboard: Brief opened in the ops room: *${r.title}* (${r.tracks.map((t) => TRACK_LABEL[t]).join(' + ')}).` : `Couldn't open the brief: ${r.error}`);
}

// ── Pulse: stuck briefs, finished work, reminders ───────────────────────────

export async function sweepOpsRoom({ db = getSupabase(), deps } = {}) {
  const d = withDeps(deps);
  const out = { resumed: 0, alerted: 0, finished: 0, reminded: 0 };
  if (!isOpsRoomEnabled() || !db) return { ...out, skipped: true };
  const now = d.now();
  const stuckBefore = iso(now - opsLimits().stuckMinutes * 60000);
  const { data: briefs } = await db.from('ops_brief').select('*').in('status', ['deliberating', 'compiling', 'changes_requested', 'in_progress', 'blueprint_pending']);
  for (const b of briefs || []) {
    if (b.status === 'in_progress') { if (await maybeFinish(db, d, b)) out.finished++; continue; }
    if (b.status === 'blueprint_pending') {
      if (!b.reminded_at && b.last_activity_at < iso(now - 24 * 3600e3)) {
        const owner = ownerUserId();
        await postInThread(b, 'nexus', `${owner ? `<@${owner}> ` : ''}Reminder: blueprint v${b.blueprint_version} for *${b.blueprint?.title || b.title}* is waiting for your decision.`, d);
        await db.from('ops_brief').update({ reminded_at: iso(now) }).eq('id', b.id);
        out.reminded++;
      }
      continue;
    }
    if (b.last_activity_at >= stuckBefore) continue;
    let jobStatus = null;
    if (b.last_job_id) {
      const { data: job } = await db.from('tasks').select('status').eq('id', b.last_job_id).maybeSingle();
      jobStatus = job?.status || null;
    }
    if (jobStatus === 'pending' || jobStatus === 'in_progress') continue; // still queued (e.g. paused or rate-limited)
    if (!b.stuck_alerted_at) {
      // One automatic resume, then a human alert if it stalls again.
      if (b.status === 'compiling') await enqueueFor(db, b, d, { agentId: 'synthesizer', action: 'ops_room_compile', title: 'Ops room blueprint (resume)' });
      else await enqueueFor(db, b, d, { agentId: b.agents[b.turn_index] || b.agents[0], action: 'ops_room_turn', title: 'Ops room turn (resume)', input: { round: b.round, turnIndex: b.turn_index } });
      await touch(db, b.id, { stuck_alerted_at: iso(now) }, d);
      out.resumed++;
    } else {
      await transition(db, b.id, { status: b.status }, { status: 'failed' }, d);
      await d.alert(`:warning: *Ops room brief stalled* — "${b.title}" (${b.status}, round ${b.round}) made no progress after a resume. Marked failed; last job ${b.last_job_id || '—'} ${jobStatus || ''}.`);
      out.alerted++;
    }
  }
  return out;
}

// ── Status (briefings, console) ─────────────────────────────────────────────

export async function getOpsRoomStatus({ db = getSupabase(), now = Date.now() } = {}) {
  if (!db) return null;
  const { data } = await db.from('ops_brief').select('status, completed_at, title').gte('created_at', iso(now - 30 * 86400e3));
  const rows = data || [];
  const count = (s) => rows.filter((r) => (Array.isArray(s) ? s.includes(r.status) : r.status === s)).length;
  const weekAgo = iso(now - 7 * 86400e3);
  return {
    enabled: isOpsRoomEnabled(),
    deliberating: count(['deliberating', 'compiling', 'changes_requested']),
    awaitingSignature: count('blueprint_pending'),
    inProgress: count(['signed', 'in_progress']),
    completedWeek: rows.filter((r) => r.status === 'completed' && r.completed_at >= weekAgo).length,
    awaitingTitles: rows.filter((r) => r.status === 'blueprint_pending').map((r) => r.title).slice(0, 3),
  };
}

export function formatOpsRoomLine(s) {
  if (!s || !s.enabled) return null;
  return `Ops room: ${s.deliberating} in discussion, ${s.awaitingSignature} awaiting your signature${s.awaitingTitles.length ? ` (${s.awaitingTitles.join('; ')})` : ''}, ${s.inProgress} in delivery, ${s.completedWeek} completed this week.`;
}

/** Console list/detail helpers. */
export async function listBriefs({ db = getSupabase(), status = null, limit = 50 } = {}) {
  if (!db) return [];
  let q = db.from('ops_brief').select('id, title, status, tracks, agents, round, revision, blueprint_version, source, created_at, signed_at, completed_at').order('created_at', { ascending: false }).limit(Math.min(200, Number(limit) || 50));
  if (status) q = q.eq('status', status);
  const { data } = await q;
  return data || [];
}

export async function getBriefDetail(id, { db = getSupabase() } = {}) {
  if (!db) return null;
  const brief = await getBrief(db, id);
  if (!brief) return null;
  const { data: messages } = await db.from('ops_message').select('agent_id, role, kind, text, round, created_at').eq('brief_id', id).order('created_at', { ascending: true });
  return { brief, messages: messages || [] };
}

export async function cancelBrief(id, { db = getSupabase(), deps } = {}) {
  const d = withDeps(deps);
  const brief = db ? await getBrief(db, id) : null;
  if (!brief) return { ok: false, error: 'not found' };
  const ok = await transition(db, id, { status: [...ACTIVE, 'signed', 'in_progress'] }, { status: 'cancelled', completed_at: iso(d.now()) }, d);
  if (ok) await postInThread(brief, 'nexus', 'Brief cancelled from the console. Pending work stops at the next step.', d);
  return ok ? { ok: true } : { ok: false, error: `brief is ${brief.status}` };
}

/** Approval-gate decision on an agent's external step: record it in the brief thread. */
export async function onExternalActionDecision(approval, { db = getSupabase(), deps } = {}) {
  const d = withDeps(deps);
  const p = approval?.payload || {};
  const brief = db && p.briefId ? await getBrief(db, p.briefId) : null;
  const ok = approval.decision === 'approved';
  const who = ROSTER[p.agentId]?.name || p.agentId || 'The owner';
  if (brief) {
    await saveMessage(db, { brief_id: brief.id, round: brief.round, agent_id: 'tosin', role: 'human', kind: 'decision', text: `${ok ? 'Approved' : 'Declined'} external step: ${clip(p.description, 400)}` });
    await postInThread(brief, 'nexus', `${ok ? ':white_check_mark: Approved' : ':no_entry: Declined'} — ${who}'s step: _${clip(p.description, 300)}_.${ok ? ' Carry it out through the normal tool (it keeps its own checks).' : ''}`, d);
  }
  return ok ? `✅ Approved. ${who} can go ahead: ${clip(p.description, 200)}` : `❌ Declined. ${who} won't do: ${clip(p.description, 200)}`;
}
