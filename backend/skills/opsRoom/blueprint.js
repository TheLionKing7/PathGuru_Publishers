/**
 * Ops room — blueprint shape, Slack card, Notion page
 * ===================================================
 * The blueprint is the contract Tosin signs. normaliseBlueprint() turns whatever
 * the model returned into a fixed shape (never trusting it blindly): owners must
 * be real agents, tracks must be real tracks, lists are capped, every task leaves
 * external actions (email, publishing, spend) to the approval gate.
 */

import { ROSTER, TRACKS, TRACK_LABEL, TRACK_OWNER, opsLimits } from './config.js';

const str = (v, n = 400) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const list = (v, n = 8, len = 300) => (Array.isArray(v) ? v : v ? [v] : []).map((x) => (typeof x === 'string' ? str(x, len) : x)).filter(Boolean).slice(0, n);

export function normaliseTrack(t) {
  const k = String(t || '').toLowerCase();
  if (/tech|automation|engineering|software|systems?/.test(k)) return 'technology';
  if (/biz|business|sales|bd|commercial|deal/.test(k)) return 'bizdev';
  if (/media|content|marketing|brand|social/.test(k)) return 'media';
  return TRACKS.includes(k) ? k : null;
}

/**
 * Map the model's owner string to a roster id. It may write "researcher",
 * "Orion", "researcher (Orion)" or "Orion + Tosin"; the first staff id or name
 * that appears wins. Unknown → null (caller falls back to the track owner).
 */
export function resolveOwner(value) {
  const s = String(value || '').toLowerCase();
  if (!s) return null;
  if (ROSTER[s.trim()]) return s.trim();
  let best = null;
  for (const a of Object.values(ROSTER)) {
    for (const token of [a.id, a.name.toLowerCase()]) {
      const m = new RegExp(`(^|[^a-z])${token}([^a-z]|$)`).exec(s);
      if (m && (best === null || m.index < best.at)) best = { id: a.id, at: m.index };
    }
  }
  return best?.id || null;
}

