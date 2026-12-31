/**
 * Marketer — client acquisition agent (v1).
 * A thin job-bus adapter: the work lives in skills/marketer/. Runs only via the
 * job runner (agent_id "marketer"), so every run gets claim/retry/dead-letter.
 *
 *   action "prospect_run" — discover → qualify → draft → Slack approval
 *   action "send_tick"    — send approved drafts within the cap (normally on a timer)
 *   action "followup_plan" — draft the follow-ups that are due (also runs after prospect_run)
 */

import { runProspecting, runSendTick } from '../skills/marketer/marketer.js';

export const marketer = {
  id: 'marketer',
  name: 'Marketer',
  async execute(task) {
    switch (task.action) {
      case 'prospect_run': {
        const result = await runProspecting({ force: Boolean(task.force) });
        // Follow-ups and the one-click batch card ride on the same daily run. Neither may fail the run.
        try { const { planFollowups } = await import('../skills/marketer/sequence.js'); result.followups = await planFollowups({ force: Boolean(task.force) }); }
        catch (e) { result.followups = { error: e.message }; }
        try { const { postBatchApprovalCard } = await import('../skills/marketer/batchApprove.js'); result.batchCard = await postBatchApprovalCard(); }
        catch (e) { result.batchCard = { error: e.message }; }
        return { result };
      }
      case 'followup_plan': {
        const { planFollowups } = await import('../skills/marketer/sequence.js');
        return { result: await planFollowups({ force: Boolean(task.force) }) };
      }
      case 'send_tick':    return { result: await runSendTick() };
      default:             return { type: 'unknown_action', action: task.action, error: `Marketer has no action "${task.action}"` };
    }
  },
};
