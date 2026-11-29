/**
 * Run:  node backend/skills/opsRoom/opsRoom.test.mjs
 * Ops room end to end against an in-memory DB with fake Slack / LLM / job bus:
 * intake → bounded deliberation (+ @mention routing) → blueprint card → owner
 * sign-off (changes, stale cards, non-owner) → track execution → completion,
 * plus guardrails (kill switch, caps, budget, stuck sweep) and Slack identity.
 */
import { makeFakeDb } from '../_fakeSupabase.mjs';
import * as O from './opsRoom.js';
import { assembleAgents, mentionedAgents, opsLimits, ROSTER } from './config.js';
import { normaliseBlueprint, blueprintBlocks } from './blueprint.js';
import { agentMessageBody } from './slackIdentity.js';

let pass = 0, fail = 0;
const t = (name, cond) => { cond ? (pass++, console.log('  PASS', name)) : (fail++, console.log('  FAIL', name)); };

const OWNER = 'UOWNER';
for (const k of ['OPS_ROOM_ENABLED', 'OPS_MAX_ACTIVE_BRIEFS', 'OPS_DAILY_LLM_CALLS', 'SLACK_TECH_CHANNEL', 'SLACK_MEDIA_CHANNEL', 'SLACK_BIZDEV_CHANNEL']) delete process.env[k];
process.env.SLACK_OWNER_USER_ID = OWNER;
process.env.SLACK_OPS_CHANNEL = 'COPS';

let clock = Date.parse('2026-12-01T09:00:00Z');
const blueprintJson = {
  title: 'Clinic booking assistant', objective: 'Cut no-shows 30% with WhatsApp reminders',
  scope: { in: ['Reminder workflow', 'Launch content'], out: ['Paid ads'] },
  deliverables: ['Workflow spec', 'Launch post'],
  tasks: [
    { track: 'technology', owner: 'nova', title: 'Build reminder workflow', description: 'n8n on free tier', due: 'week 1' },
    { track: 'media', owner: 'Aether', title: 'Launch post', description: 'LinkedIn + blog', due: 'week 2', withTosin: true },
    { track: 'technology', owner: 'nexus', title: 'Monitoring', description: 'alerts' },
  ],
  timeline: [{ phase: 'Build', duration: '1 week', items: ['spec', 'build'] }],
  risks: [{ risk: 'WhatsApp template approval', mitigation: 'submit day 1' }],
  cost: 'Free tiers only', tosin_actions: ['Intro to clinic owner'],
};

function harness({ db, llmOverride } = {}) {
  const posts = [], updates = [], jobs = [], approvals = [], notion = [], alerts = [], modals = [];
  let tsN = 100;
  const deps = {
    now: () => clock,
    systemFor: async (id) => `persona ${id}`,
    llm: async ({ agentId, prompt, json }) => {
      if (llmOverride) { const r = await llmOverride({ agentId, prompt, json }); if (r !== undefined) return r; }
      if (/Classify it/.test(prompt)) return JSON.stringify({ title: 'Clinic booking assistant', tracks: ['technology', 'media'], agents: ['pulse'], framing: 'Clinics lose money to no-shows.' });
      if (/Compile the implementation blueprint/.test(prompt)) return JSON.stringify(blueprintJson);
      if (/executing a task/.test(prompt)) return JSON.stringify({ summary: `did it (${agentId})`, deliverable: 'Spec…', next_steps: ['x'], needs_from_tosin: agentId === 'aether' ? ['approve tone'] : [], external_actions: agentId === 'aether' ? [{ kind: 'publish', description: 'Publish the launch post on LinkedIn' }] : [] });
      if (/addressed you/.test(prompt)) return 'Pricing is ₦150k/month. @Nova please confirm.';
      const first = /Round 1:/.test(prompt) && agentId === 'nova';
      return first ? `${ROSTER[agentId].name} view: start with a pilot. @Atlas what pricing?` : `${ROSTER[agentId].name}: agreed, refine.`;
    },
    post: async (a) => { posts.push(a); return { ok: true, ts: String(++tsN), channelId: a.channel }; },
    update: async (a) => { updates.push(a); return { ok: true }; },
    openModal: async (a) => { modals.push(a); return { ok: true }; },
    enqueue: async (a) => { const id = `job-${jobs.length + 1}`; jobs.push({ id, ...a }); db.tables.tasks.push({ id, status: 'pending', parent_task_id: a.parentTaskId, title: a.title, agent_id: a.agentId }); return id; },
    createApproval: async (a) => { approvals.push(a); return { approvalId: `appr-${approvals.length}` }; },
    notion: async ({ brief }) => { notion.push(brief.status); return { pageId: 'np-1' }; },
    alert: async (text) => { alerts.push(text); return { ok: true }; },
  };
  let cursor = 0;
  async function drain(max = 200) {
    let n = 0;
    while (cursor < jobs.length && n++ < max) {
      const j = jobs[cursor++];
      const row = db.tables.tasks.find((x) => x.id === j.id);
      if (row.status !== 'pending') continue;
      row.status = 'in_progress';
      await O.executeOpsJob({ agentId: j.agentId, payload: { ...j.input, id: j.id }, db, deps });
      row.status = 'completed';
    }
  }
  return { deps, posts, updates, jobs, approvals, notion, alerts, modals, drain };
}
const newDb = () => makeFakeDb({ ops_brief: [], ops_message: [], ops_usage: [], tasks: [] });

