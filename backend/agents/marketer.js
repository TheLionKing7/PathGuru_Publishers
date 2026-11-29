/**
 * Marketer — client acquisition agent (v1).
 * A thin job-bus adapter: the work lives in skills/marketer/. Runs only via the
 * job runner (agent_id "marketer"), so every run gets claim/retry/dead-letter.
 *
 *   action "prospect_run" — discover → qualify → draft → Slack approval
 *   action "send_tick"    — send approved drafts within the cap (normally on a timer)
 */

import { runProspecting, runSendTick } from '../skills/marketer/marketer.js';

export const marketer = {
  id: 'marketer',
  name: 'Marketer',
  async execute(task) {
    switch (task.action) {
      case 'prospect_run': return { result: await runProspecting({ force: Boolean(task.force) }) };
      case 'send_tick':    return { result: await runSendTick() };
      default:             return { type: 'unknown_action', action: task.action, error: `Marketer has no action "${task.action}"` };
    }
  },
};
