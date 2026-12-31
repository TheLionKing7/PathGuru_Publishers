/**
 * Marketer compliance rules (Nigeria NDPA, UK PECR, US CAN-SPAM) — not legal advice.
 * ==================================================================================
 *  - Contact ONLY role-based business addresses published on the company's own
 *    public pages (info@, enquiries@ …). Named-person addresses are discarded,
 *    so no personal data beyond public business info is ever stored.
 *  - Record a consent/lawful basis + the source page for every contact.
 *  - Every email: identified sender, physical/business identity, working opt-out.
 *  - Suppression list (email or whole domain) is checked before drafting AND
 *    again immediately before sending.
 *  - US sends need a postal address in the footer (CAN-SPAM): blocked until
 *    MARKETER_POSTAL_ADDRESS is set. UK sends only to limited companies/LLPs
 *    (PECR corporate subscribers): the qualifier must find the legal form.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { REPLY_SIGNATURE } from '../emailReplyDraft.js';

export const ROLE_LOCAL_PARTS = [
  'info', 'enquiries', 'enquiry', 'inquiries', 'inquiry', 'hello', 'contact', 'contactus', 'sales',
  'admin', 'office', 'admissions', 'bookings', 'booking', 'reservations', 'frontdesk', 'reception',
  'customercare', 'customerservice', 'care', 'support', 'business', 'partnerships', 'general', 'mail',
];

// Never contact these, even if published (bounce sinks, legal, abuse, careers).
const NEVER_LOCAL = /^(no-?reply|do-?not-?reply|abuse|postmaster|hostmaster|webmaster|privacy|legal|dpo|careers|jobs|hr|recruitment|security|billing|accounts|invoice|press|media)$/;

const FREEMAIL = /(^|\.)(gmail|yahoo|ymail|hotmail|outlook|live|aol|icloud|proton|protonmail|gmx|zoho|mail|yandex)\.[a-z.]+$/;

/** True for consumer mailbox domains (gmail.com, yahoo.co.uk …). */
export function isFreemail(domain) {
  return FREEMAIL.test(String(domain || '').toLowerCase());
}

export function normaliseEmail(e) {
  const m = String(e || '').trim().toLowerCase().match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/);
  return m ? m[0].replace(/\.+$/, '') : null;
}

export function emailDomain(e) {
  const n = normaliseEmail(e);
  return n ? n.split('@')[1] : null;
}

export function bareDomain(urlOrHost) {
  try {
    const host = /^https?:\/\//i.test(urlOrHost) ? new URL(urlOrHost).hostname : String(urlOrHost);
    return host.toLowerCase().replace(/^www\./, '').replace(/\.$/, '') || null;
  } catch { return null; }
}

/** True for info@acme.ng style addresses on the company's own domain (or a subdomain of it). */
export function isRoleBasedBusinessAddress(email, companyDomain = null) {
  const n = normaliseEmail(email);
  if (!n) return false;
  const [local, domain] = n.split('@');
  if (NEVER_LOCAL.test(local)) return false;
  if (!ROLE_LOCAL_PARTS.includes(local.replace(/[._-]/g, ''))) return false;
  if (companyDomain) {
    const d = bareDomain(companyDomain);
    if (!(domain === d || domain.endsWith(`.${d}`) || d.endsWith(`.${domain}`))) return false;
  } else if (FREEMAIL.test(domain)) {
    return false;
  }
  return true;
}

/** Pick the best role-based address from a list (enquiries/info first). */
export function pickRoleAddress(emails, companyDomain) {
  const rank = (e) => {
    const local = e.split('@')[0].replace(/[._-]/g, '');
    const i = ['enquiries', 'enquiry', 'info', 'hello', 'contact', 'sales', 'admissions', 'bookings', 'reservations', 'office', 'admin'].indexOf(local);
    return i === -1 ? 50 : i;
  };
  const ok = [...new Set((emails || []).map(normaliseEmail).filter(Boolean))]
    .filter((e) => isRoleBasedBusinessAddress(e, companyDomain));
  ok.sort((a, b) => rank(a) - rank(b));
  return ok[0] || null;
}

export const CONSENT_BASIS = {
  ng: 'NG-NDPA: role-based business address published on the company website; B2B service offer; opt-out in every email (pending counsel review)',
  uk: 'UK-PECR: corporate subscriber (limited company/LLP) role-based address; identified sender + opt-out',
  us: 'US-CAN-SPAM: B2B email to published business address; identified sender, postal address, opt-out',
};

