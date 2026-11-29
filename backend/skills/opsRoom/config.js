/**
 * Ops room — configuration, roster, guardrails
 * ============================================
 * Everything here is read from env at call time (no restart needed) and every
 * knob has a safe default. The whole feature is OFF unless OPS_ROOM_ENABLED=1.
 */

function env(k) { return String(process.env[k] || '').trim(); }
function int(k, d, min, max) {
  const n = parseInt(env(k), 10);
  return Math.min(max, Math.max(min, Number.isFinite(n) ? n : d));
}

export function isOpsRoomEnabled() { return env('OPS_ROOM_ENABLED') === '1'; }

export const TRACKS = Object.freeze(['technology', 'bizdev', 'media']);
export const TRACK_LABEL = Object.freeze({ technology: 'Technology', bizdev: 'Business Development', media: 'Media' });

/** Channel ids/names. Track rooms and the ops room fall back to SLACK_OPS_CHANNEL. */
export function opsChannels() {
  const ops = env('SLACK_OPS_ROOM_CHANNEL') || env('SLACK_OPS_CHANNEL');
  return {
    ops,
    technology: env('SLACK_TECH_CHANNEL') || ops,
    bizdev:     env('SLACK_BIZDEV_CHANNEL') || ops,
    media:      env('SLACK_MEDIA_CHANNEL') || ops,
  };
}

/**
 * One boot-log line describing the room's wiring (channel IDs and which vars
 * fall back; no secrets). Lets the deploy log prove the env is what we expect.
 */
export function opsRoomConfigSummary() {
  if (!isOpsRoomEnabled()) return 'disabled (set OPS_ROOM_ENABLED=1 to open the ops room)';
  const c = opsChannels();
  const src = (k, own) => (env(own) ? c[k] : `${c.ops || 'unset'} (fallback — ${own} unset)`);
  const missing = [];
  if (!c.ops) missing.push('SLACK_OPS_ROOM_CHANNEL/SLACK_OPS_CHANNEL');
  if (!ownerUserId()) missing.push('SLACK_OWNER_USER_ID');
  if (!env('SLACK_BOT_TOKEN')) missing.push('SLACK_BOT_TOKEN');
  const room = env('SLACK_OPS_ROOM_CHANNEL') ? c.ops : `${c.ops || 'unset'} (SLACK_OPS_CHANNEL)`;
  const notion = env('NOTION_BLUEPRINTS_DB_ID') && env('NOTION_API_KEY') ? 'on' : 'off (NOTION_BLUEPRINTS_DB_ID or NOTION_API_KEY unset)';
  return `enabled — room ${room}, technology ${src('technology', 'SLACK_TECH_CHANNEL')}, `
    + `bizdev ${src('bizdev', 'SLACK_BIZDEV_CHANNEL')}, media ${src('media', 'SLACK_MEDIA_CHANNEL')}, `
    + `owner ${ownerUserId() ? 'set' : 'UNSET'}, Notion blueprints ${notion}`
    + (missing.length ? ` — MISSING: ${missing.join(', ')}` : '');
}

export function trackChannel(track) { return opsChannels()[track] || opsChannels().ops; }

export function ownerUserId() { return env('SLACK_OWNER_USER_ID'); }

/** Guardrails. Bounded so a typo in env can't remove a limit. */
export function opsLimits() {
  return {
    maxRounds:        int('OPS_MAX_ROUNDS', 3, 1, 3),
    maxAgents:        int('OPS_MAX_AGENTS', 5, 2, 7),
    maxActiveBriefs:  int('OPS_MAX_ACTIVE_BRIEFS', 3, 1, 10),
    maxMentionReplies: int('OPS_MAX_MENTION_REPLIES', 4, 0, 10),
    maxRevisions:     int('OPS_MAX_REVISIONS', 3, 0, 5),
    dailyLlmCalls:    int('OPS_DAILY_LLM_CALLS', 150, 10, 1000),
    maxTasks:         int('OPS_MAX_TASKS', 8, 1, 15),
    turnChars:        1400,     // one agent message, hard-truncated
    transcriptChars:  7000,     // context handed to each turn (newest kept)
    stuckMinutes:     int('OPS_STUCK_MINUTES', 45, 10, 1440),
  };
}

