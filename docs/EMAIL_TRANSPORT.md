# Email transport: Zoho Mail API in place of Make.com

Until this change, Make.com did two jobs for the enquiries@digitafusion.com mailbox. The backend now does both itself.

| Make job | What it did | Now |
|---|---|---|
| **Scenario A: inbound** | Watched the Zoho mailbox and POSTed each new email (`messageId, threadId, from, to, subject, body, receivedAt`) to the Worker at `/webhooks/inbound-email`. The Worker queued it as `webhook_queue` kind `inbound_email`, and the backend classified it, drafted a reply and raised the Slack approval. | The backend polls the inbox through the Zoho Mail API every 2 minutes and on each Worker drain. It queues the **same** row with the same dedupe key (the Zoho `messageId`), so everything downstream is unchanged. It fetches the full message body; Make sent only Zoho's ~200-character summary. |
| **Scenario B: outbound** | Polled `GET /api/outbound/approved`, sent each approved reply, then confirmed via `POST /api/outbound/:id/sent` or the Worker's `/webhooks/outbound-sent`. | The backend claims approved drafts with the same `listApprovedDrafts()` (pause flag, atomic claim, 3-attempt limit, rate cap) and sends each one as a **threaded Zoho reply** from `ZOHO_FROM`, **CC'ing Boroji**. |

Nothing about approval changes. Only drafts Tosin approved, in Slack or the console, are ever sent.

## Behaviour

- **CC:** every reply CCs `MARKETER_CC` (default `boroji.hopewell@digitafusion.com`), except a reply addressed to Boroji himself. `MARKETER_CC=none` turns CC off everywhere.
- **Signature:** when the recipient is a Marketer prospect we have already written to (same address or domain), the reply is re-signed `<Persona>, Digital Fusion Labs` with that prospect's persona. Other replies keep the signature on the approved draft.
- **Retries:** a transient failure (network, 401, 408, 429, 5xx) is retried after 10 minutes, then 20 minutes. The third failure, or any permanent error (another 4xx), sets the row to `send_failed` and posts a **dead-letter alert** to `SLACK_OPS_CHANNEL`. To retry by hand, fix the cause and set the row back to `status='approved', send_attempts=0`.
- **Rate cap:** at most one *reply* per recipient per 24 hours, as before. A cold Marketer email no longer counts against it, so a prospect's booking follow-up can go out the same day as the outreach.
- **Suppression:** a recipient on `marketer_suppression` is never mailed. The draft is set to `send_blocked` and ops get an alert.
- **Zoho limits:** the Zoho API allows 30 calls per minute. The poller runs at most every 90 seconds and fetches at most 10 new message bodies per poll; any extra wait for the next poll.
- **Make cannot double-send:** with `EMAIL_TRANSPORT=zoho`, `GET /api/outbound/approved` returns `{"drafts":[],"transport":"zoho"}`.
- **Make and the poller can overlap:** both write `webhook_queue (kind='inbound_email', dedupe_key=<messageId>)`, which has a unique index, so a message is processed once.

## Flags (all optional)

| Var | Default | Meaning |
|---|---|---|
| `EMAIL_TRANSPORT` | `zoho` when all Zoho vars are set, else `make` | Who sends approved replies |
| `EMAIL_INBOUND` | same as `EMAIL_TRANSPORT` | Who feeds the inbox: the `zoho` poller or `make` |
| `ZOHO_INBOX_FOLDER_ID` | unset (Zoho's default listing, sent mail excluded) | Restrict the poll to one folder |
| `MARKETER_CC` | `boroji.hopewell@digitafusion.com` | CC on outreach and replies (`none` turns it off) |

To fall back to Make, set `EMAIL_TRANSPORT=make` on Render. That restores the old behaviour for both directions.

Check status at `GET /api/email/transport` (operator). It shows the transport, the inbound source, the CC, and the poller's last run, last error and cursor. `GET /api/cron/mail-tick` (cron auth) runs one tick.

## One-time: add the READ scope to the Zoho token

Sending needs only `ZohoMail.messages.CREATE`, which the token already has. **Polling the inbox needs `ZohoMail.messages.READ`.** Until the token has it, the poller fails softly: it posts one Slack notice a day, and Make keeps feeding inbound mail.

1. Open the Zoho API console for your data centre (https://api-console.zoho.com, or `.eu`, `.in`, and so on), signed in as the enquiries@ mailbox owner. Open the existing **Self Client**.
2. Go to **Generate Code**. Scope: `ZohoMail.messages.CREATE,ZohoMail.messages.READ,ZohoMail.accounts.READ`. Time duration: 10 minutes. Description: `DigiFusion mail`. Click **Create**, choose the enquiries@ account if asked, and copy the code.
3. Within 10 minutes, exchange the code (use your data centre's accounts domain):
   ```bash
   curl -s -X POST "https://accounts.zoho.com/oauth/v2/token?grant_type=authorization_code&client_id=YOUR_CLIENT_ID&client_secret=YOUR_CLIENT_SECRET&code=THE_GRANT_CODE"
   ```
4. Copy the `refresh_token` from the response into **`ZOHO_REFRESH_TOKEN`** on Render, replacing the old value, then save. Render redeploys. No other variable changes.
5. Within about 5 minutes, `GET /api/email/transport` should show `poll.lastError: null` and a recent `lastPolledAt`. A new test email to enquiries@ should then appear as an approval card.

## Switching Make off

1. **Scenario B (outbound sender):** switch it off as soon as this is merged and deployed. It has no work to do in zoho mode. Since August it has confirmed one send.
2. **Scenario A (inbound watcher):** switch it off after the READ-scope token is in place and `/api/email/transport` shows a clean poll.
3. The Worker routes `/webhooks/inbound-email` and `/webhooks/outbound-sent`, the `MAKE_WEBHOOK_TOKEN` and `MAKE_OUTBOUND_TOKEN` secrets, and `/api/outbound/*` stay in place as the fallback for `EMAIL_TRANSPORT=make`. They can be removed in a later cleanup.