console.log('— pure helpers —');
t('mentions → roster ids (self excluded, deduped)', mentionedAgents('@Atlas and @orion, also @Atlas @Nova', 'nova').join(',') === 'atlas,researcher');
t('brief: prefix parsed (with bot mention)', O.briefFromText('<@UBOT> brief: build X for Y') === 'build X for Y' && O.briefFromText('hello') === null);
const team = assembleAgents(['technology', 'media'], ['pulse']);
t('team = track owners + members, capped', team.includes('nova') && team.includes('aether') && team.includes('pulse') && team.length <= opsLimits().maxAgents && !team.includes('nexus'));
t('heuristic tracks', O.heuristicTracks('a blog campaign for our new app').join(',') === 'technology,media');
const bp = normaliseBlueprint(blueprintJson, { tracks: ['technology', 'media'] });
t('blueprint owners validated (name → id, nexus → track owner)', bp.tasks[1].owner === 'aether' && bp.tasks[2].owner === 'nova' && bp.owners.technology.join() === 'nova');
t('blueprint card has Sign / Request changes / Reject with brief:version', JSON.stringify(blueprintBlocks({ id: 'b1' }, bp, { version: 2 })).match(/"ops_sign","value":"b1:2"/) !== null);
t('per-agent identity when chat:write.customize', (() => { const b = agentMessageBody({ agentId: 'researcher', channel: 'C', text: 'hi', customize: true }); return b.username === 'Orion' && b.icon_emoji === ':telescope:' && b.text === 'hi'; })());
t('name prefix fallback without the scope', (() => { const b = agentMessageBody({ agentId: 'atlas', channel: 'C', text: 'hi', customize: false }); return !b.username && b.text.startsWith('*Atlas*'); })());

console.log('— kill switch —');
{
  const db = newDb(); const h = harness({ db });
  const r = await O.createBrief({ text: 'Build a booking assistant for clinics', db, deps: h.deps });
  t('OPS_ROOM_ENABLED unset → no brief, no posts, no LLM', !r.ok && /off/.test(r.error) && h.posts.length === 0 && db.tables.ops_brief.length === 0);
  t('Slack messages ignored when off', (await O.handleOpsMessage({ channel: 'COPS', ts: '1', user: OWNER, text: 'brief: something big here' }, { db, deps: h.deps })) === false);
  const hits = [];
  const fetchImpl = async (u, o) => { hits.push({ u, body: JSON.parse(o.body) }); return { ok: true }; };
  const slash = await O.handleBriefSlashCommand({ user_id: OWNER, text: 'x', response_url: 'https://hooks.slack.com/commands/T/1/abc' }, { db, deps: h.deps, fetchImpl });
  t('/brief explains it is off (ephemeral via response_url)', /switched off/.test(slash.text) && hits[0]?.body.response_type === 'ephemeral');
  await O.handleBriefSlashCommand({ user_id: OWNER, text: 'x', response_url: 'https://evil.example/steal' }, { db, deps: h.deps, fetchImpl });
  t('response_url outside hooks.slack.com never called', hits.length === 1);
}
process.env.OPS_ROOM_ENABLED = '1';

