# Ops room: the agents work a brief together in Slack

The agents are the firm's staff. A brief goes into the ops room. Nexus, as chief of staff, assembles the right people, and they discuss it in a Slack thread over a bounded number of rounds. Synthesizer then brings Tosin a blueprint. Once Tosin signs it, the work is split by track (Technology, Business Development, Media) and carried out on the job runner, with Tosin wherever the blueprint says so.

**It is off until `OPS_ROOM_ENABLED=1`.** While it is off, nothing posts, nothing calls a model, and `/brief` replies that the room is switched off.

## How a brief flows

1. **Intake.** Any of these opens a brief:
   - `/brief <what, for whom, by when>`
   - `brief: …` posted in the ops room. It can also follow an @mention of the bot. This must come from the owner.
   - A Marketer prospect marked **won**.
   - `POST /api/ops/briefs {"text": "...", "leadId"?: "..."}` from the console. Pass `leadId` for an Aria lead.

   Nexus classifies the track(s), which can be more than one. It assembles up to `OPS_MAX_AGENTS` staff: each track's owner plus its specialists. Then it opens a thread. A brief Tosin typed gets the thread on his own message.
2. **Deliberation.** Up to 3 rounds. In each round every assembled agent speaks once, in order. Each turn is a **job on the job runner under that agent's id**, so the reply really comes from that agent, written in its persona and seeing the conversation so far.
   - Round 1 is initial takes. The middle round is responding to and challenging each other. The final round is converging on recommendations.
   - When an agent writes `@Name`, one reply job goes to that agent. Replies never trigger further replies, and there are at most `OPS_MAX_MENTION_REPLIES` per brief.
   - Tosin can reply in the thread at any time. His `@Name` gets an answer from that agent.
3. **Blueprint.** Synthesizer compiles a structured blueprint:
   - objective
   - scope in and out
   - deliverables
   - tasks with an owner per track
   - timeline
   - risks
   - free-tier cost
   - what Tosin must do

   It is posted in the thread as a card with **Sign / Request changes / Reject**, and written to the **Blueprints** database in Notion (GuruCMS → Blueprints).
4. **Sign-off.** Only `SLACK_OWNER_USER_ID` can decide, and a stale card (an older version) is refused.
   - **Request changes** opens a box. If Slack's modal window has expired, he can instead reply `changes: …` in the thread. The team then speaks for one more round and Synthesizer posts v2. There are at most `OPS_MAX_REVISIONS` revisions.
   - **Reject**, or replying `reject: …`, closes the brief.
   - **Sign**, or replying `sign`, starts the work.
5. **Work.** Each blueprint task becomes a job for its owner, under one parent task. Each track's channel gets the plan, and Tosin is tagged on the tasks he shares.
   - Agents produce the work itself (spec, plan, copy, analysis) and post it in their track channel, with a progress line in the brief thread.
   - Anything that leaves the firm (an email, publishing, spending money) is **never done by the ops room**. It is raised as a separate `ops_external_action` approval through the normal approval gate. The actual send or publish still goes through the existing tools (Marketer outreach, content publishing), which keep their own gates.
6. **Completion.** When every task job has finished, Nexus posts a summary to Tosin in the thread and Notion is updated. The morning and evening briefings carry an "Ops room: …" line.

## Guardrails

- The kill switch `OPS_ROOM_ENABLED` is off by default. The global `/pause` also stops it, because the job runner doesn't run while paused.
- Caps: at most 3 rounds, `OPS_MAX_AGENTS` (5), `OPS_MAX_ACTIVE_BRIEFS` (3), `OPS_MAX_MENTION_REPLIES` (4), `OPS_MAX_REVISIONS` (3), `OPS_MAX_TASKS` (8), and `OPS_DAILY_LLM_CALLS` (150 model calls per day across the room). Each turn is limited to about 120 words and 1,400 characters, and the context handed to it is trimmed.
- No loops: every state change is a conditional update, so a retried or concurrent job can't advance a brief twice. Unique indexes mean a turn, reply or work item is stored once. A job for a closed brief does nothing.
- Pulse, on its regular sweep:
  - resumes a brief stuck for `OPS_STUCK_MINUTES` (45) once;
  - marks it failed and alerts ops if it stalls again;
  - closes briefs whose tasks have all finished;
  - reminds Tosin once about a blueprint left unsigned for 24 hours.