/** Clip on a word boundary with an ellipsis, so "trigger, and c" never happens. */
function clipWords(v, max) {
  const t = String(v ?? '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), max * 0.6)).replace(/[\s,;:–—-]+$/, '')}…`;
}

function timelineLine(p) {
  if (typeof p === 'string') return clipWords(p, 400);
  const phase = clipWords(p?.phase, 60);
  const dur = clipWords(p?.duration, 30);
  const showDur = dur && !phase.toLowerCase().includes(dur.toLowerCase());
  const items = Array.isArray(p?.items) ? p.items.slice(0, 6).map((i) => clipWords(i, 160)).filter(Boolean) : [];
  return `${phase}${showDur ? ` (${dur})` : ''}${items.length ? `: ${items.join('; ')}` : ''}`;
}

export function normaliseBlueprint(raw, brief) {
  const b = raw && typeof raw === 'object' ? raw : {};
  const tracks = [...new Set((brief.tracks || []).map(normaliseTrack).filter(Boolean))];
  const limits = opsLimits();

  let tasks = list(b.tasks, limits.maxTasks).filter((t) => t && typeof t === 'object').map((t) => {
    const track = normaliseTrack(t.track) || tracks[0] || 'technology';
    const owner = resolveOwner(t.owner) || TRACK_OWNER[track];
    return {
      track, owner: owner === 'nexus' || owner === 'synthesizer' ? TRACK_OWNER[track] : owner,
      title: str(t.title, 140) || 'Untitled task',
      description: str(t.description, 600),
      due: str(t.due, 40),
      withTosin: Boolean(t.withTosin || t.with_tosin),
    };
  });
  if (!tasks.length) {
    tasks = tracks.map((t) => ({ track: t, owner: TRACK_OWNER[t], title: `${TRACK_LABEL[t]} delivery`, description: str(b.objective, 400), due: '', withTosin: false }));
  }

  const owners = {};
  for (const t of tracks) owners[t] = [...new Set(tasks.filter((x) => x.track === t).map((x) => x.owner))];

  return {
    title:       str(b.title, 120) || str(brief.title, 120) || 'Blueprint',
    objective:   str(b.objective, 600),
    scope:       { in: list(b.scope?.in ?? b.in_scope, 8), out: list(b.scope?.out ?? b.out_of_scope, 6) },
    deliverables: list(b.deliverables, 10).map((d) => (typeof d === 'string' ? d : str(d?.name || d?.title, 200))).filter(Boolean),
    timeline:    list(b.timeline, 8, 400).map(timelineLine).filter(Boolean),
    risks:       list(b.risks, 6).map((r) => (typeof r === 'string' ? r : `${str(r?.risk, 160)}${r?.mitigation ? ` → ${str(r.mitigation, 160)}` : ''}`)).filter(Boolean),
    cost:        str(typeof b.cost === 'string' ? b.cost : b.cost?.summary, 400) || 'Free tiers only (Render free, Supabase free, existing Slack/Notion/Zoho).',
    tosinActions: list(b.tosin_actions ?? b.tosinActions, 8),
    tracks, owners, tasks,
  };
}

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const bullets = (arr, empty = '—') => (arr.length ? arr.map((x) => `• ${esc(x)}`).join('\n') : empty);
const clip = (s) => (s.length > 2900 ? `${s.slice(0, 2900)}…` : s);

export function blueprintText(bp) {
  return [
    `*${bp.title}*`, '', `*Objective:* ${bp.objective || '—'}`,
    `*Tracks:* ${bp.tracks.map((t) => TRACK_LABEL[t]).join(', ')}`,
    `*In scope:*\n${bullets(bp.scope.in)}`, `*Out of scope:*\n${bullets(bp.scope.out)}`,
    `*Deliverables:*\n${bullets(bp.deliverables)}`,
    `*Owners & tasks:*\n${bp.tasks.map((t) => `• [${TRACK_LABEL[t.track]}] ${esc(t.title)} — ${ROSTER[t.owner]?.name || t.owner}${t.withTosin ? ' + Tosin' : ''}${t.due ? ` (${esc(t.due)})` : ''}`).join('\n')}`,
    `*Timeline:*\n${bullets(bp.timeline)}`, `*Risks:*\n${bullets(bp.risks)}`,
    `*Cost:* ${esc(bp.cost)}`, `*What Tosin must do:*\n${bullets(bp.tosinActions, '• Nothing beyond signing')}`,
  ].join('\n');
}

/** Block Kit card with Sign / Request changes / Reject. value = "<briefId>:<version>". */
export function blueprintBlocks(brief, bp, { version = 1 } = {}) {
  const v = `${brief.id}:${version}`;
  const sec = (text) => ({ type: 'section', text: { type: 'mrkdwn', text: clip(text) } });
  return [
    { type: 'header', text: { type: 'plain_text', text: `Blueprint v${version}: ${bp.title}`.slice(0, 150) } },
    sec(`*Objective*\n${esc(bp.objective || '—')}\n\n*Tracks:* ${bp.tracks.map((t) => TRACK_LABEL[t]).join(' · ')}`),
    sec(`*In scope*\n${bullets(bp.scope.in)}\n\n*Out of scope*\n${bullets(bp.scope.out)}`),
    sec(`*Deliverables*\n${bullets(bp.deliverables)}`),
    sec(`*Owners & tasks*\n${bp.tasks.map((t) => `• *${TRACK_LABEL[t.track]}* — ${esc(t.title)} → ${ROSTER[t.owner]?.name || t.owner}${t.withTosin ? ' + you' : ''}${t.due ? ` _(${esc(t.due)})_` : ''}`).join('\n')}`),
    sec(`*Timeline*\n${bullets(bp.timeline)}\n\n*Risks*\n${bullets(bp.risks)}`),
    sec(`*Cost (free tier)*\n${esc(bp.cost)}\n\n*What you need to do*\n${bullets(bp.tosinActions, '• Nothing beyond signing')}`),
    { type: 'context', elements: [{ type: 'mrkdwn', text: 'Only the owner can sign. Anything that leaves the firm (emails, publishing, spend) still comes to you as a separate approval.' }] },
    { type: 'actions', block_id: 'ops_blueprint', elements: [
      { type: 'button', style: 'primary', text: { type: 'plain_text', text: 'Sign' }, action_id: 'ops_sign', value: v,
        confirm: { title: { type: 'plain_text', text: 'Sign this blueprint?' }, text: { type: 'mrkdwn', text: 'The team starts work on the tasks above.' }, confirm: { type: 'plain_text', text: 'Sign' }, deny: { type: 'plain_text', text: 'Cancel' } } },
      { type: 'button', text: { type: 'plain_text', text: 'Request changes' }, action_id: 'ops_changes', value: v },
      { type: 'button', style: 'danger', text: { type: 'plain_text', text: 'Reject' }, action_id: 'ops_reject', value: v },
    ] },
  ];
}

export function decidedBlocks(bp, { version, decision, user, note }) {
  return [
    { type: 'header', text: { type: 'plain_text', text: `Blueprint v${version}: ${bp.title}`.slice(0, 150) } },
    { type: 'section', text: { type: 'mrkdwn', text: clip(blueprintText(bp)) } },
    { type: 'context', elements: [{ type: 'mrkdwn', text: `*${decision}* by <@${user}>${note ? ` — ${esc(note).slice(0, 300)}` : ''}` }] },
  ];
}

// ── Notion (Blueprints DB) ──────────────────────────────────────────────────

const NOTION_STATUS = {
  deliberating: 'Deliberating', compiling: 'Deliberating', blueprint_pending: 'Awaiting signature',
  changes_requested: 'Changes requested', signed: 'Signed', in_progress: 'In progress',
  completed: 'Completed', rejected: 'Rejected', failed: 'Stalled', cancelled: 'Rejected',
};

const rt = (s) => ({ rich_text: [{ text: { content: String(s || '').slice(0, 1990) } }] });

export function notionBlueprintProperties(brief, bp) {
  return {
    Name:            { title: [{ text: { content: (bp?.title || brief.title || 'Brief').slice(0, 200) } }] },
    Status:          { select: { name: NOTION_STATUS[brief.status] || 'Deliberating' } },
    Tracks:          { multi_select: (brief.tracks || []).map((t) => ({ name: TRACK_LABEL[t] || t })) },
    Source:          { select: { name: String(brief.source || 'slack').slice(0, 50) } },
    Objective:       rt(bp?.objective || brief.brief_text),
    Owners:          rt(bp ? Object.entries(bp.owners).map(([t, o]) => `${TRACK_LABEL[t]}: ${o.map((id) => ROSTER[id]?.name || id).join(', ')}`).join(' | ') : ''),
    'Tosin Actions': rt(bp ? bp.tosinActions.join('; ') : ''),
    Cost:            rt(bp?.cost || ''),
    Version:         { number: brief.blueprint_version || 0 },
    'Signed At':     { date: brief.signed_at ? { start: brief.signed_at } : null },
    'Supabase ID':   rt(brief.id),
  };
}

export function notionBlueprintChildren(bp) {
  const para = (s) => ({ object: 'block', type: 'paragraph', paragraph: rt(s) });
  const h = (s) => ({ object: 'block', type: 'heading_3', heading_3: rt(s) });
  const bl = (s) => ({ object: 'block', type: 'bulleted_list_item', bulleted_list_item: rt(s) });
  const sect = (title, arr) => [h(title), ...(arr.length ? arr.map(bl) : [para('—')])];
  return [
    h('Objective'), para(bp.objective || '—'),
    ...sect('In scope', bp.scope.in), ...sect('Out of scope', bp.scope.out),
    ...sect('Deliverables', bp.deliverables),
    ...sect('Tasks', bp.tasks.map((t) => `[${TRACK_LABEL[t.track]}] ${t.title} — ${ROSTER[t.owner]?.name || t.owner}${t.withTosin ? ' + Tosin' : ''}${t.due ? ` (${t.due})` : ''}: ${t.description}`)),
    ...sect('Timeline', bp.timeline), ...sect('Risks', bp.risks),
    h('Cost'), para(bp.cost), ...sect('What Tosin must do', bp.tosinActions),
  ].slice(0, 95);
}
