/**
 * Marketer discovery — search → candidate companies → public role-based contact.
 * Free-tier: Tavily basic search (1 credit each) under a daily credit budget;
 * contact lookup is a plain fetch of the company's own homepage/contact page
 * (robots.txt respected, 3 pages max, 300 KB cap). No social networks, no
 * directories, no personal profiles.
 */

import { bareDomain, normaliseEmail, pickRoleAddress } from './compliance.js';

// Aggregators, social, news, marketplaces, directories: never a prospect domain.
export const NON_PROSPECT_DOMAINS = [
  'facebook.com', 'instagram.com', 'linkedin.com', 'x.com', 'twitter.com', 'tiktok.com', 'youtube.com', 'pinterest.com',
  'reddit.com', 'quora.com', 'medium.com', 'wikipedia.org', 'wikimedia.org', 'github.com', 'google.com', 'goo.gl', 'bing.com',
  'yelp.com', 'yell.com', 'yellowpages.com', 'tripadvisor.com', 'booking.com', 'expedia.com', 'hotels.com', 'airbnb.com',
  'clutch.co', 'goodfirms.co', 'glassdoor.com', 'indeed.com', 'jobberman.com', 'myjobmag.com', 'ziprecruiter.com',
  'crunchbase.com', 'zoominfo.com', 'dnb.com', 'bloomberg.com', 'apollo.io', 'rocketreach.co', 'signalhire.com',
  'nairaland.com', 'vconnect.com', 'businesslist.com.ng', 'finelib.com', 'ngcareers.com', 'connectnigeria.com', 'nigeriagalleria.com',
  'jiji.ng', 'jumia.com.ng', 'konga.com', 'propertypro.ng', 'nigeriapropertycentre.com', 'privateproperty.com.ng', 'hotels.ng',
  'punchng.com', 'guardian.ng', 'businessday.ng', 'vanguardngr.com', 'thisdaylive.com', 'techcabal.com', 'premiumtimesng.com',
  'nairametrics.com', 'bbc.co.uk', 'bbc.com', 'theguardian.com', 'forbes.com', 'cnn.com', 'nytimes.com',
  'companieshouse.gov.uk', 'gov.uk', 'gov.ng', 'opencorporates.com', 'bizapedia.com', 'manta.com', 'bbb.org', 'chamberofcommerce.com',
  'upwork.com', 'fiverr.com', 'amazon.com', 'ebay.com', 'etsy.com', 'blogspot.com', 'wordpress.com', 'wix.com', 'substack.com',
];

export function isNonProspectDomain(domain) {
  const d = bareDomain(domain);
  if (!d) return true;
  if (/\.(gov|gov\.ng|gov\.uk|edu\.ng|mil)$/.test(d) || /\.gov\./.test(d)) return true;
  return NON_PROSPECT_DOMAINS.some((x) => d === x || d.endsWith(`.${x}`));
}

/** ICP → search queries, interleaved by market weight (4 NG : 1 UK : 1 US by default). */
export function buildQueries(icp) {
  const sectors = icp?.sectors?.length ? icp.sectors : ['real estate', 'logistics'];
  const markets = icp?.markets?.length ? icp.markets : [{ id: 'ng', label: 'Nigeria', cities: ['Lagos', 'Abuja'], weight: 4 }];
  const perMarket = markets.map((m) => {
    const qs = [];
    for (const sector of sectors) {
      const s = sector.replace(/\s*\(.*?\)\s*/g, ' ').trim();
      for (const city of m.cities || []) {
        if (m.id === 'ng') qs.push({ market: m.id, city, sector, query: `${s} company in ${city} Nigeria contact us email` });
        else qs.push({ market: m.id, city, sector, query: `Nigerian OR African owned ${s} business ${city} ${m.id === 'uk' ? 'Ltd' : ''} contact us`.replace(/\s+/g, ' ').trim() });
      }
    }
    return { weight: Math.max(1, Number(m.weight) || 1), qs };
  });
  const out = [];
  const idx = perMarket.map(() => 0);
  let progressed = true;
  while (progressed) {
    progressed = false;
    perMarket.forEach((pm, i) => {
      for (let k = 0; k < pm.weight && idx[i] < pm.qs.length; k++) { out.push(pm.qs[idx[i]++]); progressed = true; }
    });
  }
  return out;
}

/** Least-recently-used queries first; never-used first of all. */
export function pickQueries(all, recentLog = [], n = 4) {
  const last = new Map();
  for (const r of recentLog) {
    const t = Date.parse(r.created_at) || 0;
    if (!last.has(r.query) || last.get(r.query) < t) last.set(r.query, t);
  }
  return all
    .map((q, i) => ({ q, i, t: last.get(q.query) ?? -1 }))
    .sort((a, b) => a.t - b.t || a.i - b.i)
    .slice(0, Math.max(0, n))
    .map((x) => x.q);
}

export async function tavilySearch(query, { maxResults = 10, fetchImpl = fetch } = {}) {
  const key = process.env.TAVILY_API_KEY;
  if (!key) throw new Error('TAVILY_API_KEY not set');
  const res = await fetchImpl('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ query, search_depth: 'basic', max_results: maxResults, include_answer: false, exclude_domains: NON_PROSPECT_DOMAINS.slice(0, 40) }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    const e = new Error(`Tavily search failed: ${res.status}`);
    e.status = res.status;
    throw e;
  }
  const p = await res.json();
  return (p.results || []).map((r) => ({ title: r.title || '', url: r.url || '', content: r.content || '', score: Number(r.score) || 0 }));
}

