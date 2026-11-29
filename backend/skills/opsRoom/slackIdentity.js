/**
 * Ops room — post to Slack as a specific agent
 * ============================================
 * One bot, many staff. When the bot token has chat:write.customize, each agent
 * posts with its own display name and emoji avatar (username / icon_emoji).
 * Without that scope Slack would show every message as the app, so we fall
 * back to a bold "Name · role" prefix. Scopes are read from the
 * x-oauth-scopes header of auth.test (cached for an hour) — never guessed.
 */

import { ROSTER } from './config.js';

const SCOPE_TTL_MS = 60 * 60 * 1000;
let _scopes = null; // { list: string[], at: number }

export function _resetScopeCache() { _scopes = null; }

function token() { return String(process.env.SLACK_BOT_TOKEN || '').trim(); }

export async function slackBotScopes({ fetchImpl = fetch, now = Date.now() } = {}) {
  if (_scopes && now - _scopes.at < SCOPE_TTL_MS) return _scopes.list;
  if (!token()) return [];
  try {
    const res = await fetchImpl('https://slack.com/api/auth.test', {
      method: 'POST', headers: { Authorization: `Bearer ${token()}` }, signal: AbortSignal.timeout(10_000),
    });
    const header = res.headers?.get?.('x-oauth-scopes') || '';
    const list = header.split(',').map((s) => s.trim()).filter(Boolean);
    _scopes = { list, at: now };
    return list;
  } catch { return _scopes?.list || []; }
}

export async function canCustomizeIdentity(opts) {
  return (await slackBotScopes(opts)).includes('chat:write.customize');
}

/** Build the chat.postMessage body for an agent (pure; exported for tests). */
export function agentMessageBody({ agentId, channel, text, blocks, threadTs, customize }) {
  const a = ROSTER[agentId] || { name: agentId, icon: ':robot_face:', role: '' };
  const body = { channel, text: customize ? text : `*${a.name}* · _${a.role}_\n${text}` };
  if (customize) { body.username = a.name; body.icon_emoji = a.icon; }
  if (blocks?.length) body.blocks = blocks;
  if (threadTs) body.thread_ts = threadTs;
  body.unfurl_links = false;
  return body;
}

/**
 * Post as an agent. Returns { ok, ts, channelId, error }. Never throws.
 * `post` is injectable for tests; default is Slack's chat.postMessage.
 */
export async function postAsAgent({ agentId, channel, text, blocks, threadTs, fetchImpl = fetch } = {}) {
  if (!token()) return { ok: false, error: 'SLACK_BOT_TOKEN unset' };
  if (!channel) return { ok: false, error: 'channel unset' };
  const customize = await canCustomizeIdentity({ fetchImpl });
  const body = agentMessageBody({ agentId, channel, text: String(text || '').slice(0, 3900), blocks, threadTs, customize });
  try {
    const res = await fetchImpl('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8', Authorization: `Bearer ${token()}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) return { ok: false, error: data.error || `HTTP ${res.status}` };
    return { ok: true, ts: data.ts || null, channelId: data.channel || null };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** chat.update for the blueprint card (buttons → decision line). */
export async function updateMessage({ channel, ts, text, blocks, fetchImpl = fetch }) {
  if (!token() || !channel || !ts) return { ok: false, error: 'missing token/channel/ts' };
  try {
    const res = await fetchImpl('https://slack.com/api/chat.update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8', Authorization: `Bearer ${token()}` },
      body: JSON.stringify({ channel, ts, text, ...(blocks ? { blocks } : {}) }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await res.json().catch(() => ({}));
    return data.ok ? { ok: true } : { ok: false, error: data.error || `HTTP ${res.status}` };
  } catch (e) { return { ok: false, error: e.message }; }
}