export function consentBasisFor(market) {
  return CONSENT_BASIS[market] || CONSENT_BASIS.ng;
}

/** Market-specific send blockers. Returns a reason string or null. */
export function sendBlocker(prospect, { postalAddress = process.env.MARKETER_POSTAL_ADDRESS } = {}) {
  if (!prospect?.contact_email || !isRoleBasedBusinessAddress(prospect.contact_email, prospect.domain)) {
    return 'not a role-based business address on the company domain';
  }
  if (prospect.market === 'us' && !String(postalAddress || '').trim()) {
    return 'US send needs MARKETER_POSTAL_ADDRESS (CAN-SPAM postal address)';
  }
  if (prospect.market === 'uk' && !prospect.evidence?.legalForm) {
    return 'UK send needs a verified limited company/LLP (PECR corporate subscriber)';
  }
  return null;
}

export async function isSuppressed(db, email) {
  const n = normaliseEmail(email);
  if (!n || !db) return false;
  const domain = n.split('@')[1];
  const { data, error } = await db.from('marketer_suppression').select('value').in('value', [n, domain]);
  if (error) throw new Error(`suppression check failed: ${error.message}`); // fail closed
  return (data || []).length > 0;
}

export async function suppress(db, value, { reason = 'opt_out', source = 'reply' } = {}) {
  const v = String(value || '').trim().toLowerCase();
  if (!v || !db) return false;
  const kind = v.includes('@') ? 'email' : 'domain';
  const { error } = await db.from('marketer_suppression').insert({ value: v, kind, reason, source });
  if (error && !/duplicate|unique|23505/i.test(`${error.code} ${error.message}`)) throw new Error(error.message);
  return true;
}

// ── Unsubscribe link (HMAC so a link can't opt out someone else) ─────────────
function unsubSecret() {
  return String(process.env.MARKETER_UNSUBSCRIBE_SECRET || process.env.CRON_SECRET || process.env.INBOUND_WEBHOOK_SECRET || '').trim();
}

export function unsubscribeToken(prospectId) {
  const s = unsubSecret();
  if (!s) return null;
  return createHmac('sha256', s).update(`marketer-unsubscribe:${prospectId}`).digest('hex').slice(0, 32);
}

export function verifyUnsubscribeToken(prospectId, token) {
  const expected = unsubscribeToken(prospectId);
  if (!expected || !token) return false;
  const a = Buffer.from(expected), b = Buffer.from(String(token));
  return a.length === b.length && timingSafeEqual(a, b);
}

export function unsubscribeUrl(prospectId) {
  const base = (process.env.PATHGURU_PUBLIC_URL || 'https://pathguru-publishers.onrender.com').replace(/\/$/, '');
  const t = unsubscribeToken(prospectId);
  return t ? `${base}/api/marketer/unsubscribe?p=${encodeURIComponent(prospectId)}&t=${t}` : null;
}

/** The fixed footer: identified sender + business identity + opt-out (+ postal address). */
export function complianceFooter(prospect, { postalAddress = process.env.MARKETER_POSTAL_ADDRESS, from = process.env.ZOHO_FROM || 'enquiries@digitafusion.com' } = {}) {
  const url = unsubscribeUrl(prospect.id);
  const lines = [
    '—',
    `Digital Fusion Labs (DigiFusion) · ${from} · https://www.digitafusion.com`,
  ];
  if (String(postalAddress || '').trim()) lines.push(String(postalAddress).trim());
  lines.push(`You're receiving this one-off note because ${prospect.contact_email} is listed as ${prospect.company_name || 'your company'}'s public business contact.`);
  lines.push(url
    ? `Not relevant? Reply "unsubscribe" or opt out here: ${url} — we won't email this address again.`
    : 'Not relevant? Reply "unsubscribe" and we won\'t email this address again.');
  return lines.join('\n');
}

export const SIGNATURE = REPLY_SIGNATURE;

export const UNSUBSCRIBE_RE = /\b(unsubscribe|opt[\s-]?out|remove (me|us|this (address|email))|take (me|us) off|stop (emailing|sending|contacting)|do not (email|contact)|don'?t (email|contact)|^\s*stop\s*$)/im;