/** Search results → one candidate per new company domain. */
export function candidatesFromResults(results, q, { knownDomains = new Set(), suppressedDomains = new Set() } = {}) {
  const seen = new Set();
  const out = [];
  for (const r of results || []) {
    const domain = bareDomain(r.url);
    if (!domain || seen.has(domain) || knownDomains.has(domain) || suppressedDomains.has(domain) || isNonProspectDomain(domain)) continue;
    seen.add(domain);
    const emails = String(`${r.title} ${r.content}`).match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) || [];
    out.push({
      domain,
      website: `https://${domain}`,
      company_name: String(r.title || domain).split(/[|–—:-]/)[0].trim().slice(0, 120) || domain,
      market: q.market, city: q.city, sector: q.sector,
      source_url: r.url, source_query: q.query,
      evidence: { snippet: String(r.content || '').slice(0, 600), searchScore: r.score, snippetEmails: emails.map(normaliseEmail).filter(Boolean) },
    });
  }
  return out;
}

// ── Contact lookup on the company's own site ────────────────────────────────
const UA = 'DigiFusionBot/1.0 (+https://www.digitafusion.com; business contact lookup)';

async function fetchText(url, { fetchImpl = fetch, maxBytes = 300_000 } = {}) {
  try {
    const res = await fetchImpl(url, { headers: { 'User-Agent': UA, Accept: 'text/html,text/plain' }, redirect: 'follow', signal: AbortSignal.timeout(6_000) });
    if (!res.ok) return null;
    const text = await res.text();
    return text.slice(0, maxBytes);
  } catch { return null; }
}

/** Minimal robots.txt check for User-agent: * (and our bot). */
export function robotsAllows(robotsTxt, path) {
  if (!robotsTxt) return true;
  let applies = false;
  const disallow = [];
  for (const raw of robotsTxt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const m = line.match(/^(user-agent|disallow|allow)\s*:\s*(.*)$/i);
    if (!m) continue;
    const [, k, v] = m;
    if (/user-agent/i.test(k)) applies = v === '*' || /digifusionbot/i.test(v);
    else if (applies && /disallow/i.test(k) && v) disallow.push(v);
  }
  return !disallow.some((d) => path.startsWith(d));
}

export function extractEmails(html) {
  const s = String(html || '')
    .replace(/&#64;|&commat;|\s*\[at\]\s*|\s*\(at\)\s*/gi, '@')
    .replace(/\s*\[dot\]\s*|\s*\(dot\)\s*/gi, '.');
  const found = s.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) || [];
  return [...new Set(found.map(normaliseEmail).filter(Boolean))].filter((e) => !/\.(png|jpe?g|gif|svg|webp)$/.test(e));
}

/** "© 2026 Acme Logistics Ltd" style legal name (footer first, then up to 4 capitalised words). */
export function legalFormOf(t) {
  const suffix = '(?:Ltd|Limited|LLP|PLC|LLC|Inc)\\.?';
  const foot = t.match(new RegExp(`(?:©|\\(c\\)|copyright)\\s*(?:\\d{4}(?:\\s*[-–]\\s*\\d{4})?\\s*)?([A-Z][\\w&'.-]*(?:\\s+[A-Z&][\\w&'.-]*){0,5}\\s+${suffix})`, 'i'));
  if (foot) return foot[1].trim().replace(/\.$/, '');
  const any = t.match(new RegExp(`\\b([A-Z][\\w&'.-]*(?:\\s+[A-Z&][\\w&'.-]*){0,3}\\s+${suffix})`));
  return any ? any[1].trim().replace(/\.$/, '') : null;
}

export function textSignals(html) {
  const t = String(html || '').replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  return {
    excerpt: t.slice(0, 1500),
    whatsapp: /wa\.me\/|api\.whatsapp\.com|whatsapp/i.test(html || ''),
    instagram: /instagram\.com\//i.test(html || ''),
    hiringSupport: /(hiring|vacanc|careers?).{0,80}(customer (service|support)|sales (admin|executive)|front ?desk|receptionist)/i.test(t),
    legalForm: legalFormOf(t),
    companyNumber: /company (no|number|registration)\.?\s*[:#]?\s*\d{6,8}/i.test(t),
  };
}

/** Homepage + /contact(-us) on the company's own domain → role-based address + signals. */
export async function findPublicContact(candidate, { fetchImpl = fetch } = {}) {
  const base = `https://${candidate.domain}`;
  const robots = await fetchText(`${base}/robots.txt`, { fetchImpl, maxBytes: 20_000 });
  const pages = ['/', '/contact', '/contact-us'];
  const emails = [...(candidate.evidence?.snippetEmails || [])];
  let signals = null;
  let contactSourceUrl = null;
  for (const p of pages) {
    if (!robotsAllows(robots, p)) continue;
    const html = await fetchText(`${base}${p}`, { fetchImpl });
    if (!html) continue;
    const found = extractEmails(html);
    if (found.length && !contactSourceUrl && pickRoleAddress(found, candidate.domain)) contactSourceUrl = `${base}${p}`;
    emails.push(...found);
    const s = textSignals(html);
    signals = signals
      ? { ...signals, whatsapp: signals.whatsapp || s.whatsapp, instagram: signals.instagram || s.instagram, hiringSupport: signals.hiringSupport || s.hiringSupport, legalForm: signals.legalForm || s.legalForm, companyNumber: signals.companyNumber || s.companyNumber }
      : s;
    if (contactSourceUrl && p !== '/') break;
  }
  const email = pickRoleAddress(emails, candidate.domain);
  return {
    email,
    contactSourceUrl: email ? (contactSourceUrl || candidate.source_url) : null,
    signals: signals || { excerpt: candidate.evidence?.snippet || '' },
    reachable: Boolean(signals),
  };
}