console.log('— intake → deliberation → blueprint —');
const db = newDb();
const h = harness({ db });
{
  t('/brief refused for non-owner', /Only the owner/.test((await O.handleBriefSlashCommand({ user_id: 'USOMEONE', text: 'Build a booking assistant for clinics' }, { db, deps: h.deps })).text));
  const res = await O.handleBriefSlashCommand({ user_id: OWNER, text: 'Build a WhatsApp booking assistant for Lagos clinics and launch it', trigger_id: 'tr1' }, { db, deps: h.deps });
  const b = db.tables.ops_brief[0];
  t('/brief opens a brief (tracks classified by Nexus)', /Brief opened/.test(res.text) && b.tracks.join() === 'technology,media');
  t('Nexus opens a thread in the ops room', h.posts[0].agentId === 'nexus' && h.posts[0].channel === 'COPS' && !h.posts[0].threadTs && b.thread_ts === '101');
  t('first turn queued on the job runner for the first agent', h.jobs[0].agentId === b.agents[0] && h.jobs[0].input.action === 'ops_room_turn' && h.jobs[0].input.round === 1);
  await h.drain();
  const turns = db.tables.ops_message.filter((m) => m.kind === 'turn');
  t(`bounded: ${b.agents.length} agents × 3 rounds = ${b.agents.length * 3} turns`, turns.length === b.agents.length * 3);
  t('every turn posted in the brief thread as its agent', h.posts.filter((p) => p.threadTs === '101' && turns.some((x) => x.agent_id === p.agentId)).length >= turns.length);
  const replies = db.tables.ops_message.filter((m) => m.kind === 'reply');
  t('@Atlas routed as a job: Atlas really replies', replies.length === 1 && replies[0].agent_id === 'atlas' && h.jobs.some((j) => j.agentId === 'atlas' && j.input.action === 'ops_room_reply'));
  t('replies never chain (no @ left, no second-hop job)', !/@/.test(replies[0].text) && h.jobs.filter((j) => j.input.action === 'ops_room_reply').length === 1);
  t('blueprint compiled by Synthesizer → awaiting signature', b.status === 'blueprint_pending' && b.blueprint_version === 1 && h.jobs.some((j) => j.agentId === 'synthesizer'));
  const card = h.posts.find((p) => p.blocks);
  t('card posted in thread, owner pinged', card.agentId === 'synthesizer' && card.threadTs === '101' && card.text.includes(`<@${OWNER}>`));
  t('Notion page written', h.notion.includes('blueprint_pending') && b.notion_page_id === 'np-1');
  t('conversation persisted', db.tables.ops_message.length >= turns.length + 3);
}

console.log('— sign-off rules —');
{
  const b = db.tables.ops_brief[0];
  const r1 = await O.handleOpsAction({ actionId: 'ops_sign', value: `${b.id}:1`, userId: 'UINTRUDER', db, deps: h.deps });
  t('non-owner cannot sign', !r1.ok && b.status === 'blueprint_pending');
  const r2 = await O.handleOpsAction({ actionId: 'ops_sign', value: `${b.id}:0`, userId: OWNER, db, deps: h.deps });
  t('stale card refused', !r2.ok && r2.error === 'stale card');
  const r3 = await O.handleOpsAction({ actionId: 'ops_changes', value: `${b.id}:1`, userId: OWNER, triggerId: 'tg', db, deps: h.deps });
  t('Request changes opens a modal', r3.ok && h.modals[0].view.callback_id === 'ops_changes');
  const handled = await O.handleOpsMessage({ channel: b.channel, thread_ts: b.thread_ts, ts: '900', user: OWNER, text: 'changes: add a 2-week pilot with one clinic first' }, { db, deps: h.deps });
  t('owner "changes:" in thread → one revision round', handled && b.status === 'changes_requested' && b.revision === 1 && b.round === 4 && b.end_round === 4);
  t('old card closed', h.updates.some((u) => /Changes requested/.test(u.text)));
  const before = db.tables.ops_message.filter((m) => m.kind === 'turn').length;
  await h.drain();
  t('revision: each agent speaks once more, then blueprint v2', db.tables.ops_message.filter((m) => m.kind === 'turn').length === before + b.agents.length && b.status === 'blueprint_pending' && b.blueprint_version === 2);
}

