/**
 * Auth for external cron / UptimeRobot / Cloudflare Worker CEO triggers.
 * Set CRON_SECRET on Render — pass via header or query on scheduled calls.
 *
 *   Authorization: Bearer <CRON_SECRET>
 *   x-cron-secret: <CRON_SECRET>
 *   ?secret=<CRON_SECRET>   (for simple cron-job.org GET monitors)
 *
 * FAILS CLOSED. If CRON_SECRET is unset, every route guarded by verifyCronAuth
 * (/api/cron/* and the CEO POST briefing routes) answers 503 instead of running.
 * These routes spend AI credits and send WhatsApp/Slack messages, so "no secret
 * configured" must never mean "open to the internet".
 *
 * Local development escape hatch: set CRON_ALLOW_UNAUTHENTICATED=1. It is
 * ignored when NODE_ENV=production, so it cannot reopen the routes on Render.
 */

import { timingSafeEqual } from 'node:crypto';

function readSecretFromRequest(req, url) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const header = req.headers['x-cron-secret'];
  if (header) return String(header).trim();
  return url.searchParams.get('secret') || '';
}

function configuredSecret() {
  return (process.env.CRON_SECRET || '').trim();
}

/** True only for explicit local-dev opt-in outside production. */
export function isCronOpenForDev() {
  return process.env.CRON_ALLOW_UNAUTHENTICATED === '1' && process.env.NODE_ENV !== 'production';
}

/** True when a CRON_SECRET is configured. */
export function isCronAuthRequired() {
  return Boolean(configuredSecret());
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/** @returns {boolean} true if request may proceed */
export function verifyCronAuth(req, url) {
  const expected = configuredSecret();
  if (!expected) return isCronOpenForDev();
  return safeEqual(readSecretFromRequest(req, url), expected);
}

export function cronAuthFail(res, errFn) {
  if (!configuredSecret()) {
    errFn(res, 'Cron routes are disabled — CRON_SECRET is not configured on the server', 503);
    return;
  }
  errFn(res, 'Unauthorized — invalid or missing CRON_SECRET', 401);
}
