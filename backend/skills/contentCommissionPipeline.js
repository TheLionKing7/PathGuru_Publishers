/**
 * DigiFusion Intelligence Network — Content Commission pipeline
 * ==============================================================
 * Runs the gates after an angle is approved:
 *
 *   researching   → Orion research scoped to the angle → P1 quality gate
 *                   (< 60 stops at research_review with reasons in the thread)
 *   synthesising  → passing brief → knowledge_base (reference recorded)
 *   drafting      → Aether writes from angle + graded brief → draft_review
 *                   (draft + P3 approval card posted to the thread)
 *   publishing    → (on approval) P1 publish path → published_url in thread
 */

import { getSupabase } from '../supabaseClient.js';
import { postSlackMessage } from './slackNotify.js';
import { scoreResearchBrief } from './researchQualityGate.js';
import { transitionContentCommission } from './contentCommission.js';
import { generateAndPublishBlogPost } from '../blogPublisher.js';
import { getResearchDeliverable } from '../lib/researchDeliverables.js';
import { computeBackoffMs, isRateLimitError } from './retryPolicy.js';

/** Draft attempts before a commission stops retrying and waits for a human. */
export const MAX_DRAFT_ATTEMPTS = 5;

/**
 * A failed draft is a real, retryable state — never draft_review (which means
 * "a draft exists and an approval is waiting"). Schedules the next attempt with
 * exponential backoff; after MAX_DRAFT_ATTEMPTS it stops (next_attempt_at null)
 * and alerts ops.
 */
export async function markDraftFailed(commission, reason, db, { err = null, nowMs = Date.now() } = {}) {
  const attempts = (commission.draft_attempts || 0) + 1;
  const exhausted = attempts >= MAX_DRAFT_ATTEMPTS;
  const delay = computeBackoffMs(attempts, {
    baseMs: 10 * 60_000, capMs: 6 * 60 * 60_000,
    retryAfterMs: err && isRateLimitError(err) ? (err.retryAfterMs ?? 15 * 60_000) : null,
  });
  const nextAt = exhausted ? null : new Date(nowMs + delay).toISOString();
  await transitionContentCommission({
    id: commission.id, status: 'draft_failed', mirror: false, db,
    fields: { draft_attempts: attempts, next_attempt_at: nextAt, last_error: String(reason).slice(0, 1000), close_reason: null },
  });
  await threadMessage(commission, exhausted
    ? `:x: Draft failed ${attempts}× (${reason}). Stopped retrying — needs a human (fix the cause, then retry the commission).`
    : `:hourglass: Draft failed (attempt ${attempts}/${MAX_DRAFT_ATTEMPTS}): ${reason}. Retrying automatically at ${nextAt}.`);
  if (exhausted) {
    try {
      const { slackChannelFor } = await import('./slackNotify.js');
      const channel = slackChannelFor('ops');
      if (channel) await postSlackMessage({ channel, text: `:skull: *Content commission draft dead-lettered* — "${(commission.angle || commission.id).slice(0, 80)}" after ${attempts} attempts: ${String(reason).slice(0, 300)}` });
    } catch (e) { console.warn('[ContentCommission] ops alert failed:', e.message); }
  }
  return { attempts, exhausted, nextAttemptAt: nextAt };
}

/** Requeue commissions whose draft retry is due: draft_failed → drafting → run. */
export async function retryFailedCommissionDrafts({ db = getSupabase(), limit = 2, now = new Date() } = {}) {
  if (!db) return { retried: 0 };
  const { data: due, error } = await db.from('content_commission')
    .select('id')
    .eq('status', 'draft_failed')
    .lte('next_attempt_at', now.toISOString())
    .order('next_attempt_at', { ascending: true })
    .limit(limit);
  if (error) { console.warn('[ContentCommission] retry query failed:', error.message); return { retried: 0, error: error.message }; }
  const results = [];
  for (const { id } of due || []) {
    // Conditional move so two workers cannot both pick the same commission.
    const { data: moved } = await db.from('content_commission')
      .update({ status: 'drafting', next_attempt_at: null })
      .eq('id', id).eq('status', 'draft_failed')
      .select('id');
    if (!moved?.length) continue;
    results.push({ id, ...(await runContentCommission({ id, db })) });
  }
  return { retried: results.length, results };
}

function safeJson(value) {
  if (value == null) return {};
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return {}; }
  }
  return value;
}

