/**
 * Run:  node backend/http/cronAuth.test.mjs
 * No framework; exits non-zero on failure.
 */
import { verifyCronAuth, cronAuthFail, isCronAuthRequired } from './cronAuth.js';

let failed = 0;
function check(name, cond) {
  if (cond) console.log(`  ok   ${name}`);
  else { failed++; console.error(`  FAIL ${name}`); }
}
const req = (headers = {}) => ({ headers });
const url = (q = '') => new URL(`http://localhost/api/cron/x${q}`);
function reset() {
  delete process.env.CRON_SECRET;
  delete process.env.CRON_ALLOW_UNAUTHENTICATED;
  process.env.NODE_ENV = 'production';
}

// 1. No secret configured → closed
reset();
check('unset secret rejects request with no credentials', verifyCronAuth(req(), url()) === false);
check('unset secret rejects a request guessing an empty bearer', verifyCronAuth(req({ authorization: 'Bearer ' }), url()) === false);
check('unset secret rejects "undefined" bearer (Worker with missing secret)', verifyCronAuth(req({ authorization: 'Bearer undefined' }), url()) === false);
check('isCronAuthRequired false when unset', isCronAuthRequired() === false);
{
  let got;
  cronAuthFail({}, (_r, m, s) => { got = { m, s }; });
  check('unset secret → 503 disabled', got.s === 503 && /disabled/.test(got.m));
}

// 2. Dev opt-in works outside production only
reset(); process.env.CRON_ALLOW_UNAUTHENTICATED = '1'; process.env.NODE_ENV = 'development';
check('dev opt-in opens routes outside production', verifyCronAuth(req(), url()) === true);
process.env.NODE_ENV = 'production';
check('dev opt-in ignored in production', verifyCronAuth(req(), url()) === false);

// 3. Secret configured
reset(); process.env.CRON_SECRET = 's3cret-value';
check('Bearer accepted (Cloudflare Worker style)', verifyCronAuth(req({ authorization: 'Bearer s3cret-value' }), url()) === true);
check('x-cron-secret accepted', verifyCronAuth(req({ 'x-cron-secret': 's3cret-value' }), url()) === true);
check('?secret= accepted (cron-job.org style)', verifyCronAuth(req(), url('?secret=s3cret-value')) === true);
check('wrong secret rejected', verifyCronAuth(req({ authorization: 'Bearer nope' }), url()) === false);
check('different-length secret rejected', verifyCronAuth(req({ authorization: 'Bearer s3cret-valuex' }), url()) === false);
check('missing credentials rejected', verifyCronAuth(req(), url()) === false);
check('dev flag does not bypass a configured secret', (() => {
  process.env.CRON_ALLOW_UNAUTHENTICATED = '1'; process.env.NODE_ENV = 'development';
  return verifyCronAuth(req(), url()) === false;
})());
{
  let got;
  cronAuthFail({}, (_r, m, s) => { got = { m, s }; });
  check('configured secret mismatch → 401', got.s === 401);
}

if (failed) { console.error(`\n${failed} failed`); process.exit(1); }
console.log('\ncronAuth: all passed');
