/**
 * Task hygiene — reap abandoned inline work, dedupe research, reconcile ghost completions.
 * Never cancels claimable/retrying work: the agent job bus belongs to jobRunner.js.
 * Mirrors supabase/013 + 014 intent; safe to run on a schedule.
 */

import { getSupabase } from '../supabaseClient.js';

/**
 * Reap abandoned inline work — and nothing else.
 *
 * This used to cancel every `pending` or `in_progress` row older than 30 minutes,
 * which silently killed every agent handoff (nothing consumed them, then hygiene
 * erased the evidence). The rules now:
 *
 *   • runnable rows (the agent job bus) are NEVER touched here — the job runner
 *     owns them: it retries with backoff and reaps stale heartbeats itself
 *     (public.reap_stale_agent_jobs) and dead-letters exhausted work.
 *   • `pending` rows are never touched: they are claimable work, Boss to-dos,
 *     evaluation records or approvals waiting on a human.
 *   • only non-runnable `in_progress` rows (inline dispatch whose process died)
 *     older than `olderThanMinutes` are closed, as `failed` so the 30-day purge
 *     keeps them — and never while they still have live child jobs.
 */
export async function cancelStuckTasks({ olderThanMinutes = 120, dryRun = false, db = getSupabase() } = {}) {
  if (!db) return { cancelled: [], error: 'no_db' };

  const cutoff = new Date(Date.now() - olderThanMinutes * 60000).toISOString();
  const { data: candidates, error } = await db
    .from('tasks')
    .select('id, title, status, agent_id, created_at, started_at')
    .eq('status', 'in_progress')
    .eq('runnable', false)
    // Approval requests wait on the Boss indefinitely — they are not "stuck".
    .neq('type', 'pending_approval')
    .lt('created_at', cutoff)
    .limit(100);
  if (error) {
    console.warn('[TaskHygiene] stuck-task query failed (nothing reaped):', error.message);
    return { cancelled: [], error: error.message };
  }

  const stuck = [];
  for (const t of candidates || []) {
    const startedAt = t.started_at || t.created_at;
    if (startedAt && startedAt >= cutoff) continue;
    const { data: live } = await db.from('tasks')
      .select('id')
      .eq('parent_task_id', t.id)
      .in('status', ['pending', 'in_progress'])
      .limit(1);
    if (live?.length) continue; // a plan parent whose children are still running
    stuck.push(t);
  }

  const cancelled = [];
  for (const t of stuck || []) {
    const reason = `abandoned in ${t.status} for >${olderThanMinutes}m`;
    if (!dryRun) {
      await db.from('tasks').update({
        status:       'failed',
        updated_at:   new Date().toISOString(),
        completed_at: new Date().toISOString(),
        error:        `Reaped: ${reason} (task hygiene)`,
      }).eq('id', t.id).eq('status', 'in_progress');
    }
    cancelled.push({ id: t.id, title: t.title, agent_id: t.agent_id, status: t.status, reason });
  }

  // A hygiene sweep that quietly kills work is indistinguishable from work that
  // was never done — it hid six blog articles for weeks. Post every cancellation
  // to ops so a kill is always attributable to a task and a reason.
  if (!dryRun && cancelled.length) {
    try {
      const { postSlackMessage, slackChannelFor, recordNotificationAttempt } = await import('./slackNotify.js');
      const channel = slackChannelFor('ops');
      if (channel) {
        const lines = cancelled.map((c) => `• \`${c.title}\` (${c.agent_id || 'unknown'}) — ${c.reason}`);
        const res = await postSlackMessage({
          channel,
          text: `:broom: *Task hygiene closed ${cancelled.length} abandoned task(s) as failed*\n${lines.join('\n')}`,
        });
        await recordNotificationAttempt({ db, channel: 'slack', target: channel, ok: res.ok, providerId: res.providerId, error: res.error });
      } else {
        console.warn('[TaskHygiene] cancelled tasks but SLACK_OPS_CHANNEL unset — no notice posted');
      }
    } catch (e) {
      console.warn('[TaskHygiene] Slack ops notice failed:', e.message);
    }
  }

  return { cancelled };
}