async function threadMessage(commission, text) {
  if (!commission?.slack_channel || !commission?.slack_thread_ts) return;
  try {
    await postSlackMessage({ channel: commission.slack_channel, threadTs: commission.slack_thread_ts, text });
  } catch (e) {
    console.warn('[ContentCommission] thread message failed:', e.message);
  }
}

async function getResearchBrief(commission, db) {
  if (!commission.research_task_id) return { brief: '', sources: [], grade: commission.research_grade };
  const { data: task } = await db.from('tasks').select('output').eq('id', commission.research_task_id).maybeSingle();
  const out = safeJson(task?.output);
  if (out.brief) return { brief: out.brief, sources: out.sources || [], grade: commission.research_grade };
  try {
    const deliverable = await getResearchDeliverable(commission.research_task_id);
    return {
      brief: deliverable?.brief || '',
      sources: deliverable?.sources || [],
      grade: commission.research_grade,
    };
  } catch (error) {
    console.warn('[ContentCommission] research brief fallback lookup failed:', error.message);
    return { brief: '', sources: [], grade: commission.research_grade };
  }
}

/** Research stage: angle-approved commission → Orion task → P1 gate. */
async function researchStage(commission, db) {
  const angle = (commission.angle || '').trim();
  if (!angle) {
    await transitionContentCommission({ id: commission.id, status: 'research_review', mirror: false, fields: { close_reason: 'no approved angle' }, db });
    await threadMessage(commission, ':x: No approved angle — cannot research.');
    return;
  }

  if (commission.research_task_id) {
    let deliverable;
    try {
      deliverable = await getResearchDeliverable(commission.research_task_id);
    } catch (error) {
      deliverable = null;
      console.warn('[ContentCommission] existing Orion deliverable lookup failed:', error.message);
    }
    const brief = String(deliverable?.brief || '').trim();
    const task = deliverable?.task;
    if (!task || String(task.id) !== String(commission.research_task_id) ||
        task.agent_id !== 'researcher' || task.type !== 'research' || task.status !== 'completed' || brief.length < 40) {
      await transitionContentCommission({
        id: commission.id,
        status: 'research_review',
        mirror: false,
        fields: { close_reason: 'attached Orion task is not a completed research deliverable with a usable brief' },
        db,
      });
      await threadMessage(commission, ':x: The attached Orion report could not be verified as a completed research deliverable with a usable brief. Please confirm the report task ID; no new research was started.');
      return;
    }

    const qScore = scoreResearchBrief({
      brief,
      sources: deliverable.sources || [],
      gaps: deliverable.gaps || [],
      depth: deliverable.depth || 'standard',
    });
    const fields = { research_grade: qScore.score };
    if (!qScore.passed) {
      await transitionContentCommission({
        id: commission.id,
        status: 'research_review',
        mirror: false,
        fields: { ...fields, close_reason: `attached research failed quality gate: ${qScore.score}/100` },
        db,
      });
      const reasons = (qScore.failures || []).map((failure) => `• ${failure}`).join('\n') || '(no reasons recorded)';
      await threadMessage(commission, `:no_entry: The attached Orion report failed the quality gate (${qScore.score}/100); no replacement research was started.\n${reasons}`);
      return;
    }

    await transitionContentCommission({ id: commission.id, status: 'synthesising', mirror: false, fields, db });
    await threadMessage(commission, `:link: Reusing completed Orion report \`${String(task.id).slice(0, 8)}…\` — *${String(task.title || 'Research').slice(0, 100)}* (${qScore.grade}, ${qScore.score}/100).`);
    return;
  }

  let taskId = null;
  const { data: taskRow } = await db.from('tasks').insert({
    title:       `[Orion] ${angle.slice(0, 80)}`,
    description: `Commission ${String(commission.id).slice(0, 8)} — ${angle}`,
    agent_id:    'researcher',
    created_by:  'nexus',
    status:      'in_progress',
    priority:    3,
    type:        'research',
  }).select('id').single();
  taskId = taskRow?.id || null;

  let result;
  try {
    const { researcher } = await import('../agents/researcher.js');
    result = await researcher.research({ topic: angle, forAgent: 'nexus', depth: 'deep', mergeWithKB: true });
  } catch (e) {
    if (taskId) await db.from('tasks').update({ status: 'failed', error: e.message, completed_at: new Date().toISOString() }).eq('id', taskId);
    await transitionContentCommission({ id: commission.id, status: 'research_review', mirror: false, fields: { research_task_id: taskId, close_reason: `research failed: ${e.message}` }, db });
    await threadMessage(commission, `:x: Research failed: ${e.message}`);
    return;
  }

  const qScore = scoreResearchBrief({
    brief:        result?.brief || '',
    sources:      result?.sources || [],
    gaps:         result?.gaps || [],
    coverStats:   result?.coverStats || [],
    mergedWithKB: result?.mergedWithKB || false,
    depth:        result?.depth || 'deep',
  });

  if (taskId) {
    await db.from('tasks').update({
      status:       qScore.passed ? 'completed' : 'failed',
      output:       { instruction: angle, brief: result?.brief || '', sources: result?.sources || [], qualityScore: qScore, grade: qScore.score },
      completed_at: new Date().toISOString(),
      error:        qScore.passed ? null : `quality gate failed: ${qScore.score}/100`,
    }).eq('id', taskId);
  }

  const fields = { research_task_id: taskId, research_grade: qScore.score };
  if (!qScore.passed) {
    await transitionContentCommission({ id: commission.id, status: 'research_review', mirror: false, fields: { ...fields, close_reason: `research_review: ${qScore.score}/100` }, db });
    const reasons = (qScore.failures || []).map((f) => `• ${f}`).join('\n') || '(no reasons recorded)';
    await threadMessage(commission, `:no_entry: *Research failed the quality gate* (${qScore.score}/100)\n${reasons}`);
    return;
  }

  await transitionContentCommission({ id: commission.id, status: 'synthesising', mirror: false, fields, db });
  await threadMessage(commission, `:green_circle: *Research passed* (${qScore.grade}, ${qScore.score}/100).`);
}

