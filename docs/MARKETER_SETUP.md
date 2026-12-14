# Marketer v1 — setup and operation

The Marketer looks for prospects every day and drafts outreach for Tosin to approve in Slack. It only sends what he has approved, from enquiries@digitafusion.com through the Zoho Mail API, within a daily cap. It is **off** until `MARKETER_ENABLED=1`.

## 1. Connect Zoho Mail (one time, about 10 minutes)

1. **Find the data centre.** Sign in to Zoho Mail as enquiries@digitafusion.com and look at the address bar. `mail.zoho.com` → `com`, `mail.zoho.eu` → `eu`, `mail.zoho.in` → `in`, `mail.zoho.com.au` → `com.au`, `mail.zoho.jp` → `jp`, `mail.zohocloud.ca` → `ca`, `mail.zoho.sa` → `sa`, `mail.zoho.uk` → `uk`. This is `ZOHO_DATA_CENTER`.
2. **Create a Self Client.** Open the API console for that data centre, for example https://api-console.zoho.com (or `api-console.zoho.eu`, and so on), signed in as the mailbox owner. Choose **Add Client → Self Client → Create**. On the **Client Secret** tab, copy the **Client ID** (`ZOHO_CLIENT_ID`) and the **Client Secret** (`ZOHO_CLIENT_SECRET`).
3. **Generate a grant code.** On the **Generate Code** tab:
   - Scope: `ZohoMail.messages.CREATE,ZohoMail.messages.READ,ZohoMail.accounts.READ` (READ lets the backend poll the inbox in place of Make; see `docs/EMAIL_TRANSPORT.md`)
   - Time duration: 10 minutes
   - Description: `DigiFusion Marketer`

   Click **Create**, choose the enquiries@ mailbox or organisation if asked, then copy the code. It expires quickly, so do step 4 straight away.
4. **Exchange the code for a refresh token.** Run this once from any terminal, using your data centre's accounts domain:
   ```bash
   curl -s -X POST "https://accounts.zoho.com/oauth/v2/token?grant_type=authorization_code&client_id=YOUR_CLIENT_ID&client_secret=YOUR_CLIENT_SECRET&code=THE_GRANT_CODE"
   ```
   The response contains `refresh_token`. That is `ZOHO_REFRESH_TOKEN`; it does not expire unless revoked. Don't share it or commit it.
5. **Add the env vars on Render** (PathGuru-Publishers → Environment):
   ```
   ZOHO_CLIENT_ID=…
   ZOHO_CLIENT_SECRET=…
   ZOHO_REFRESH_TOKEN=…
   ZOHO_DATA_CENTER=com            # or eu, in, …
   ZOHO_FROM=enquiries@digitafusion.com
   ```
   Save. Render redeploys automatically.
6. **Get the account ID.** Signed in to the PathGuru console, open `GET /api/marketer/zoho/accounts`. It lists the mailboxes the token can see. Copy the `accountId` whose address is enquiries@digitafusion.com into `ZOHO_ACCOUNT_ID` on Render. If you prefer, run `curl -H "Authorization: Zoho-oauthtoken <access_token>" https://mail.zoho.com/api/accounts` and read `accountId`.
7. The sender turns itself on once all six variables exist. `/api/marketer/status` then shows `senderReady: true`.

## 2. Compliance settings

- `MARKETER_POSTAL_ADDRESS`: the business postal address shown in the footer. **US sends are blocked until this is set** (CAN-SPAM). Recommended for every market.
- The rules are enforced in code:
  - Only role-based addresses (info@, enquiries@ and similar) published on the company's own website are used. Named-person addresses are discarded.
  - Every email carries the sender's identity and an opt-out link, and "reply unsubscribe" also works.
  - The suppression list is checked before drafting and again before sending.
  - UK sends only go to verified limited companies or LLPs (PECR).
  - The consent basis and source page are recorded for each contact.
- This is not legal advice. The research recommended a one-time review by Nigerian counsel for NDPA.

## 2b. Sender personas and CC