console.log('— signed → track work → completion —');
{
  const b = db.tables.ops_brief[0];
  process.env.SLACK_TECH_CHANNEL = 'CTECH'; process.env.SLACK_MEDIA_CHANNEL = 'CMEDIA';
  const r = await O.handleOpsAction({ actionId: 'ops_sign', value: `${b.id}:2`, userId: OWNER, db, deps: h.deps });
  t('owner signs → in progress with a parent task', r.ok && b.status === 'in_progress' && b.signed_by === OWNER && Boolean(b.parent_task_id));
  const exec = h.jobs.filter((j) => j.input.action === 'ops_room_execute');
  t('one job per blueprint task, for its owner, under the parent', exec.length === 3 && exec.every((j) => j.parentTaskId === b.parent_task_id) && exec.map((j) => j.agentId).sort().join() === 'aether,nova,nova');
  t('announced in each track channel', h.posts.some((p) => p.channel === 'CTECH' && /Signed/.test(p.text)) && h.posts.some((p) => p.channel === 'CMEDIA' && /Signed/.test(p.text) && p.text.includes(`<@${OWNER}>`)));
  t('double sign is a no-op', !(await O.handleOpsAction({ actionId: 'ops_sign', value: `${b.id}:2`, userId: OWNER, db, deps: h.deps })).ok);
  await h.drain();
  t('external step (publish) goes to the approval gate, not done', h.approvals.length === 1 && h.approvals[0].approvalType === 'ops_external_action' && /LinkedIn/.test(h.approvals[0].payload.description));
  t('work posted to track channels', h.posts.some((p) => p.channel === 'CMEDIA' && /did it \(aether\)/.test(p.text) && /Needed from/.test(p.text)));
  t('all tasks done → brief completed + summary to Tosin', b.status === 'completed' && h.posts.some((p) => p.threadTs === b.thread_ts && /complete\./.test(p.text) && p.text.includes(`<@${OWNER}>`)));
  const reply = await O.onExternalActionDecision({ decision: 'approved', payload: { briefId: b.id, agentId: 'aether', description: 'Publish the launch post' } }, { db, deps: h.deps });
  t('approval decision recorded in the brief thread', /Approved/.test(reply) && h.posts.some((p) => /Approved/.test(p.text) && p.threadTs === b.thread_ts));
  const s = await O.getOpsRoomStatus({ db, now: clock });
  t('status line for briefings', /1 completed this week/.test(O.formatOpsRoomLine(s)));
}