/** Synthesis stage: passing brief → knowledge_base; record the reference. */
async function synthesisStage(commission, db) {
  const { brief } = await getResearchBrief(commission, db);
  if (!brief || String(brief).trim().length < 40) {
    await transitionContentCommission({ id: commission.id, status: 'research_review', mirror: false, fields: { close_reason: 'no passing brief to synthesise' }, db });
    await threadMessage(commission, ':x: No passing brief to synthesise.');
    return;
  }

  const sourceKey = `commission/${commission.id}`;
  const { data: existing } = await db.from('knowledge_base').select('id').eq('source_key', sourceKey).limit(1);
  if (!existing?.length) {
    const { error } = await db.from('knowledge_base').insert({
      title:           commission.angle || commission.source_url || 'commission',
      domain:          'general',
      source_type:     'research',
      source_key:      sourceKey,
      source_name:     commission.source_url || commission.angle,
      content:         String(brief).slice(0, 50000),
      frameworks:      [commission.angle].filter(Boolean),
      tags:            ['commission', 'research'],
      metadata:        { commissionId: commission.id, sourceUrl: commission.source_url },
      relevance_score: 4,
      processed_by:    'nexus',
    });
    if (error) {
      await transitionContentCommission({ id: commission.id, status: 'research_review', mirror: false, fields: { close_reason: `synthesis failed: ${error.message}` }, db });
      await threadMessage(commission, `:x: Synthesis failed: ${error.message}`);
      return;
    }
  }

  await transitionContentCommission({ id: commission.id, status: 'drafting', mirror: false, fields: { synthesis_ref: sourceKey }, db });
  await threadMessage(commission, `:books: *Synthesised* into the knowledge base (\`${sourceKey}\`).`);
}