- Every prospect is assigned **one** sender persona the first time it's drafted. Assignment is balanced round-robin across exactly **Fola Haastrup**, **Laural Peterside** and **Femi Philips**, and is stored in `marketer_prospect.sender_persona`. The same persona signs every message to that prospect: the first touch, the booking follow-up and reply drafts.
- The signature is `<Name>, Digital Fusion Labs`, with no other title.
- The From address stays `ZOHO_FROM` (enquiries@digitafusion.com). Zoho's send API can't set a per-message display name: `fromAddress` must be the mailbox address, and the display name is a mailbox-level setting. So the persona appears in the signature only. To keep the From line neutral, set the mailbox's display name in Zoho Mail (Settings → Mail accounts → enquiries@ → Display name) to something like **Digital Fusion Labs**.
- Every outreach send **CCs boroji.hopewell@digitafusion.com** (Zoho `ccAddress`). Override with `MARKETER_CC=someone@digitafusion.com`, or set `MARKETER_CC=none` to turn the CC off.
- The Slack approval card shows **Signed by** (the persona) and **CC** for every draft.
- Drafts written before personas existed are re-signed with the prospect's persona when Tosin approves them and again at send time.
- Reply drafts for marketer prospects (booking follow-ups and answers to questions) use the persona signature. With `EMAIL_TRANSPORT=zoho` (the default once Zoho is configured) they are sent by the backend through Zoho and CC Boroji too; see `docs/EMAIL_TRANSPORT.md`.

## 3. Turn it on

Set `MARKETER_ENABLED=1` on Render. After that:

- **Daily run:** 05:00 UTC (06:00 Lagos), on the job bus. It runs up to 4 Tavily searches (budget 8 credits a day), dedupes by domain, finds the public contact, qualifies the company against the ICP, and drafts outreach. Each draft becomes a Slack approval card, labelled "Outreach email".
- **Sender:** every 10 minutes, Monday to Friday. NG and UK sends go out 08:00–16:00 UTC; US sends go out about 9:00–16:00 ET. Sending is capped at 10 a day for the 14 days after go-live, then 20 a day, with at most one email per recipient per 24 hours.
- **Replies:** handled automatically.
  - Opt-outs and declines are suppressed, with no reply drafted.
  - Positive replies create a lead and a Nova diagnostic-prep job, and draft a booking follow-up for approval.
  - Questions get a normal grounded reply draft.
- **Briefings:** the morning and evening briefings end with a "📈 Marketer:" line showing verified counts.

## 4. Follow-ups, import, bounces, batch approval (migration 0053)

Apply `supabase/0053_marketer_followups.sql` first, then deploy. Until it is applied the new paths skip themselves and first-touch sending is unaffected.

**Follow-up sequence.** After a first touch, the Marketer drafts follow-ups on **day 3, 7 and 14**. The first touch is the Marketer's own send, or the date of a proposal you sent by hand and logged through the import. Every follow-up:

- is drafted by the Marketer and goes to the same Slack approval gate (card label "Follow-up email"). Nothing sends unapproved;
- replies **in the original thread** (same sender mailbox, same persona signature) with Boroji on CC. If the original message id is not on file, or Zoho can't reply to it, it goes as a new "Re: …" message;
- counts toward the **daily cap**, the one-per-recipient-per-24h rule, the send windows and the suppression re-check, exactly like a first touch. Follow-ups go out before new first touches;
- is **skipped, never sent late**: if a step was missed, only the latest due step is drafted, and a step overdue by more than 21 days is dropped.

The sequence **stops** on a reply (an out-of-office auto-reply does not count), a decline, an unsubscribe, a hard bounce, a diagnostic booking (matched by email or domain in `intake_submission.booked_at`), or marking the prospect won/lost. Stopping also cancels waiting follow-up drafts and their Slack cards.

**Auto-send flag (default OFF).** `sequence.auto_send_followups` in `marketer_config` (or `MARKETER_FOLLOWUP_AUTOSEND=1`) skips the approval card and queues follow-ups straight to the sender. Leave it off until you trust the drafts.

**Campaigns (schools).** `marketer_config` key `campaigns` holds per-sector send policy. The default `schools` campaign (prospects whose sector contains "school") sends at most **10 a day, Monday to Thursday, 9:00–11:00 Lagos time**, for first touches and follow-ups alike, inside the global cap. Edit the row to change it; `MARKETER_CAMPAIGNS=off` disables all campaign limits.

