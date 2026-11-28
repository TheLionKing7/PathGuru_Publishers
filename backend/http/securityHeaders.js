/**
 * Baseline security headers for every response from server.js.
 *
 * What is ENFORCED (cannot break the console or the public chat widget):
 *   Strict-Transport-Security   HTTPS only, 1 year
 *   X-Content-Type-Options      nosniff
 *   X-Frame-Options             DENY  (+ CSP frame-ancestors 'none')
 *   Referrer-Policy             strict-origin-when-cross-origin
 *   Permissions-Policy          camera/mic/geolocation/payment/usb off
 *   Content-Security-Policy     ONLY frame-ancestors / object-src / base-uri /
 *                               form-action — the clickjacking & injection
 *                               basics, none of which restrict where the
 *                               console loads scripts or data from.
 *
 * What is REPORT-ONLY (full resource policy, watch the browser console first):
 *   Content-Security-Policy-Report-Only
 *     The console is vanilla JS with inline <script>, inline onclick=
 *     handlers and inline style="", so script-src/style-src must keep
 *     'unsafe-inline'. Origins listed come from an audit of webapp/:
 *       cdn.jsdelivr.net      mermaid (index.html)
 *       fonts.googleapis.com / fonts.gstatic.com   web fonts
 *       cdn.onesignal.com / onesignal.com          push SDK + service worker
 *     Once the console has run clean for a while with no violations, move the
 *     directives into the enforced header (set CSP_ENFORCE_FULL=1).
 *
 * DELIBERATELY NOT SET:
 *   Cross-Origin-Resource-Policy / Cross-Origin-Embedder-Policy — either would
 *   block digitafusion.com from loading webapp/digifusion-chat-widget.js
 *   (a cross-origin <script>), and the widget's fetch() calls rely on CORS
 *   headers set by applyCors().
 *   X-Frame-Options/frame-ancestors never affect <script> embedding, so the
 *   widget is unaffected by them.
 */

const HSTS = 'max-age=31536000; includeSubDomains';

const PERMISSIONS_POLICY = [
  'camera=()', 'microphone=()', 'geolocation=()', 'payment=()', 'usb=()',
  'magnetometer=()', 'gyroscope=()', 'accelerometer=()', 'interest-cohort=()',
].join(', ');

const ENFORCED_CSP = [
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

const RESOURCE_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://cdn.onesignal.com https://onesignal.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  // Media-library thumbnails, blog previews and Pexels/R2 images come from varied https hosts.
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob: https:",
  "connect-src 'self' https://onesignal.com https://*.onesignal.com",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "frame-src 'self'",
].join('; ');

export function buildSecurityHeaders(env = process.env) {
  const enforceFull = env.CSP_ENFORCE_FULL === '1';
  const headers = {
    'Strict-Transport-Security': HSTS,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': PERMISSIONS_POLICY,
  };
  if (enforceFull) {
    headers['Content-Security-Policy'] = `${ENFORCED_CSP}; ${RESOURCE_CSP}`;
  } else {
    headers['Content-Security-Policy'] = ENFORCED_CSP;
    headers['Content-Security-Policy-Report-Only'] = `${ENFORCED_CSP}; ${RESOURCE_CSP}`;
  }
  return headers;
}

/** Call once at the top of the request handler; res.writeHead() later merges these. */
export function applySecurityHeaders(res, env = process.env) {
  for (const [name, value] of Object.entries(buildSecurityHeaders(env))) {
    res.setHeader(name, value);
  }
}
