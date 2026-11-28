/**
 * Agent activity — keep agents.last_active_at honest.
 * last_active_at used to be written only by AgentBase.startTask(), so agents that
 * did real work outside the task lifecycle (briefings, sweeps, inline chat
 * dispatch, Aria intake) looked dead for months. Call touchAgent() whenever an
 * agent does work. Fire-and-forget safe: never throws.
 */

import { getSupabase } from '../supabaseClient.js';

const ALIASES = { orion: 'researcher', aria: 'assistant' };
const _lastTouch = new Map();
const MIN_INTERVAL_MS = 30_000; // at most one write per agent per 30 s

export function normaliseAgentId(id) {
  const key = String(id || '').trim().toLowerCase();
  return ALIASES[key] || key || null;
}

export async function touchAgent(agentId, { db = getSupabase(), now = Date.now(), force = false } = {}) {
  const id = normaliseAgentId(agentId);
  if (!db || !id) return false;
  if (!force && now - (_lastTouch.get(id) || 0) < MIN_INTERVAL_MS) return false;
  _lastTouch.set(id, now);
  try {
    const { error } = await db.from('agents').update({ last_active_at: new Date(now).toISOString() }).eq('id', id);
    if (error) { console.warn(`[AgentActivity] touch ${id}:`, error.message); return false; }
    return true;
  } catch (e) {
    console.warn(`[AgentActivity] touch ${id}:`, e.message);
    return false;
  }
}

/** Test hook. */
export function _resetTouchCache() { _lastTouch.clear(); }