console.log('— guardrails —');
{
  process.env.OPS_MAX_ACTIVE_BRIEFS = '1';
  const d2 = newDb(); const h2 = harness({ db: d2 });
  await O.createBrief({ text: 'First brief about a CRM rollout for a bank', db: d2, deps: h2.deps });
  const second = await O.createBrief({ text: 'Second brief about a content plan', db: d2, deps: h2.deps });
  t('active-brief cap', !second.ok && /limit 1/.test(second.error));
  delete process.env.OPS_MAX_ACTIVE_BRIEFS;

  process.env.OPS_DAILY_LLM_CALLS = '10';
  const d3 = newDb(); const h3 = harness({ db: d3 });
  d3.tables.ops_usage.push({ day: new Date(clock).toISOString().slice(0, 10), llm_calls: 10 });
  const r = await O.createBrief({ text: 'A brief when the budget is spent already', db: d3, deps: h3.deps });
  t('daily LLM budget stops new work', !r.ok && /budget/.test(r.error));
  delete process.env.OPS_DAILY_LLM_CALLS;

  const d4 = newDb(); const h4 = harness({ db: d4 });
  t('"brief:" from a non-owner is ignored', (await O.handleOpsMessage({ channel: 'COPS', ts: '5.1', user: 'UX', text: 'brief: make us famous on tiktok' }, { db: d4, deps: h4.deps })) === false);
  await O.handleOpsMessage({ channel: 'COPS', ts: '5.2', user: OWNER, text: 'brief: pitch deck for a fintech partnership' }, { db: d4, deps: h4.deps });
  const b4 = d4.tables.ops_brief[0];
  t('owner "brief:" opens a brief in his own thread', b4 && b4.thread_ts === '5.2' && h4.posts[0].threadTs === '5.2');
  await O.handleOpsMessage({ channel: 'COPS', thread_ts: '5.2', ts: '5.3', user: OWNER, text: '@Orion what do we know about their market?' }, { db: d4, deps: h4.deps });
  t("Tosin's @Orion in the thread routes a reply job", h4.jobs.some((j) => j.agentId === 'researcher' && j.input.action === 'ops_room_reply' && j.input.from === 'Tosin'));

  // stuck sweep: no progress for > OPS_STUCK_MINUTES and the last job is finished
  b4.last_activity_at = new Date(clock - 60 * 60000).toISOString();
  d4.tables.tasks.forEach((x) => { x.status = 'completed'; });
  const before = h4.jobs.length;
  const s1 = await O.sweepOpsRoom({ db: d4, deps: h4.deps });
  t('stuck brief resumed once', s1.resumed === 1 && h4.jobs.length === before + 1 && Boolean(b4.stuck_alerted_at));
  b4.last_activity_at = new Date(clock - 60 * 60000).toISOString();
  d4.tables.tasks.forEach((x) => { x.status = 'completed'; });
  const s2 = await O.sweepOpsRoom({ db: d4, deps: h4.deps });
  t('still stuck → failed + ops alert', s2.alerted === 1 && b4.status === 'failed' && /stalled/.test(h4.alerts[0]));
  const stale = await O.executeOpsJob({ agentId: b4.agents[0], payload: { action: 'ops_room_turn', briefId: b4.id, round: 1, turnIndex: 0 }, db: d4, deps: h4.deps });
  t('jobs for a closed brief do nothing', /failed/.test(stale.skipped));
}

console.log('— job runner routes ops_room_* to the ops room as that agent —');
{
  const { runClaimedJob } = await import('../jobRunner.js');
  delete process.env.OPS_ROOM_ENABLED;
  const jdb = makeFakeDb({ tasks: [{ id: 'j1', status: 'in_progress', claimed_by: 'w', agent_id: 'atlas', title: 'x', input: { action: 'ops_room_turn', briefId: 'b' }, attempts: 1 }], agents: [] });
  let executed = false;
  const r = await runClaimedJob(jdb.tables.tasks[0], { db: jdb, worker: 'w', resolveAgent: async () => ({ execute: async () => { executed = true; return {}; } }), alert: async () => {} });
  t("agent's own execute() not used; ops room answered", r.outcome === 'completed' && !executed && /off/.test(jdb.tables.tasks[0].output.skipped));
}

console.log('— boot summary + mention de-dupe —');
{
  const { opsRoomConfigSummary } = await import('./config.js');
  const { isDuplicateOfMention } = await import('../slackApprovals.js');
  const keep = { ...process.env };
  delete process.env.OPS_ROOM_ENABLED;
  t('summary says disabled when off', /^disabled/.test(opsRoomConfigSummary()));
  Object.assign(process.env, { OPS_ROOM_ENABLED: '1', SLACK_OPS_ROOM_CHANNEL: 'CROOM', SLACK_TECH_CHANNEL: 'CTECH', SLACK_BOT_TOKEN: 'xoxb-test' });
  delete process.env.SLACK_MEDIA_CHANNEL; delete process.env.NOTION_BLUEPRINTS_DB_ID;
  const line = opsRoomConfigSummary();
  t('summary names channels and fallbacks, never the token', /room CROOM/.test(line) && /technology CTECH/.test(line) && /media CROOM \(fallback — SLACK_MEDIA_CHANNEL unset\)/.test(line) && /Notion blueprints off/.test(line) && !/xoxb/.test(line));
  for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k];
  Object.assign(process.env, keep);

  const auth = { authorizations: [{ user_id: 'UBOT' }] };
  t('message tagging the bot is the app_mention duplicate', isDuplicateOfMention({ type: 'message', text: '<@UBOT> changes: x' }, auth));
  t('message tagging another person is NOT skipped', !isDuplicateOfMention({ type: 'message', text: 'changes: loop in <@UBORO>' }, auth));
  t('app_mention itself is never a duplicate', !isDuplicateOfMention({ type: 'app_mention', text: '<@UBOT> hi' }, auth));
  t('DMs are never duplicates', !isDuplicateOfMention({ type: 'message', channel_type: 'im', text: '<@UBOT> hi' }, auth));
  t('unknown bot id: any tag treated as the bot (old behaviour)', isDuplicateOfMention({ type: 'message', text: '<@UX> hi' }, {}));
}

