/**
 * Pulse Slack alerts for the Agent Command Center.
 * No-ops safely until migration 0054 is applied.
 *
 *   - instabox worker offline > 10 minutes while work is waiting
 *   - dead_letter jobs
 *   - 404 model retirement (router quarantine)
 *   - every configured free provider resting at once
 */

import { getSupabase } from '../supabaseClient.js';

function missingRelation(error) {
  const msg = String(error?.message || error || '');
  return /does not exist|schema cache|Could not find/i.test(msg);
}

async function postOps(text) {
  try {
    const { postSlackMessage, slackChannelFor } = await import('./slackNotify.js');
    const channel = slackChannelFor('ops');
    if (!channel) { console.warn('[CommandCenter]', text); return { ok: false }; }
    return await postSlackMessage({ channel, text });
  } catch (e) {
    console.warn('[CommandCenter] Slack alert failed:', e.message);
    return { ok: false, error: e.message };
  }
}

export async function sweepCommandCenter({
  db = getSupabase(),
  shouldAlert = () => true,
  markAlerted = () => {},
  now = () => Date.now(),
  post = postOps,
} = {}) {
  const alerts = [];
  if (!db) return { skipped: 'no_db', alerts };

  let overview = null;
  try {
    const { data, error } = await db.from('cc_command_overview').select('*').maybeSingle();
    if (error) {
      if (missingRelation(error)) return { skipped: 'migration 0054 not applied', alerts };
      console.warn('[CommandCenter] overview read failed:', error.message);
    } else overview = data;
  } catch (e) {
    if (missingRelation(e)) return { skipped: 'migration 0054 not applied', alerts };
    return { skipped: e.message, alerts };
  }

  /* Worker offline > 10 min while instabox jobs wait. */
  try {
    const { data: workers, error } = await db.from('cc_workers').select('worker_id, runtime, status, last_heartbeat_at');
    if (error && missingRelation(error)) return { skipped: 'migration 0054 not applied', alerts };
    const cutoff = now() - 10 * 60 * 1000;
    const stale = (workers || []).filter((w) => w.runtime === 'instabox' && (!w.last_heartbeat_at || new Date(w.last_heartbeat_at).getTime() < cutoff));
    let waiting = 0;
    try {
      const pending = await db.from('tasks').select('id, created_at, target_runtime, status')
        .eq('runnable', true).eq('status', 'pending').eq('target_runtime', 'instabox');
      waiting = (pending.data || []).filter((t) => now() - new Date(t.created_at).getTime() > 10 * 60 * 1000).length;
    } catch { /* column missing until 0054 */ }
    if ((stale.length || ((overview?.workers_online || 0) === 0 && waiting > 0)) && shouldAlert('ccWorkerOffline')) {
      const title = 'InstaBox worker offline > 10 minutes';
      const body = stale.length
        ? `Stale workers: ${stale.map((w) => w.worker_id).join(', ')}. Waiting instabox jobs older than 10 min: ${waiting}. Check cc-worker on the InstaBox VM and instabox-wake.`
        : `No InstaBox worker heartbeat and ${waiting} instabox job(s) waiting > 10 min. Wake the VM and confirm cc-worker is polling.`;
      alerts.push({ title, body, severity: 'critical', channel: 'dashboard' });
      await post(`:warning: *${title}* — ${body}`);
      markAlerted('ccWorkerOffline');
    }
  } catch (e) {
    if (!missingRelation(e)) console.warn('[CommandCenter] worker check failed:', e.message);
  }

  if ((overview?.jobs_dead_letter || 0) > 0 && shouldAlert('ccDeadLetter')) {
    const title = `${overview.jobs_dead_letter} dead-letter job(s)`;
    const body = 'Command Center bus has dead-lettered work. Inspect tasks.status = dead_letter and requeue after the cause is fixed.';
    alerts.push({ title, body, severity: 'critical', channel: 'dashboard' });
    await post(`:skull: *${title}* — ${body}`);
    markAlerted('ccDeadLetter');
  }

  try {
    const { getRetiredModels, getRouterHealth } = await import('../aiProviders.js');
    const retired = getRetiredModels();
    if (retired.length && shouldAlert('ccModelRetired')) {
      const title = 'LLM model retired (404)';
      const body = retired.map((r) => `${r.name}:${r.model}`).join(', ') + '. Provider quarantined 24h. Update the model env var.';
      alerts.push({ title, body, severity: 'warning', channel: 'dashboard' });
      await post(`:warning: *${title}* — ${body}`);
      markAlerted('ccModelRetired');
    }
    const health = await getRouterHealth();
    if (health.all_resting && shouldAlert('ccProvidersResting')) {
      const title = 'All free LLM providers are resting';
      const body = `Resting: ${(health.resting || []).join(', ') || 'none configured'}. Agents cannot generate until a cooldown expires or a key is restored.`;
      alerts.push({ title, body, severity: 'critical', channel: 'dashboard' });
      await post(`:rotating_light: *${title}* — ${body}`);
      markAlerted('ccProvidersResting');
    }
  } catch (e) {
    console.warn('[CommandCenter] router check failed:', e.message);
  }

  return { ok: true, alerts, overview };
}