/** Drafting stage: Aether writes from angle + graded brief → draft_review. */
async function draftStage(commission, db) {
  const angle = commission.angle || '';
  const { brief } = await getResearchBrief(commission, db);

  let draft;
  try {
    const { aether } = await import('../agents/aether.js');
    draft = await aether.produceContent('blog post', angle, {
      audience: 'business executives and operators',
      researchBrief: brief,
      proposedTitle: angle,
      bossCaveats: ['Cite only what the research brief sourced — no invented statistics or URLs.'],
    });
  } catch (e) {
    await markDraftFailed(commission, `draft failed: ${e.message}`, db, { err: e });
    return;
  }

  if (!draft || String(draft).trim().length < 100) {
    await markDraftFailed(commission, 'draft came back empty', db);
    return;
  }

  await threadMessage(commission, `:memo: *Draft for approval*\n\`\`\`${String(draft).slice(0, 2800)}\`\`\``);

  let approvalId = null;
  try {
    const { createApprovalRequest } = await import('./approvalGate.js');
    const approval = await createApprovalRequest({
      approvalType: 'content_commission',
      subject:      `Publish "${angle.slice(0, 60)}"`,
      detail:       'Draft ready for approval. Review the thread and Approve to publish.',
      payload: {
        commissionId:  commission.id,
        angle,
        draft,
        researchBrief: brief,
        slackChannel:  commission.slack_channel,
        slackThreadTs: commission.slack_thread_ts,
      },
    });
    approvalId = approval?.approvalId || null;

    if (approvalId) {
      const { postSlackApproval } = await import('./slackApprovals.js');
      await postSlackApproval({
        approvalId,
        subject:      `Publish "${angle.slice(0, 60)}"`,
        detail:       'Approve to publish, or Reject.',
        approvalType: 'content_commission',
        payload:      { angle, draft },
        channel:      commission.slack_channel,
        threadTs:     commission.slack_thread_ts,
      });
    }
  } catch (e) {
    console.warn('[ContentCommission] approval request failed:', e.message);
  }

  // draft_review only when an approval actually exists — otherwise the
  // commission would sit in "waiting for Tosin" with nothing to approve.
  if (!approvalId) {
    await markDraftFailed(commission, 'approval request could not be created', db);
    return;
  }

  await transitionContentCommission({ id: commission.id, status: 'draft_review', mirror: false, fields: { draft_attempts: 0, next_attempt_at: null, last_error: null }, db });
  await threadMessage(commission, `:pushpin: Approval requested (\`${String(approvalId).slice(0, 8)}\`) — Approve to publish, Reject to abandon.`);
}

/**
 * Publish stage (on approval): run the P1 publish path, record published_url.
 */
export async function publishCommission({ id, payload = {}, db = getSupabase() }) {
  const { data: commission } = await db.from('content_commission').select('*').eq('id', id).maybeSingle();
  if (!commission) return { ok: false, published: false, error: 'commission not found' };

  const draft = payload.draft || '';
  const angle = payload.angle || commission.angle || '';
  if (!draft) return { ok: false, published: false, error: 'no draft to publish' };

  await transitionContentCommission({ id, status: 'publishing', mirror: false, db });
  await threadMessage(commission, ':rocket: Publishing…');

  try {
    const siteUrl = (process.env.DIGIFUSION_API_URL || 'https://www.digitafusion.com').replace(/\/$/, '');
    const result = await generateAndPublishBlogPost({
      topic:         angle,
      aetherContent: draft,
      researchBrief: payload.researchBrief || '',
      postType:      'article',
      author:        payload.author || 'Boroji Adebayo-Hopewell, Founder',
      platforms:     [{ type: 'digifusion', status: 'published', siteUrl }],
    });
    const slug = result?.publishResults?.[0]?.slug || result?.post?.slug || result?.dbResult?.slug || '';
    const url  = result?.publishResults?.[0]?.url || (slug ? `${siteUrl}/blog/${slug}` : '');

    const moved = await transitionContentCommission({ id, status: 'published', mirror: false, fields: { published_url: url || null }, db });
    await threadMessage(moved.commission || commission, url
      ? `:white_check_mark: *Published* — ${url}`
      : ':white_check_mark: *Published* (no URL returned).');
    return { ok: true, published: true, url, commission: moved.commission };
  } catch (e) {
    await transitionContentCommission({ id, status: 'draft_review', mirror: false, fields: { close_reason: `publish failed: ${e.message}` }, db });
    await threadMessage(commission, `:x: Publish failed: ${e.message}`);
    return { ok: false, published: false, error: e.message };
  }
}

/**
 * Auto-advance research → synthesis → draft, stopping at a waiting state
 * (draft_review, research_review) or a terminal state.
 */
export async function runContentCommission({ id, db = getSupabase() }) {
  for (let i = 0; i < 6; i++) {
    const { data: commission } = await db.from('content_commission').select('*').eq('id', id).maybeSingle();
    if (!commission) return { ok: false, error: 'commission not found' };

    switch (commission.status) {
      case 'researching': await researchStage(commission, db); break;
      case 'synthesising': await synthesisStage(commission, db); break;
      case 'drafting': await draftStage(commission, db); break;
      default: return { ok: true, stopped: true, status: commission.status };
    }
  }
  return { ok: false, error: 'stage loop exceeded' };
}