console.log('— live-run fixes: prefixes, owners, timeline, prompt, firm context —');
{
  const { resolveOwner } = await import('./blueprint.js');
  t('bold lead-in kept ("*Free-tier path…")', O.stripSpeakerPrefix('*Free-tier path, live in two weeks.* The form', 'nova').startsWith('*Free-tier path'));
  t('"*Answer:*" lead-in kept', O.stripSpeakerPrefix('*Answer:* do not log', 'atlas') === '*Answer:* do not log');
  t("speaker's own label stripped", O.stripSpeakerPrefix('*Nova* · Automation & Technology: fields first', 'nova') === 'fields first' && O.stripSpeakerPrefix('Orion: no SKU', 'researcher') === 'no SKU');
  t('addressing a colleague is not stripped', O.stripSpeakerPrefix('Marketer — bring the ten', 'atlas') === 'Marketer — bring the ten');
  t('owner strings resolve to staff ids', resolveOwner('researcher (Orion)') === 'researcher' && resolveOwner('Marketer (Client Acquisition)') === 'marketer' && resolveOwner('Orion + Tosin') === 'researcher' && resolveOwner('Tosin') === null);
  const bp = normaliseBlueprint({
    tasks: [{ track: 'bizdev', owner: 'researcher (Orion)', title: 'Evidence note' }, { track: 'bizdev', owner: 'Marketer + Tosin', title: 'ICP gate' }],
    timeline: [{ phase: 'Week 1 — lock', duration: 'week 1', items: ['Orion: source note on competitor gap and unverified budget owner, trigger, and coach details for every single prospect we already hold in the pipeline today'] }],
  }, { tracks: ['bizdev'], title: 'x' });
  t("Orion's and the Marketer's tasks keep their owners", bp.tasks[0].owner === 'researcher' && bp.tasks[1].owner === 'marketer');
  t('timeline: no "(week 1)" echo, no mid-word cut', !/\(week 1\)/.test(bp.timeline[0]) && !/ and c;/.test(bp.timeline[0]));
  const prompt = O.turnPrompt({ title: 'T', brief_text: 'b', tracks: ['bizdev'], agents: ['atlas', 'marketer'], revision: 0, end_round: 3 }, 'atlas', 2, '[Marketer] x', 'Marketer pipeline: 2 prospects (2 drafted).');
  t('prompt carries the firm stack + live pipeline, asks for new points, not approval talk', /Aria's intake API/.test(prompt) && /Make is retired/.test(prompt) && /Marketer pipeline: 2 prospects/.test(prompt) && /Do not restate/.test(prompt) && !/need Tosin's approval/.test(prompt));
  const fdb = makeFakeDb({ marketer_prospect: [
    { company_name: 'ATLS Realtors', city: 'Lagos', sector: 'real estate', fit_score: 82, status: 'drafted' },
    { company_name: 'Gone Ltd', city: 'Lagos', sector: 'retail', fit_score: 90, status: 'lost' },
  ] });
  const ctx = await O.firmContext(fdb, { tracks: ['bizdev'] });
  t('firm context lists open prospects by fit, skips lost', /2 prospects/.test(ctx) && /ATLS Realtors \(real estate, Lagos; fit 82; drafted\)/.test(ctx) && !/Gone Ltd/.test(ctx));
  t('no pipeline context for non-bizdev briefs', (await O.firmContext(fdb, { tracks: ['media'] })) === '');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