**Import and manual proposal logging.** `POST /api/marketer/import` (CSV text or JSON rows; columns `org, contact_name, email, sector, source`, optional `sent_at, mailbox, website, city, market, sender, subject, message_id, notes`). **Dry run by default**: add `"dryRun": false` to write. A row with `sent_at` is a proposal you sent by hand: it is logged as sent, and follow-ups count from that date. A row without one becomes a qualified prospect and gets a normal first-touch draft. `POST /api/marketer/proposals` is the same but requires a date on every row. Duplicates are caught by domain and by email, within the file and against existing prospects; suppressed addresses are never imported; a prospect that already replied is never re-enrolled; an existing prospect with a pending first-touch card is linked to the hand-sent date and the card is cancelled. CLI: `node scripts/import-prospects.mjs file.csv --proposals [--apply]`.

**Reading the Sent folder.** `GET /api/marketer/zoho/sent?limit=100&keyword=proposal|school&since=2026-11-01` lists the mailbox's Sent folder (read-only) already shaped as import rows. Review them, then POST to `/api/marketer/proposals`. It needs the Zoho scope `ZohoMail.messages.READ`, plus `ZohoMail.folders.READ` unless you set `ZOHO_SENT_FOLDER_ID`.

**Bounces.** The inbox poll recognises delivery-failure notices before classification (no LLM call). A **hard** bounce (5.1.x / 5.4.x, user unknown, host not found) suppresses the address, marks the prospect lost ("bounced") and stops its sequence. Soft bounces (mailbox full, temporary), delays and blocks (spam/policy: our reputation, not their address) change nothing and are recorded on the inbound message. `POST /api/marketer/bounces/scan {"days":60,"apply":false}` previews the catch-up over mail already stored; run it with `"apply": true` once after deploy.

**Batch approval.** After the daily run, when two or more Marketer drafts (first touches and follow-ups) are waiting, one Slack summary card is posted with a single **Approve all N** button. The button carries the exact approval ids shown, so a draft that arrives later is never swept in; each is approved through the normal path. If `SLACK_OWNER_USER_ID` is set, only that user can press it. Reject and Edit stay on the individual cards. API fallback: `POST /api/marketer/approvals/batch {"ids":[…]}`, or `{"postCard":true}` to post the card now.

New operator routes: `POST /api/marketer/import`, `POST /api/marketer/proposals`, `GET /api/marketer/sequence`, `POST /api/marketer/followups/run`, `POST /api/marketer/bounces/scan`, `POST /api/marketer/approvals/batch`, `GET /api/marketer/zoho/sent`.

## Optional knobs

| Env var | Default | Effect |
| --- | --- | --- |
| `MARKETER_DAILY_CAP` | ramp 10 → 20 | Fixed daily cap (hard ceiling 50) |
| `MARKETER_TAVILY_DAILY_CREDITS` | 8 | Tavily searches per day |
| `MARKETER_RUN_UTC_HOUR` | 5 | Hour of the daily run |
| `MARKETER_DIAGNOSTIC_URL` | https://www.digitafusion.com/diagnostic | Link in first-touch emails |
| `MARKETER_BOOKING_URL` | /agency/booking/start/ai-automation | Link in booking follow-ups |
| `MARKETER_UNSUBSCRIBE_SECRET` | falls back to CRON_SECRET | HMAC key for opt-out links |
| `MARKETER_CC` | boroji.hopewell@digitafusion.com | CC on every outreach send (`none` turns it off) |
| `MARKETER_FOLLOWUP_AUTOSEND` | off | `1` queues follow-ups without an approval card (default: every follow-up needs approval) |
| `MARKETER_CAMPAIGNS` | on | `off` disables per-sector campaign limits (schools: 10/day, Mon–Thu, 9–11 Lagos) |
| `ZOHO_SENT_FOLDER_ID` | looked up | Skips the folder lookup when reading the Sent folder |

The ICP and limits are stored in `public.marketer_config` (keys `icp` and `limits`), so you can edit them without a deploy.

## Operator routes (console session)

- `GET /api/marketer/status`, `GET /api/marketer/prospects?status=drafted`
- `POST /api/marketer/run`: run now, which still needs `MARKETER_ENABLED=1`
- `POST /api/marketer/prospects/:id/outcome {"outcome":"won"|"lost","note":"…"}`: a won prospect creates delivery handoff jobs for Nova (AVE phase 1) and Atlas (account plan)
- `POST /api/marketer/suppress {"value":"name@x.com" | "x.com"}`
- Follow-ups, import, bounces, batch approval: see section 4
- Cron, CRON_SECRET only: `GET /api/cron/marketer-run`, `GET /api/cron/marketer-send`