export async function dedupePendingResearch({ dryRun = false, db = getSupabase() } = {}) {
  if (!db) return { deduped: [] };

  const { data: pending } = await db
    .from('tasks')
    .select('id, title, created_at')
    .eq('type', 'research')
    // Only idle, non-bus rows: never cancel claimable or running work.
    .eq('status', 'pending')
    .eq('runnable', false)
    .order('created_at', { ascending: false });

  if (!pending || pending.length <= 1) return { deduped: [], kept: pending?.[0]?.id || null };

  const [keep, ...dupes] = pending;
  const deduped = [];

  for (const d of dupes) {
    if (!dryRun) {
      await db.from('tasks').update({
        status:     'cancelled',
        updated_at: new Date().toISOString(),
        error:      'Duplicate research task removed by task hygiene',
      }).eq('id', d.id);
    }
    deduped.push({ id: d.id, title: d.title });
  }

  return { deduped, kept: keep.id };
}

export async function reconcileGhostResearchCompletions({ dryRun = false } = {}) {
  const db = getSupabase();
  if (!db) return { reconciled: [] };

  const { data: rows } = await db
    .from('tasks')
    .select('id, title, output, status')
    .eq('type', 'research')
    .eq('status', 'completed')
    .order('completed_at', { ascending: false })
    .limit(40);

  const reconciled = [];
  for (const t of rows || []) {
    const brief = t.output?.brief;
    if (brief && String(brief).trim().length >= 20) continue;

    if (!dryRun) {
      await db.from('tasks').update({
        status:     'failed',
        updated_at: new Date().toISOString(),
        error:      'Reconciled: completed without research brief in output',
      }).eq('id', t.id);
    }
    reconciled.push({ id: t.id, title: t.title });
  }

  return { reconciled };
}

export async function flushStaleNotifications({ dryRun = false } = {}) {
  const db = getSupabase();
  if (!db) return { flushed: 0 };

  const cutoff = new Date(Date.now() - 7 * 86400000).toISOString();
  const { data: stale } = await db
    .from('notifications')
    .select('id')
    .eq('status', 'pending')
    .lt('created_at', cutoff)
    .limit(200);

  if (!stale?.length) return { flushed: 0 };

  if (!dryRun) {
    await db.from('notifications')
      .update({ status: 'sent', dispatched_at: new Date().toISOString() })
      .in('id', stale.map((n) => n.id));
  }

  return { flushed: stale.length };
}

/** Full hygiene pass — call before briefings and on a schedule. */
export async function runTaskHygiene(opts = {}) {
  const dryRun = !!opts.dryRun;
  const [stuck, dedupe, ghost, notifications] = await Promise.all([
    cancelStuckTasks({ olderThanMinutes: opts.stuckMinutes ?? 120, dryRun }),
    dedupePendingResearch({ dryRun }),
    reconcileGhostResearchCompletions({ dryRun }),
    flushStaleNotifications({ dryRun }),
  ]);

  let notionBackfill = { synced: 0, skipped: 0 };
  if (!dryRun) {
    try {
      const { backfillResearchNotionLogs } = await import('./nexusNotionOps.js');
      notionBackfill = await backfillResearchNotionLogs({ limit: opts.notionBackfillLimit ?? 3 });
    } catch (e) {
      console.warn('[TaskHygiene] Notion research backfill:', e.message);
    }
  }

  const summary = {
    dryRun,
    cancelledStuck:      stuck.cancelled?.length || 0,
    dedupedResearch:     dedupe.deduped?.length || 0,
    reconciledGhost:     ghost.reconciled?.length || 0,
    flushedNotifications: notifications.flushed || 0,
    notionBackfillSynced: notionBackfill.synced || 0,
    at: new Date().toISOString(),
    detail: { stuck, dedupe, ghost, notifications, notionBackfill },
  };

  if (!dryRun && (summary.cancelledStuck || summary.dedupedResearch || summary.reconciledGhost)) {
    console.log('[TaskHygiene]', JSON.stringify({
      cancelledStuck: summary.cancelledStuck,
      dedupedResearch: summary.dedupedResearch,
      reconciledGhost: summary.reconciledGhost,
    }));
  }

  return summary;
}
