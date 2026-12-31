/**
 * Batch approval
 * ==============
 * One Slack action approves a day's Marketer drafts (first touches and follow-ups).
 *
 * The summary card lists every pending Marketer draft (organisation, recipient,
 * subject) and carries ONE button, "Approve all N". The button's value is the exact
 * list of approval ids shown on the card, so only those drafts can be approved by
 * it; a draft that arrived after the card was posted is never swept in. Each id is
 * approved through the normal decideApproval path (same audit trail, same send
 * gates, same caps). Anything already decided is skipped. Reject and Edit stay on
 * the individual cards.
 */

import { getSupabase } from '../../supabaseClient.js';

export const BATCH_TYPES = ['marketer_outreach', 'marketer_followup'];
export const MAX_BATCH = 40;                 // ids must fit Slack's 2,000-character button value
export const BATCH_ACTION_ID = 'approve_batch';
export const BATCH_VALUE_PREFIX = 'batch:';

const safeJson = (v) => { if (v == null) return {}; if (typeof v === 'string') { try { return JSON.parse(v); } catch { return {}; } } return v; };

/** Pending Marketer approvals, oldest first. */
export async function listPendingMarketerApprovals(db = getSupabase(), { limit = MAX_BATCH } = {}) {
  if (!db) return [];
  const { data, error } = await db.from('tasks').select('id, title, input, created_at').eq('type', 'pending_approval').eq('status', 'pending')
    .order('created_at', { ascending: true }).limit(500);
  if (error) throw new Error(error.message);
  return (data || []).map((t) => {
    const input = safeJson(t.input);
    return { id: t.id, approvalType: input.approvalType, subject: input.subject || t.title, payload: input.payload || {}, createdAt: t.created_at };
  }).filter((a) => BATCH_TYPES.includes(a.approvalType)).slice(0, limit);
}

export function encodeBatchValue(ids) { return BATCH_VALUE_PREFIX + ids.join(','); }
export function decodeBatchValue(value) {
  const v = String(value || '');
  if (!v.startsWith(BATCH_VALUE_PREFIX)) return [];
  return [...new Set(v.slice(BATCH_VALUE_PREFIX.length).split(',').map((s) => s.trim()).filter((s) => /^[0-9a-f-]{8,40}$/i.test(s)))].slice(0, MAX_BATCH);
}

/**
 * Approve a list of approval ids. Uses decideApproval so each decision is audited and triggers
 * the usual follow-on (queue for the capped sender). Never sends mail itself.
 * @returns {{ approved:number, skipped:number, failed:number, results:object[] }}
 */
export async function batchApprove({ ids, decidedBy = 'operator', surface = 'slack', slackUserId = null, channel = '', decide } = {}) {
  const run = decide || (await import('../approvalQueue.js')).decideApproval;
  const out = { approved: 0, skipped: 0, failed: 0, results: [] };
  for (const id of [...new Set(ids || [])].slice(0, MAX_BATCH)) {
    try {
      const r = await run(id, 'approve', `Batch-approved via ${surface} by @${decidedBy}`, {}, { surface, channel, slackUserId, slackUsername: decidedBy });
      if (r?.handled) { out.approved++; out.results.push({ id, ok: true, type: r.approval?.approvalType }); }
      else { out.skipped++; out.results.push({ id, ok: false, reason: r?.error || 'not handled' }); }
    } catch (e) { out.failed++; out.results.push({ id, ok: false, reason: e.message }); }
  }
  return out;
}

const mrk = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

/** Block Kit for the summary card. Pure. */
export function buildBatchCard(items, { paused = false } = {}) {
  const shown = items.slice(0, MAX_BATCH);
  const firsts = shown.filter((i) => i.approvalType === 'marketer_outreach').length;
  const fups = shown.length - firsts;
  const lines = shown.map((i, n) => {
    const p = i.payload || {};
    const tag = i.approvalType === 'marketer_followup' ? `follow-up ${p.step}/${p.steps}` : 'first touch';
    return `${n + 1}. *${mrk(p.company || '—')}* · ${mrk(p.to || '—')} · _${tag}_ · ${mrk(p.draftSubject || '—')}`;
  });
  const blocks = [
    { type: 'section', text: { type: 'mrkdwn', text: `*Marketer drafts ready: ${shown.length}* (${firsts} first touch, ${fups} follow-up)` } },
  ];
  if (paused) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: ':double_vertical_bar: The estate is paused. Nothing sends until you /resume.' }] });
  blocks.push({ type: 'section', text: { type: 'mrkdwn', text: lines.join('\n').slice(0, 2900) } });
  blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: 'Approving queues them for the capped sender. To edit or reject one, use its own card above.' }] });
  blocks.push({
    type: 'actions',
    elements: [{
      type: 'button', style: 'primary', action_id: BATCH_ACTION_ID, value: encodeBatchValue(shown.map((i) => i.id)),
      text: { type: 'plain_text', text: `Approve all ${shown.length}` },
      confirm: {
        title: { type: 'plain_text', text: 'Approve every draft listed?' },
        text: { type: 'mrkdwn', text: `${shown.length} emails will be queued to send within the daily cap.` },
        confirm: { type: 'plain_text', text: 'Approve all' }, deny: { type: 'plain_text', text: 'Cancel' },
      },
    }],
  });
  return blocks;
}

/**
 * Post the summary card when two or more drafts are waiting and the set has changed since the last card.
 * @returns {{ posted:boolean, count:number, reason?:string }}
 */
export async function postBatchApprovalCard({ db = getSupabase(), post, min = 2 } = {}) {
  const items = await listPendingMarketerApprovals(db);
  if (items.length < min) return { posted: false, count: items.length, reason: 'fewer than two drafts waiting' };
  const hash = items.map((i) => i.id).sort().join(',');
  let last = null;
  try { const { data } = await db.from('marketer_config').select('value').eq('key', 'batch_card').maybeSingle(); last = data?.value || null; } catch { /* first run */ }
  if (last?.hash === hash) return { posted: false, count: items.length, reason: 'same drafts as the last card' };
  const send = post || (async (args) => {
    const { postSlackMessage, slackChannelFor, recordNotificationAttempt } = await import('../slackNotify.js');
    const { isPaused } = await import('../systemFlags.js');
    const channel = slackChannelFor('approval');
    if (!channel) return { ok: false, error: 'SLACK_APPROVAL_CHANNEL unset' };
    const res = await postSlackMessage({ channel, text: args.text, blocks: buildBatchCard(items, { paused: await isPaused() }) });
    await recordNotificationAttempt({ channel: 'slack', target: channel, ok: res.ok, providerId: res.providerId, error: res.error });
    return res;
  });
  const res = await send({ text: `Marketer drafts ready: ${items.length}`, items });
  if (res?.ok === false) return { posted: false, count: items.length, reason: res.error || 'Slack post failed' };
  try { await db.from('marketer_config').upsert({ key: 'batch_card', value: { hash, at: new Date().toISOString(), count: items.length }, updated_at: new Date().toISOString() }); } catch { /* best effort */ }
  return { posted: true, count: items.length };
}
