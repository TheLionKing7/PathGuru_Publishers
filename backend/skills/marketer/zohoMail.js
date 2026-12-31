/**
 * Zoho Mail API sender (OAuth 2.0 refresh-token flow)
 * ===================================================
 * Sends Marketer outreach from ZOHO_FROM (enquiries@digitafusion.com) through
 * the Zoho Mail REST API. Stays DISABLED until every required env var exists:
 *
 *   ZOHO_CLIENT_ID       Self Client → Client Secret tab
 *   ZOHO_CLIENT_SECRET   Self Client → Client Secret tab
 *   ZOHO_REFRESH_TOKEN   from exchanging a Self Client grant code
 *                        (scopes: ZohoMail.messages.CREATE,ZohoMail.accounts.READ — plus
 *                        ZohoMail.messages.READ for the inbox poller, see EMAIL_TRANSPORT.md)
 *   ZOHO_ACCOUNT_ID      numeric Zoho Mail accountId (GET /api/marketer/zoho/accounts)
 *   ZOHO_FROM            enquiries@digitafusion.com
 *   ZOHO_DATA_CENTER     com | eu | in | com.au | jp | ca | sa | uk  (default com)
 *
 * Access tokens last 1 h; we cache one in memory and refresh 60 s early.
 * Nothing here decides WHETHER to send — that is the Marketer's job (approval,
 * suppression, daily cap). This module only knows HOW.
 */

const DC_DOMAINS = {
  com: 'zoho.com', us: 'zoho.com', eu: 'zoho.eu', in: 'zoho.in', 'com.au': 'zoho.com.au', au: 'zoho.com.au',
  jp: 'zoho.jp', ca: 'zohocloud.ca', sa: 'zoho.sa', uk: 'zoho.uk', cn: 'zoho.com.cn', 'com.cn': 'zoho.com.cn',
};

function env(k) { return String(process.env[k] || '').trim(); }

export const ZOHO_REQUIRED_VARS = ['ZOHO_CLIENT_ID', 'ZOHO_CLIENT_SECRET', 'ZOHO_REFRESH_TOKEN', 'ZOHO_ACCOUNT_ID', 'ZOHO_FROM'];

export function zohoMissingVars({ requireAccount = true } = {}) {
  return ZOHO_REQUIRED_VARS.filter((k) => (requireAccount || k !== 'ZOHO_ACCOUNT_ID') && !env(k));
}

export function isZohoConfigured() {
  return zohoMissingVars().length === 0;
}

export function zohoDomain(dc = env('ZOHO_DATA_CENTER') || 'com') {
  const key = dc.toLowerCase().replace(/^\./, '');
  if (DC_DOMAINS[key]) return DC_DOMAINS[key];
  if (/^zoho(cloud)?\.[a-z.]+$/.test(key)) return key;  // allow "zoho.eu" verbatim
  throw new Error(`Unknown ZOHO_DATA_CENTER "${dc}" — use com, eu, in, com.au, jp, ca, sa or uk`);
}

let _token = null; // { value, expiresAt }

export function _resetZohoToken() { _token = null; }

async function getAccessToken({ fetchImpl = fetch, now = Date.now() } = {}) {
  if (_token && _token.expiresAt - 60_000 > now) return _token.value;
  const missing = zohoMissingVars({ requireAccount: false });
  if (missing.length) throw new Error(`Zoho not configured: ${missing.join(', ')} unset`);
  const qs = new URLSearchParams({
    refresh_token: env('ZOHO_REFRESH_TOKEN'),
    client_id:     env('ZOHO_CLIENT_ID'),
    client_secret: env('ZOHO_CLIENT_SECRET'),
    grant_type:    'refresh_token',
  });
  const res = await fetchImpl(`https://accounts.${zohoDomain()}/oauth/v2/token?${qs}`, {
    method: 'POST', signal: AbortSignal.timeout(15_000),
  });
  let raw = '';
  let body = {};
  if (typeof res.text === 'function') {
    raw = await res.text().catch(() => '');
    try { body = JSON.parse(raw); } catch { body = {}; }
  } else {
    body = await res.json().catch(() => ({}));
  }
  if (!res.ok || !body.access_token) {
    // Never echo the request (it carries the secret). Zoho's error code, or the
    // start of its non-JSON reply (e.g. a rate-limit page), says why.
    const why = [body.error, body.error_description].filter(Boolean).join(' — ')
      || raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160)
      || 'no access_token';
    throw new Error(`Zoho token refresh failed (${res.status}): ${why}`);
  }
  _token = { value: body.access_token, expiresAt: now + (Number(body.expires_in) || 3600) * 1000 };
  return _token.value;
}