/**
 * The firm's staff. `mandate` is what each one contributes in a brief; `tracks`
 * decides who is assembled by default. ids match the job runner's agents.
 */
export const ROSTER = Object.freeze({
  nexus:       { id: 'nexus',       name: 'Nexus',       icon: ':compass:',            role: 'Chief of Staff',               tracks: [],                                mandate: 'Run the brief: frame the problem, keep the team on scope, call the decision.' },
  atlas:       { id: 'atlas',       name: 'Atlas',       icon: ':earth_africa:',       role: 'Strategy & Business Development', tracks: ['bizdev'],                       mandate: 'Commercial strategy, positioning, pricing, stakeholder map, deal path.' },
  nova:        { id: 'nova',        name: 'Nova',        icon: ':gear:',               role: 'Automation & Technology',      tracks: ['technology'],                    mandate: 'Workflows, systems architecture, integrations, build plan on free tiers.' },
  aether:      { id: 'aether',      name: 'Aether',      icon: ':art:',                role: 'Media & Content',              tracks: ['media'],                         mandate: 'Content strategy, copy, channels, campaign calendar.' },
  researcher:  { id: 'researcher',  name: 'Orion',       icon: ':telescope:',          role: 'Research',                     tracks: ['technology', 'media'],           mandate: 'Evidence: market facts, competitors, precedents, what we still need to find out.' },
  synthesizer: { id: 'synthesizer', name: 'Synthesizer', icon: ':brain:',              role: 'Research Synthesis',           tracks: [],                                mandate: 'Pull the threads together; compile the blueprint.' },
  pulse:       { id: 'pulse',       name: 'Pulse',       icon: ':heartbeat:',          role: 'Risk & Operations',            tracks: ['technology'],                    mandate: 'Risks, dependencies, capacity, monitoring, what could stall delivery.' },
  marketer:    { id: 'marketer',    name: 'Marketer',    icon: ':dart:',               role: 'Client Acquisition',           tracks: ['bizdev'],                        mandate: 'Prospects, ICP fit, outreach angles and the pipeline impact.' },
  assistant:   { id: 'assistant',   name: 'Aria',        icon: ':speech_balloon:',     role: 'Client Voice',                 tracks: ['bizdev'],                        mandate: 'What the client actually said and needs; intake gaps; how it lands with them.' },
});

/** Default owner who executes each track after signature. */
export const TRACK_OWNER = Object.freeze({ technology: 'nova', bizdev: 'atlas', media: 'aether' });

const BY_NAME = Object.fromEntries(Object.values(ROSTER).map((a) => [a.name.toLowerCase(), a.id]));

export function agentIdFromName(name) {
  const k = String(name || '').toLowerCase().replace(/^@/, '');
  return ROSTER[k] ? k : BY_NAME[k] || null;
}

/** @Agent mentions in a message → unique roster ids (excluding `except`). */
export function mentionedAgents(text, except = null) {
  const names = Object.values(ROSTER).map((a) => a.name).join('|');
  const re = new RegExp(`@(${names})\\b`, 'gi');
  const out = [];
  for (const m of String(text || '').matchAll(re)) {
    const id = agentIdFromName(m[1]);
    if (id && id !== except && !out.includes(id)) out.push(id);
  }
  return out;
}

/** Agents for a set of tracks: track members, capped, Nexus never counted. */
export function assembleAgents(tracks, extra = [], { maxAgents = opsLimits().maxAgents } = {}) {
  const order = ['atlas', 'nova', 'aether', 'researcher', 'marketer', 'assistant', 'pulse'];
  const want = new Set(extra.filter((id) => ROSTER[id] && id !== 'nexus' && id !== 'synthesizer'));
  for (const t of tracks) want.add(TRACK_OWNER[t]);
  for (const id of order) {
    if (want.size >= maxAgents) break;
    if (ROSTER[id].tracks.some((t) => tracks.includes(t))) want.add(id);
  }
  return order.filter((id) => want.has(id)).slice(0, maxAgents);
}
