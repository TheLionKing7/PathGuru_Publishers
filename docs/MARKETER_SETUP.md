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

The ICP and limits are stored in `public.marketer_config` (keys `icp` and `limits`), so you can edit them without a deploy.

## Operator routes (console session)

- `GET /api/marketer/status`, `GET /api/marketer/prospects?status=drafted`
- `POST /api/marketer/run`: run now, which still needs `MARKETER_ENABLED=1`
- `POST /api/marketer/prospects/:id/outcome {"outcome":"won"|"lost","note":"…"}`: a won prospect creates delivery handoff jobs for Nova (AVE phase 1) and Atlas (account plan)
- `POST /api/marketer/suppress {"value":"name@x.com" | "x.com"}`
- Cron, CRON_SECRET only: `GET /api/cron/marketer-run`, `GET /api/cron/marketer-send`