function mailBase() { return `https://mail.${zohoDomain()}/api`; }

/** List the mailboxes this token can see — how Tosin finds ZOHO_ACCOUNT_ID. */
export async function listZohoAccounts({ fetchImpl = fetch } = {}) {
  const token = await getAccessToken({ fetchImpl });
  const res = await fetchImpl(`${mailBase()}/accounts`, {
    headers: { Authorization: `Zoho-oauthtoken ${token}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Zoho accounts lookup failed (${res.status})`);
  return (body.data || []).map((a) => ({
    accountId:   String(a.accountId ?? ''),
    displayName: a.displayName || a.accountDisplayName || null,
    primaryEmail: a.primaryEmailAddress || a.incomingUserName || null,
    sendAddresses: (a.sendMailDetails || []).map((s) => s.fromAddress).filter(Boolean),
  }));
}

/** Shared JSON call against the mail API. Never throws for HTTP errors. */
async function zohoCall(pathAndQuery, { method = 'GET', body, fetchImpl = fetch, timeoutMs = 20_000 } = {}) {
  let token;
  try { token = await getAccessToken({ fetchImpl }); }
  catch (e) { return { ok: false, status: 0, error: e.message }; }
  try {
    const res = await fetchImpl(`${mailBase()}${pathAndQuery}`, {
      method,
      headers: { Authorization: `Zoho-oauthtoken ${token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = await res.json().catch(() => ({}));
    if (res.status === 401) _token = null;
    if (!res.ok || (json.status && Number(json.status.code) >= 400)) {
      const status = res.ok ? Number(json.status.code) : res.status;
      const code = json.data?.errorCode || json.status?.description || 'error';
      return { ok: false, status, rateLimited: status === 429, errorCode: json.data?.errorCode || null, error: `Zoho ${method} failed (${status}): ${code}` };
    }
    return { ok: true, status: res.status, data: json.data };
  } catch (e) {
    return { ok: false, status: 0, error: `Zoho ${method} error: ${e.message}` };
  }
}

function accountPath() { return `/accounts/${encodeURIComponent(env('ZOHO_ACCOUNT_ID'))}`; }

/** True when a Zoho failure means "the refresh token lacks this scope". */
export function isScopeError(r) {
  return Boolean(r && !r.ok && (/OAUTHSCOPE|SCOPE/i.test(String(r.errorCode || r.error || '')) || r.status === 403));
}

/**
 * Reply to a message in the mailbox (keeps the thread: In-Reply-To/References are
 * set by Zoho). Needs only ZohoMail.messages.CREATE. Same return shape as send.
 */
export async function replyZohoMail({ messageId, to, cc = null, subject, html, fetchImpl = fetch }) {
  if (!isZohoConfigured()) return { ok: false, disabled: true, error: `Zoho not configured: ${zohoMissingVars().join(', ')} unset` };
  const r = await zohoCall(`${accountPath()}/messages/${encodeURIComponent(String(messageId))}`, {
    method: 'POST', fetchImpl,
    body: { fromAddress: env('ZOHO_FROM'), toAddress: to, ...(cc ? { ccAddress: cc } : {}), subject, content: html, mailFormat: 'html', askReceipt: 'no', action: 'reply' },
  });
  if (!r.ok) return r;
  return { ok: true, messageId: r.data?.messageId ? String(r.data.messageId) : null };
}

/** Newest-first inbox listing (ZohoMail.messages.READ). folderId optional. */
export async function listZohoMessages({ limit = 50, start = 1, folderId = env('ZOHO_INBOX_FOLDER_ID') || null, fetchImpl = fetch } = {}) {
  if (!isZohoConfigured()) return { ok: false, disabled: true, error: 'Zoho not configured' };
  const qs = new URLSearchParams({ limit: String(Math.min(200, Math.max(1, limit))), sortBy: 'date', sortorder: 'false', includeto: 'true' });
  if (start > 1) qs.set('start', String(start));
  if (folderId) qs.set('folderId', String(folderId));
  const r = await zohoCall(`${accountPath()}/messages/view?${qs}`, { fetchImpl });
  if (!r.ok) return r;
  return { ok: true, messages: Array.isArray(r.data) ? r.data : [] };
}

/** Folder list (ZohoMail.folders.READ). Used only to find the Sent folder id. */
export async function listZohoFolders({ fetchImpl = fetch } = {}) {
  if (!isZohoConfigured()) return { ok: false, disabled: true, error: 'Zoho not configured' };
  const r = await zohoCall(`${accountPath()}/folders`, { fetchImpl });
  if (!r.ok) return r;
  return { ok: true, folders: Array.isArray(r.data) ? r.data : [] };
}

/**
 * READ-ONLY listing of the Sent folder (messages the mailbox sent, newest first).
 * The folder id comes from ZOHO_SENT_FOLDER_ID, an explicit folderId, or the
 * folder list (needs the ZohoMail.folders.READ scope). Nothing is modified.
 */
export async function readZohoSent({ limit = 100, start = 1, folderId = env('ZOHO_SENT_FOLDER_ID') || null, fetchImpl = fetch } = {}) {
  let id = folderId;
  if (!id) {
    const f = await listZohoFolders({ fetchImpl });
    if (!f.ok) {
      const scope = isScopeError(f);
      return { ...f, hint: scope ? 'The refresh token lacks ZohoMail.folders.READ. Add that scope, or set ZOHO_SENT_FOLDER_ID (or pass ?folderId=) to skip the folder lookup.' : undefined };
    }
    const sent = f.folders.find((x) => String(x.folderType || '').toLowerCase() === 'sent') || f.folders.find((x) => /^sent/i.test(String(x.folderName || '')));
    if (!sent) return { ok: false, error: 'No Sent folder found in the folder list' };
    id = String(sent.folderId);
  }
  const m = await listZohoMessages({ limit, start, folderId: id, fetchImpl });
  if (!m.ok) return { ...m, hint: isScopeError(m) ? 'The refresh token lacks ZohoMail.messages.READ.' : undefined };
  return { ok: true, folderId: id, messages: m.messages };
}

/** Full HTML body of one message (ZohoMail.messages.READ). */
export async function getZohoMessageContent({ folderId, messageId, fetchImpl = fetch }) {
  const r = await zohoCall(`${accountPath()}/folders/${encodeURIComponent(String(folderId))}/messages/${encodeURIComponent(String(messageId))}/content`, { fetchImpl });
  if (!r.ok) return r;
  return { ok: true, content: String(r.data?.content || '') };
}

/**
 * Send one email. Returns { ok, messageId } or { ok:false, status, error, rateLimited }.
 * Never throws for HTTP errors (the caller decides retry vs park).
 */
export async function sendZohoMail({ to, cc = null, subject, html, fetchImpl = fetch }) {
  if (!isZohoConfigured()) return { ok: false, disabled: true, error: `Zoho not configured: ${zohoMissingVars().join(', ')} unset` };
  let token;
  try { token = await getAccessToken({ fetchImpl }); }
  catch (e) { return { ok: false, status: 0, error: e.message }; }
  try {
    const res = await fetchImpl(`${mailBase()}/accounts/${encodeURIComponent(env('ZOHO_ACCOUNT_ID'))}/messages`, {
      method: 'POST',
      headers: { Authorization: `Zoho-oauthtoken ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ fromAddress: env('ZOHO_FROM'), toAddress: to, ...(cc ? { ccAddress: cc } : {}), subject, content: html, mailFormat: 'html', askReceipt: 'no' }),
      signal: AbortSignal.timeout(20_000),
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) _token = null; // force a refresh next time
    if (!res.ok || (body.status && Number(body.status.code) >= 400)) {
      const status = res.ok ? Number(body.status.code) : res.status;
      return { ok: false, status, rateLimited: status === 429, error: `Zoho send failed (${status}): ${body.status?.description || body.data?.errorCode || 'error'}` };
    }
    return { ok: true, messageId: body.data?.messageId ? String(body.data.messageId) : null };
  } catch (e) {
    return { ok: false, status: 0, error: `Zoho send error: ${e.message}` };
  }
}
