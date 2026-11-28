/**
 * Shared retry policy — exponential backoff + rate-limit detection.
 * Used by the agent job runner, the webhook queue and content commissions so
 * every retry in the estate backs off the same way instead of hammering a
 * provider that just said 429.
 */

/** Exponential backoff with full-jitter-lite: base * 2^(attempt-1), capped. */
export function computeBackoffMs(attempt, { baseMs = 60_000, capMs = 60 * 60_000, retryAfterMs = null, jitter = true } = {}) {
  const n = Math.max(1, Number(attempt) || 1);
  const exp = Math.min(capMs, baseMs * 2 ** (n - 1));
  const withHint = Math.max(exp, Number(retryAfterMs) || 0);
  const capped = Math.min(capMs, withHint);
  if (!jitter) return capped;
  // ±10% so a burst of failures does not retry in lock-step.
  const spread = Math.floor(capped * 0.1);
  return Math.max(1000, capped - spread + Math.floor(Math.random() * (2 * spread + 1)));
}

const RATE_LIMIT_RE = /\b429\b|rate[\s_-]?limit|too many requests|tokens per minute|\bTPM\b|\bRPM\b|quota exceeded|resource[_ ]exhausted/i;

/** True when an error means "slow down", not "this input is broken". */
export function isRateLimitError(err) {
  if (!err) return false;
  if (err.status === 429 || err.statusCode === 429) return true;
  return RATE_LIMIT_RE.test(String(err.message || err));
}

/** Errors marked permanent (bad input, unknown agent) skip straight to dead-letter. */
export class PermanentJobError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PermanentJobError';
    this.permanent = true;
  }
}

export function isPermanentError(err) {
  return Boolean(err && err.permanent === true);
}
