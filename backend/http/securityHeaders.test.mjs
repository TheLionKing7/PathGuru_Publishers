/** Run: node backend/http/securityHeaders.test.mjs */
import { buildSecurityHeaders, applySecurityHeaders } from './securityHeaders.js';

let failed = 0;
const check = (n, c) => { if (c) console.log(`  ok   ${n}`); else { failed++; console.error(`  FAIL ${n}`); } };

const h = buildSecurityHeaders({});
check('HSTS', /max-age=31536000/.test(h['Strict-Transport-Security']));
check('nosniff', h['X-Content-Type-Options'] === 'nosniff');
check('X-Frame-Options DENY', h['X-Frame-Options'] === 'DENY');
check('Referrer-Policy', !!h['Referrer-Policy']);
check('Permissions-Policy', /camera=\(\)/.test(h['Permissions-Policy']));
check('enforced CSP has frame-ancestors none', /frame-ancestors 'none'/.test(h['Content-Security-Policy']));
check('enforced CSP does not restrict script-src (console has inline JS)', !/script-src/.test(h['Content-Security-Policy']));
check('report-only CSP carries resource policy', /script-src/.test(h['Content-Security-Policy-Report-Only']) && /cdn\.jsdelivr\.net/.test(h['Content-Security-Policy-Report-Only']));
check('no CORP/COEP (would break cross-origin chat widget)', !('Cross-Origin-Resource-Policy' in h) && !('Cross-Origin-Embedder-Policy' in h));

const full = buildSecurityHeaders({ CSP_ENFORCE_FULL: '1' });
check('CSP_ENFORCE_FULL=1 enforces resource policy', /script-src/.test(full['Content-Security-Policy']) && !('Content-Security-Policy-Report-Only' in full));

const set = {};
applySecurityHeaders({ setHeader: (k, v) => { set[k] = v; } }, {});
check('applySecurityHeaders sets all headers', Object.keys(set).length === Object.keys(h).length);

if (failed) process.exit(1);
console.log('\nsecurityHeaders: all passed');