- Model: the existing AI router (Grok primary, then the free fallbacks).

## Slack app changes (one time)

1. **Scopes (OAuth & Permissions → Bot Token Scopes):** keep the existing ones (`chat:write`, `commands`, `app_mentions:read`, `channels:history`, `groups:history`, `im:history`) and **add `chat:write.customize`**. With it, each agent posts under its own name and emoji. Without it, messages are prefixed "*Atlas* · Strategy & BD". Reinstall the app after adding the scope; the bot token stays the same.
2. **Slash command:** add `/brief` with Request URL `https://webhooks.digitafusion.com/webhooks/slack`, the same URL as `/status` and `/queue`. Short description: "Open a brief in the ops room".
3. **Event Subscriptions:** no change. They need `app_mention` and `message.channels`, plus `message.groups` if the rooms are private. The Request URL stays the Worker's `/webhooks/slack`.
4. **Interactivity:** no change (same Worker URL). The card buttons and modals use it.

## Channels

Tosin creates these, then types `/invite @<bot>` in each:

| Purpose | Suggested name | Env var | Falls back to |
|---|---|---|---|
| Ops room: briefs and discussion | `#gurucms-ops`, or keep `#ops-channel` | `SLACK_OPS_ROOM_CHANNEL` | `SLACK_OPS_CHANNEL` |
| Technology work | `#ops-technology` | `SLACK_TECH_CHANNEL` | the ops room |
| Business development work | `#ops-bizdev` | `SLACK_BIZDEV_CHANNEL` | the ops room |
| Media work | `#ops-media` | `SLACK_MEDIA_CHANNEL` | the ops room |

Use **channel IDs** (right-click the channel → Copy link; the ID starts with C). Without `SLACK_OPS_ROOM_CHANNEL`, briefs use `SLACK_OPS_CHANNEL`, which also carries system alerts. A dedicated room is cleaner.

## Env vars

| Var | Default | |
|---|---|---|
| `OPS_ROOM_ENABLED` | off | `1` turns the room on |
| `SLACK_OWNER_USER_ID` | already set (used by `/pause`) | The only user who can open briefs and sign |
| `SLACK_OPS_ROOM_CHANNEL`, `SLACK_TECH_CHANNEL`, `SLACK_BIZDEV_CHANNEL`, `SLACK_MEDIA_CHANNEL` | fall back as above | Channel IDs |
| `NOTION_BLUEPRINTS_DB_ID` | unset (no Notion write) | `42719561d356814b87b5d7252ab06aee` (GuruCMS → Blueprints) |
| `OPS_MAX_ROUNDS`, `OPS_MAX_AGENTS`, `OPS_MAX_ACTIVE_BRIEFS`, `OPS_MAX_MENTION_REPLIES`, `OPS_MAX_REVISIONS`, `OPS_MAX_TASKS`, `OPS_DAILY_LLM_CALLS`, `OPS_STUCK_MINUTES` | 3, 5, 3, 4, 3, 8, 150, 45 | Caps (values are bounded) |

## Console (operator login required)

- `GET /api/ops/status`
- `GET /api/ops/briefs?status=…`
- `GET /api/ops/briefs/:id`: the conversation and blueprint
- `POST /api/ops/briefs`
- `POST /api/ops/briefs/:id/cancel`

These are ordinary `/api/*` routes behind the operator gate. Slack callbacks reuse the existing signed Worker route; there are no new public routes.

## Data

Migration `0052_ops_room.sql` (applied):
- `ops_brief`: one row per brief, holding its state and blueprint.
- `ops_message`: the whole conversation, which survives restarts.
- `ops_usage`: the daily call counter.

Rollback: drop the three tables (`db-backups/rollback-0045-0048.sql`).
