// Load .env — works with Node 20.6+ --env-file flag OR dotenv package
try { const { createRequire } = await import('node:module'); createRequire(import.meta.url)('dotenv').config({ path: new URL('../.env', import.meta.url) }); } catch {}

/**
 * PathGuru Publishers — API Server (DigiFusion Command)
 *
 * GET  /              → desktop shell UI
 * GET  /ping            → lightweight keep-alive
 * GET  /health          → status
 * POST /api/blog      → blog post generation + publish
 *
 * ── Blog CMS API ─────────────────────────────────────
 * GET    /api/posts           → list blog posts
 * GET    /api/posts/:slug     → get single post by slug
 * POST   /api/posts           → create new blog post
 * PUT    /api/posts/:id       → update blog post
 * PATCH  /api/posts/:id/publish   → publish post
 * PATCH  /api/posts/:id/unpublish → unpublish post
 * DELETE /api/posts/:id       → delete blog post
 */

import { createServer }             from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname }            from 'node:path';
import { fileURLToPath }            from 'node:url';
import { createHmac, timingSafeEqual } from 'node:crypto';

import { parseBody } from './http/helpers.js';
import { generateAndPublishBlogPost, publishBlogPost } from './blogPublisher.js';
import * as cmsClient                     from './cmsClient.js';
import { createPost as dbCreatePost, updatePost as dbUpdatePost, getSupabase, supabaseWrite } from './supabaseClient.js';

// ── Agent network ──────────────────────────────────────────────────────────────
import { synthesizer } from './agents/synthesizer.js';
import { nexus, _notifyOwnerWhatsApp } from './agents/nexus.js';
import { researcher }  from './agents/researcher.js';
import { atlas }       from './agents/atlas.js';
import { nova }        from './agents/nova.js';
import { aether }      from './agents/aether.js';
import { pulse }       from './agents/pulse.js';
import { assistant }   from './agents/assistant.js';

// ── Phase 2: Godmode — Delivery Leverage harness modules ────────────────────
import {
  runExceptionHarvest,
  runFrictionTaxAssembly,
  runThreeInkFirstPass,
  recordReclassification,
  getAggregateReclassificationRate,
  recordEngagementOutcome,
  getCalibrationStatus,
  computeMeasuredPriors,
  getActivePriors,
  isCalibrated,
  computeDivergence,
  extractEngagementOutcome,
  scoreHarnessHealth,
  getHarnessHealthBand,
  generateCharter,
  saveCharter,
  getCharter,
  listCharters,
} from './harness/godmode/index.js';

const AGENTS = { synthesizer, nexus, researcher, atlas, nova, aether, pulse, assistant };
import {
  isR2Enabled,
  uploadMediaAsset,
  listMediaAssets,
  deleteMediaAsset,
  fetchMediaObject,
  putJsonCache,
  getJsonCache,
  saveAgencyPlaybook,
  getAgencyPlaybook,
  listAgencyPlaybooks,
  deleteAgencyPlaybook,
  listFirmIpDocuments,
  getFirmIpMeta,
  getFirmIpDownloadUrl,
  getFirmIpDocumentBytes,
} from './cloudflareR2.js';
import { verifyCronAuth, cronAuthFail, isCronAuthRequired, isCronOpenForDev } from './http/cronAuth.js';
import { applySecurityHeaders } from './http/securityHeaders.js';
import {
  applyCors, verifyOperator, operatorGate, outboundOrOperator, verifyCalendlySignature,
  isOperatorAuthConfigured, checkPassword, issueSession,
  setSessionCookie, clearSessionCookie, logOperatorAuthStatus,
} from './http/operatorAuth.js';
import { enforce as rateLimit } from './http/rateLimit.js';
import { buildPlatformConfig } from './skills/productRegistry.js';
import { isPaused, setPaused } from './skills/systemFlags.js';
import { logSlackConfigStatus, getMissingSlackVars } from './skills/slackNotify.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEBAPP    = join(__dirname, '..', 'webapp');
const PORT      = parseInt(process.env.PORT || '8787', 10);

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.md': 'text/markdown; charset=utf-8',
};

// ── Vektor users cache ───────────────────────────────────────────────────────
// In-memory for the current process lifetime.
// On first request after a restart, warmed from R2 (cache/vektor-users.json)
// so users never see a cold-start error.
const VEKTOR_CACHE_TTL  = 10 * 60_000; // 10 minutes
const VEKTOR_R2_KEY     = 'cache/vektor-users.json';

let _vektorUsersCache   = null; // in-memory
let _vektorUsersCacheTs = 0;

const STATIC = {
  '/':                      { file: join(WEBAPP, 'index.html'),            mime: 'text/html; charset=utf-8' },
  '/index.html':            { file: join(WEBAPP, 'index.html'),            mime: 'text/html; charset=utf-8' },
  '/style.css':             { file: join(WEBAPP, 'style.css'),             mime: 'text/css; charset=utf-8' },
  '/css/departments.css':        { file: join(WEBAPP, 'css', 'departments.css'),        mime: 'text/css; charset=utf-8' },
  '/css/command-dashboard.css':  { file: join(WEBAPP, 'css', 'command-dashboard.css'),  mime: 'text/css; charset=utf-8' },
  '/app.js':                { file: join(WEBAPP, 'app.js'),                mime: 'application/javascript; charset=utf-8' },
  '/js/core/shell.js':      { file: join(WEBAPP, 'js', 'core', 'shell.js'), mime: 'application/javascript; charset=utf-8' },
  '/blog.js':               { file: join(WEBAPP, 'blog.js'),               mime: 'application/javascript; charset=utf-8' },
  '/shop.js':               { file: join(WEBAPP, 'shop.js'),               mime: 'application/javascript; charset=utf-8' },
  '/analytics.js':          { file: join(WEBAPP, 'analytics.js'),          mime: 'application/javascript; charset=utf-8' },
  '/agents.js':             { file: join(WEBAPP, 'agents.js'),             mime: 'application/javascript; charset=utf-8' },
  '/frictioniq.js':         { file: join(WEBAPP, 'frictioniq.js'),         mime: 'application/javascript; charset=utf-8' },
  // OneSignal service worker — MUST be served as application/javascript from the origin root.
  // Browsers reject service workers with any other Content-Type.
  '/OneSignalSDKWorker.js': { file: join(WEBAPP, 'OneSignalSDKWorker.js'), mime: 'application/javascript; charset=utf-8' },
};

/**
 * CORS now comes from http/operatorAuth.js, which replaces the old
 * `Access-Control-Allow-Origin: *` with an origin allowlist. The wildcard and
 * credentialed requests are mutually exclusive by specification — and this API
 * now carries a session cookie, so it has to know who is allowed to call it.
 */
function cors(req, res) {
  applyCors(req, res);
}

function serveWebappFile(res, filePath, mime) {
  if (!existsSync(filePath)) return false;
  res.writeHead(200, {
    'Content-Type': mime,
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'Pragma': 'no-cache',
    'Expires': '0',
  });
  res.end(readFileSync(filePath));
  return true;
}
function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}
function err(res, message, status = 500) {
  console.error('[PathGuru]', message);
  json(res, { error: message }, status);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(parseBody(Buffer.concat(chunks).toString('utf8'), req.headers['content-type'])));
    req.on('error', reject);
  });
}
function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * Validate Twilio's X-Twilio-Signature header per Twilio's documented algorithm:
 * HMAC-SHA1(authToken, fullUrl + sortedParams), base64-encoded, compared with a
 * timing-safe equality check. `params` is the parsed (decoded) POST body.
 */
function verifyTwilioSignature(req, params) {
  const authToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
  if (!authToken) return false;
  const signature = req.headers['x-twilio-signature'];
  if (!signature) return false;

  // Twilio signs the webhook URL it was configured with — reconstruct it from the
  // public origin + the request target (path + query string).
  const publicUrl = (process.env.PATHGURU_PUBLIC_URL || 'https://pathguru-publishers.onrender.com').replace(/\/$/, '');
  const fullUrl = publicUrl + req.url;
  const sortedParams = Object.keys(params).sort().map((k) => k + params[k]).join('');
  const expected = createHmac('sha1', authToken).update(fullUrl + sortedParams).digest('base64');

  try {
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(String(signature), 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  } catch { return false; }
}

/**
 * Twilio WhatsApp notification health — reports configuration presence and a
 * live probe of the Messages list endpoint WITHOUT ever returning secret values.
 * Only booleans for presence, a whatsapp: prefix check, and the HTTP status +
 * last message status/error_code from Twilio are surfaced.
 */
async function twilioNotificationsHealth() {
  const env = (name) => (typeof process.env[name] === 'string' ? process.env[name].trim() : '');

  const sid   = env('TWILIO_ACCOUNT_SID');
  const token = env('TWILIO_AUTH_TOKEN');
  const from  = env('TWILIO_WHATSAPP_FROM');
  const to    = env('WHATSAPP_TO');

  const report = {
    configured: {
      TWILIO_ACCOUNT_SID:   Boolean(sid),
      TWILIO_AUTH_TOKEN:    Boolean(token),
      TWILIO_WHATSAPP_FROM: Boolean(from),
      WHATSAPP_TO:          Boolean(to),
    },
    fromStartsWithWhatsapp: Boolean(from) && from.startsWith('whatsapp:'),
    twilioMessagesList: {
      attempted:  false,
      httpStatus: null,
      lastMessage: null,
      error:      null,
    },
    checkedAt: new Date().toISOString(),
  };

  if (!sid || !token) {
    report.twilioMessagesList.error = 'TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN are required for a live probe';
    return report;
  }

  try {
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json?PageSize=1`, {
      method: 'GET',
      headers: {
        'Authorization': 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64'),
      },
      signal: AbortSignal.timeout(15_000),
    });

    report.twilioMessagesList.attempted  = true;
    report.twilioMessagesList.httpStatus = res.status;

    if (res.ok) {
      let body = null;
      try { body = await res.json(); } catch {}
      const last = Array.isArray(body?.messages) ? body.messages[0] : null;
      if (last) {
        report.twilioMessagesList.lastMessage = {
          status:    last.status ?? null,
          errorCode: last.error_code ?? null,
        };
      }
    } else {
      // Never surface the response body — it can contain account details.
      report.twilioMessagesList.error = `HTTP ${res.status}`;
    }
  } catch (e) {
    report.twilioMessagesList.attempted = true;
    report.twilioMessagesList.error = e?.message || 'Twilio probe failed';
  }

  return report;
}

const server = createServer(async (req, res) => {
  applySecurityHeaders(res);
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  /**
   * Collapse repeated leading slashes BEFORE parsing. This is not tidiness.
   *
   * `//api/frictioniq/sessions` is a PROTOCOL-RELATIVE url. Passed to
   * `new URL(req.url, base)` it resolved the host to `api` and the path to
   * `/frictioniq/sessions`, which matched no route — and that is exactly why
   * the FrictionIQ console sat on its loading spinner forever. Normalising
   * after parsing would be too late: by then the path has already lost its
   * first segment. The client bug that produced the double slash is fixed in
   * webapp/js/core/backend.js; this is the second lock on the same door.
   */
  const rawUrl = String(req.url || '/').replace(/^\/{2,}/, '/');
  const url  = new URL(rawUrl, `http://localhost:${PORT}`);
  const path = url.pathname.replace(/\/{2,}/g, '/');

  /* ── The gate ────────────────────────────────────────────────────────────
   *
   * Deny by default: everything under /api/ needs an operator session unless
   * http/operatorAuth.js lists it as public. A route added next month is
   * protected the moment it is written. The opposite arrangement — gating a
   * list of sensitive routes — fails on the first route somebody forgets, and
   * that route is always the interesting one.
   *
   * This sits above every handler on purpose. Anything below it can assume the
   * caller is authorised, which is the only assumption that stays true as the
   * file grows.
   */
  if (!operatorGate(req, res, path, err)) return;

  /* Worker bridge — HMAC-authenticated, public to the operator gate. */
  if (path === '/api/workers/claim' || path === '/api/workers/heartbeat'
      || path === '/api/workers/complete' || path === '/api/workers/fail') {
    const { handleWorkerHttp } = await import('./routes/workers.js');
    await handleWorkerHttp(req, res, path);
    return;
  }

  /* Free LLM router snapshot — operator session required. No live model calls. */
  if (req.method === 'GET' && path === '/api/router/health') {
    try {
      const { getRouterHealth } = await import('./aiProviders.js');
      json(res, await getRouterHealth({ taskClass: url.searchParams.get('taskClass') || 'reasoning' }));
    } catch (e) {
      json(res, { ok: false, error: e.message, store: 'memory' }, 200);
    }
    return;
  }

  /* ── Auth routes ─────────────────────────────────────────────────────── */

  if (path === '/api/auth/status') {
    json(res, {
      configured: isOperatorAuthConfigured(),
      authenticated: verifyOperator(req),
    });
    return;
  }

  if (req.method === 'POST' && path === '/api/auth/login') {
    if (!isOperatorAuthConfigured()) {
      err(res, 'Operator auth is not configured. Set PATHGURU_OPERATOR_PASSWORD.', 503);
      return;
    }
    const body = await readBody(req);
    if (!checkPassword(body.password)) {
      // Deliberately slow and deliberately vague. A precise error message here
      // is a hint, and this endpoint is reachable by anyone.
      await new Promise((r) => setTimeout(r, 400));
      err(res, 'Incorrect password', 401);
      return;
    }
    const token = issueSession();
    if (!token) { err(res, 'Cannot issue a session — no signing secret', 503); return; }
    setSessionCookie(res, req, token);
    json(res, { ok: true });
    return;
  }

  if (req.method === 'POST' && path === '/api/auth/logout') {
    clearSessionCookie(res, req);
    json(res, { ok: true });
    return;
  }

  // ── Global pause switch — POST /api/system/pause & /api/system/resume ──────
  // Operator-gated: these are /api/* paths not in the public allowlist, so the
  // deny-by-default gate above already requires an operator session.
  if (req.method === 'POST' && path === '/api/system/pause') {
    try {
      await setPaused(true, 'operator');
      json(res, { ok: true, paused: true });
    } catch (e) { err(res, e.message || 'Failed to pause', 500); }
    return;
  }

  if (req.method === 'POST' && path === '/api/system/resume') {
    try {
      await setPaused(false, 'operator');
      json(res, { ok: true, paused: false });
    } catch (e) { err(res, e.message || 'Failed to resume', 500); }
    return;
  }

  // ── Ping (lightweight — point UptimeRobot here, 60s timeout) ─────────────
  if (path === '/ping' || path === '/api/cron/ping') {
    json(res, { ok: true, service: 'digifusion-command', ts: new Date().toISOString() });
    return;
  }

  // ── Platform config (product launcher + desktop hybrid bootstrap) ───────
  if (path === '/api/platform/config' || path === '/api/platform') {
    json(res, buildPlatformConfig());
    return;
  }

  // ── Health (full diagnostics — Render dashboard; avoid for 5-min keep-alive) ──
  if (path === '/health') {
    // Unauthenticated: keep this to liveness + two coarse flags. Which Slack vars
    // are missing and which products exist are operator-only details.
    const paused       = await isPaused();
    const slackMissing = getMissingSlackVars();
    json(res, {
      status:  'ok',
      service: 'DigiFusion Command',
      ts:      new Date().toISOString(),
      paused,
      slackConfigured: slackMissing.length === 0,
    });
    return;
  }

  // ── GET /api/health/notifications — Twilio WhatsApp health (no secrets) ────
  if (req.method === 'GET' && path === '/api/health/notifications') {
    try {
      json(res, await twilioNotificationsHealth());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── Static (webapp) — /css/* and /js/* auto-served from webapp folders ──
  if (req.method === 'GET' && path.startsWith('/css/')) {
    const rel = decodeURIComponent(path.slice(5)).replace(/\\/g, '/').replace(/\.\./g, '');
    if (rel && rel.endsWith('.css') && !rel.startsWith('/')) {
      const filePath = join(WEBAPP, 'css', rel);
      if (serveWebappFile(res, filePath, 'text/css; charset=utf-8')) return;
      err(res, `Not found: ${path}`, 404);
      return;
    }
  }

  if (req.method === 'GET' && path.startsWith('/js/')) {
    const rel = decodeURIComponent(path.slice(4)).replace(/\\/g, '/').replace(/\.\./g, '');
    if (rel && rel.endsWith('.js') && !rel.startsWith('/')) {
      const filePath = join(WEBAPP, 'js', rel);
      if (serveWebappFile(res, filePath, 'application/javascript; charset=utf-8')) return;
      err(res, `Not found: ${path}`, 404);
      return;
    }
  }

  if (req.method === 'GET' && path.startsWith('/assets/')) {
    const rel = decodeURIComponent(path.slice(8)).replace(/\\/g, '/').replace(/\.\./g, '');
    const ASSET_MIME = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.svg': 'image/svg+xml',
      '.ico': 'image/x-icon',
    };
    const ext = rel.includes('.') ? rel.slice(rel.lastIndexOf('.')).toLowerCase() : '';
    if (rel && ext && ASSET_MIME[ext] && !rel.startsWith('/')) {
      const filePath = join(WEBAPP, 'assets', rel);
      if (serveWebappFile(res, filePath, ASSET_MIME[ext])) return;
      err(res, `Not found: ${path}`, 404);
      return;
    }
  }

  if (req.method === 'GET' && STATIC[path]) {
    const { file, mime } = STATIC[path];
    if (serveWebappFile(res, file, mime)) return;
    err(res, `Not found: ${path}`, 404);
    return;
  }

  // ── GET /api/personas ──────────────────────────────
  if (req.method === 'GET' && path === '/api/personas') {
    try {
      const { listPersonas } = await import('./skills/personas.js');
      json(res, { personas: listPersonas() });
    } catch (e) { err(res, e.message || 'Failed to list personas'); }
    return;
  }

  // ── POST /api/blog ──────────────────────────────
  // Generate only — saves draft to Supabase, does NOT publish to platforms.
  if (req.method === 'POST' && path === '/api/blog') {
    try {
      const input = await readBody(req);
      if (!input.topic) { err(res, 'topic is required', 400); return; }

      // ── Approval gate ─────────────────────────────────────────────────────
      // initiatedBy === 'user'  (default) → Boss is driving from the blog publisher.
      //   No approval needed. Generate and return immediately.
      // initiatedBy === 'agent' → An agent (Nexus/Aether) is trying to push a post.
      //   Must pause, fire WhatsApp to Boss, and wait for explicit YES.
      const initiatedBy = (input.initiatedBy || 'user').toLowerCase();

      if (initiatedBy === 'agent') {
        console.log(`[PathGuru] Agent-initiated blog — routing through approval gate`);
        const { createApprovalRequest } = await import('./skills/approvalGate.js');
        const { approvalId, whatsappSent } = await createApprovalRequest({
          approvalType: 'blog_post',
          subject:      `Blog post approval — ${input.topic.slice(0, 60)}`,
          detail: [
            `An agent wants to write and publish a blog post.`,
            ``,
            `📌 *Topic:* ${input.topic}`,
            `✍️  *Author:* ${input.author || 'Not specified — please confirm'}`,
            `🎯 *Tone:* ${input.tone || 'Not specified'}`,
            `👥 *Audience:* ${input.audience || 'Not specified'}`,
          ].join('\n'),
          payload: { ...input, platforms: [] },
        });
        json(res, {
          status:      'pending_approval',
          approvalId,
          whatsappSent,
          message:     'Approval request sent to Boss via WhatsApp. Nothing will be written until Boss confirms.',
        });
        return;
      }

      // User-initiated — proceed immediately, no gate needed
      console.log(`[PathGuru] Generating blog post: "${input.topic}"`);
      const result = await generateAndPublishBlogPost({ ...input, platforms: [] });
      json(res, result);
    } catch (e) { err(res, e.message || 'Blog generation failed'); }
    return;
  }

  // ── POST /api/blog/publish ───────────────────────
  // Publish-only — user has reviewed the draft and approved it.
  // Accepts: { post, html, platforms, postId, featuredImageUrl }
  if (req.method === 'POST' && path === '/api/blog/publish') {
    try {
      const body = await readBody(req);
      if (!body.post || !body.html) { err(res, 'post and html are required', 400); return; }
      if (!Array.isArray(body.platforms) || body.platforms.length === 0) {
        err(res, 'Select at least one publish destination', 400); return;
      }
      console.log(`[PathGuru] Publishing approved post: "${body.post.title}"`);
      const result = await publishBlogPost(body);
      json(res, result);
    } catch (e) { err(res, e.message || 'Publish failed'); }
    return;
  }

  // ═══════════════════════════════════════════════════
  // BLOG CMS API — proxied to DigiFusion CMS
  // Posts are stored in DigiFusion. PathGuru reads/writes via cmsClient
  // so a single Supabase (DigiFusion's) is the source of truth.
  // NOTE: per-post operations use slug as the identifier.
  // ═══════════════════════════════════════════════════

  // ── POST /api/posts — create post in Supabase + DigiFusion ──────────
  // Used by the publish-html-post script (and any other non-AI publish path)
  // to save a pre-built post to BOTH stores, the same way the AI pipeline does.
  if (req.method === 'POST' && path === '/api/posts') {
    try {
      const body = await readBody(req);
      if (!body.title || !body.slug) { err(res, 'title and slug are required', 400); return; }

      const wordCount   = body.word_count || 0;
      const readingTime = body.reading_time_minutes || Math.max(1, Math.round(wordCount / 200));
      const skipCms     = body._skipCms === true;
      const skipDb      = body._skipDb  === true;

      // 1 — Save to Supabase (internal record, powers dashboard/analytics)
      let supabaseResult = null;
      if (!skipDb) try {
        supabaseResult = await dbCreatePost({
          title:               body.title,
          slug:                body.slug,
          excerpt:             body.excerpt             || '',
          content:             body.content             || '',
          postType:            body.post_type           || 'article',
          metaDescription:     body.meta_description    || '',
          focusKeyword:        body.focus_keyword       || '',
          featuredImageUrl:    body.featured_image_url  || null,
          featuredImageCredit: body.featured_image_credit || '',
          socialCaption:       body.social_caption      || '',
          linkedinCaption:     body.linkedin_caption    || '',
          categories:          body.categories          || [],
          tags:                body.tags                || [],
          authorName:          body.author_name         || null,
          readingTimeMinutes:  readingTime,
          wordCount,
          status:              body.status              || 'draft',
        });
      } catch (sbErr) {
        console.warn('[POST /api/posts] Supabase save failed:', sbErr.message);
      }

      // 2 — Upsert to DigiFusion CMS (public-facing store)
      let cmsResult = null;
      if (!skipCms) cmsResult = await cmsClient.upsertPost({
        title:                 body.title,
        slug:                  body.slug,
        excerpt:               body.excerpt             || '',
        content:               body.content             || '',
        post_type:             body.post_type           || 'article',
        status:                body.status              || 'draft',
        meta_description:      body.meta_description    || '',
        focus_keyword:         body.focus_keyword       || '',
        featured_image_url:    body.featured_image_url  || null,
        featured_image_credit: body.featured_image_credit || '',
        social_caption:        body.social_caption      || '',
        linkedin_caption:      body.linkedin_caption    || '',
        categories:            body.categories          || [],
        tags:                  body.tags                || [],
        author_name:           body.author_name         || null,
        reading_time_minutes:  readingTime,
        word_count:            wordCount,
      });

      json(res, {
        ok:        true,
        skippedCms: skipCms,
        skippedDb:  skipDb,
        supabase:  supabaseResult?.data  || null,
        cms:       cmsResult?.data       || cmsResult || null,
        slug:      body.slug,
      });
    } catch (e) { err(res, e.message || 'Failed to create post'); }
    return;
  }

  // ── GET /api/posts ───────────────────────────────
  if (req.method === 'GET' && path === '/api/posts') {
    try {
      const status   = url.searchParams.get('status')   || undefined;
      const postType = url.searchParams.get('postType') || undefined;
      const per_page = parseInt(url.searchParams.get('limit') || '50', 10);
      const page     = parseInt(url.searchParams.get('page')  || '1',  10);

      const params = { per_page, page };
      if (status)   params.status    = status;
      if (postType) params.post_type = postType;

      const result = await cmsClient.listPosts(params);
      // cmsClient returns { ok: true, data: { posts, pagination } }
      const posts      = result?.data?.posts      || [];
      const pagination = result?.data?.pagination || {};

      // Expose slug as `id` so per-item actions (publish/delete/preview)
      // can use it as a lookup key against DigiFusion's slug-based API.
      const mapped = posts.map(p => ({ ...p, id: p.slug }));

      json(res, {
        posts: mapped,
        pagination: {
          page:       pagination.page       || page,
          perPage:    pagination.per_page   || per_page,
          total:      pagination.total      || 0,
          totalPages: pagination.total_pages || 1,
        },
      });
    } catch (e) { err(res, e.message || 'Failed to load posts', 500); }
    return;
  }

  // ── GET /api/posts/:slug ─────────────────────────
  const postsMatch = path.match(/^\/api\/posts\/([^/]+)$/);
  if (req.method === 'GET' && postsMatch) {
    try {
      const slug   = decodeURIComponent(postsMatch[1]);
      const result = await cmsClient.getPost(slug);
      json(res, result?.data || result);
    } catch (e) { err(res, e.message || 'Post not found', 404); }
    return;
  }

  // ── PATCH /api/posts/:slug/publish ───────────────
  const publishMatch = path.match(/^\/api\/posts\/([^/]+)\/publish$/);
  if (req.method === 'PATCH' && publishMatch) {
    try {
      const slug   = decodeURIComponent(publishMatch[1]);
      const result = await cmsClient.publishPost(slug);
      json(res, result?.data || result);
    } catch (e) { err(res, e.message || 'Failed to publish post', 500); }
    return;
  }

  // ── PATCH /api/posts/:slug/unpublish ─────────────
  const unpublishMatch = path.match(/^\/api\/posts\/([^/]+)\/unpublish$/);
  if (req.method === 'PATCH' && unpublishMatch) {
    try {
      const slug   = decodeURIComponent(unpublishMatch[1]);
      const result = await cmsClient.unpublishPost(slug);
      json(res, result?.data || result);
    } catch (e) { err(res, e.message || 'Failed to unpublish post', 500); }
    return;
  }

  // ── PUT /api/posts/:id — update post (Supabase + DigiFusion) ────
  if (req.method === 'PUT' && postsMatch) {
    try {
      const id   = decodeURIComponent(postsMatch[1]);
      const body = await readBody(req);
      const results = {};

      // 1. Update Supabase
      const sbResult = await dbUpdatePost(id, body);
      if (sbResult?.error) console.warn('[PUT /api/posts] Supabase update warning:', sbResult.error);
      else results.supabase = sbResult;

      // 2. Upsert DigiFusion CMS (uses slug from body or id fallback)
      if (!body._skipCms) {
        const lookupSlug = body.slug || id;
        let status = body.status || body.post_status;
        if (!status) {
          try {
            const existing = await cmsClient.getPost(lookupSlug);
            const post = existing?.data || existing;
            status = post?.status || 'draft';
          } catch {
            status = 'draft';
          }
        }
        const cmsPayload = {
          slug:             lookupSlug,
          title:            body.title,
          content:          body.content,
          excerpt:          body.excerpt          || '',
          meta_description: body.metaDescription  || body.meta_description || '',
          focus_keyword:    body.focusKeyword      || body.focus_keyword    || '',
          featured_image_url:    body.featured_image_url  || body.featuredImageUrl  || null,
          featured_image_credit: body.featured_image_credit || body.featuredImageCredit || '',
          post_type:        body.postType          || body.post_type        || 'article',
          status,
          author_name:      body.authorName        || body.author_name      || '',
          word_count:       body.wordCount         || body.word_count,
          reading_time_minutes: body.readingTime   || body.reading_time_minutes,
        };
        try {
          const cmsRes = await cmsClient.upsertPost(cmsPayload);
          results.cms = cmsRes?.data || cmsRes;
        } catch (cmsErr) {
          console.warn('[PUT /api/posts] CMS update warning:', cmsErr.message);
          results.cmsError = cmsErr.message;
        }
      }

      json(res, { ok: true, ...results });
    } catch (e) { err(res, e.message || 'Failed to update post', 500); }
    return;
  }

  // ── DELETE /api/posts/:slug ──────────────────────
  if (req.method === 'DELETE' && postsMatch) {
    try {
      const slug = decodeURIComponent(postsMatch[1]);
      await cmsClient.archivePost(slug);
      json(res, { success: true });
    } catch (e) { err(res, e.message || 'Failed to delete post', 500); }
    return;
  }

  // ═══════════════════════════════════════════════════
  // SHOP PROXY — forwards to DigiFusion CMS API
  // Browser → PathGuru backend → DigiFusion /api/cms/*
  // Token stays server-side, never exposed to the browser.
  // ═══════════════════════════════════════════════════

  // ── GET /api/shop/products ───────────────────────
  if (req.method === 'GET' && path === '/api/shop/products') {
    try {
      const params = Object.fromEntries(url.searchParams.entries());
      const result = await cmsClient.listProducts(params);
      json(res, result);
    } catch (e) { err(res, e.message, e.status || 502); }
    return;
  }

  // ── POST /api/shop/products ──────────────────────
  if (req.method === 'POST' && path === '/api/shop/products') {
    try {
      const body   = await readBody(req);
      const result = await cmsClient.createProduct(body);
      json(res, result);
    } catch (e) { err(res, e.message, e.status || 502); }
    return;
  }

  // ── PUT /api/shop/products/:id ───────────────────
  const shopProductMatch = path.match(/^\/api\/shop\/products\/([^/]+)$/);
  if (req.method === 'PUT' && shopProductMatch) {
    try {
      const body   = await readBody(req);
      const result = await cmsClient.updateProduct(shopProductMatch[1], body);
      json(res, result);
    } catch (e) { err(res, e.message, e.status || 502); }
    return;
  }

  // ── DELETE /api/shop/products/:id ────────────────
  if (req.method === 'DELETE' && shopProductMatch) {
    try {
      const result = await cmsClient.updateProduct(shopProductMatch[1], { active: false });
      json(res, result);
    } catch (e) { err(res, e.message, e.status || 502); }
    return;
  }

  // ── GET /api/shop/subscriptions ──────────────────
  if (req.method === 'GET' && path === '/api/shop/subscriptions') {
    try {
      const result = await cmsClient.getSubscriptions();
      json(res, result);
    } catch (e) { err(res, e.message, e.status || 502); }
    return;
  }

  // ── GET /api/shop/bookings ───────────────────────
  if (req.method === 'GET' && path === '/api/shop/bookings') {
    try {
      const params = Object.fromEntries(url.searchParams.entries());
      const result = await cmsClient.listBookings(params);
      json(res, result);
    } catch (e) { err(res, e.message, e.status || 502); }
    return;
  }

  // ── GET /api/shop/orders ─────────────────────────
  if (req.method === 'GET' && path === '/api/shop/orders') {
    try {
      const params = Object.fromEntries(url.searchParams.entries());
      const result = await cmsClient.listOrders(params);
      json(res, result);
    } catch (e) { err(res, e.message, e.status || 502); }
    return;
  }

  // ── POST /api/shop/orders/:id/mark-paid ──────────
  const shopMarkPaidMatch = path.match(/^\/api\/shop\/orders\/([^/]+)\/mark-paid$/);
  if (req.method === 'POST' && shopMarkPaidMatch) {
    try {
      const result = await cmsClient.markOrderPaid(shopMarkPaidMatch[1]);
      json(res, result);
    } catch (e) { err(res, e.message, e.status || 502); }
    return;
  }

  // ── POST /api/shop/orders/:id/refund ─────────────
  const shopRefundMatch = path.match(/^\/api\/shop\/orders\/([^/]+)\/refund$/);
  if (req.method === 'POST' && shopRefundMatch) {
    try {
      const body   = await readBody(req);
      const result = await cmsClient.refundOrder(shopRefundMatch[1], body);
      json(res, result);
    } catch (e) { err(res, e.message, e.status || 502); }
    return;
  }

  // ── GET /api/shop/analytics ──────────────────────
  if (req.method === 'GET' && path === '/api/shop/analytics') {
    try {
      const range  = url.searchParams.get('range') || '30d';
      const result = await cmsClient.getAnalytics(range);
      json(res, result);
    } catch (e) { err(res, e.message, e.status || 502); }
    return;
  }

  // ── GET /api/shop/analytics/pageviews ────────────
  if (req.method === 'GET' && path === '/api/shop/analytics/pageviews') {
    try {
      const range  = url.searchParams.get('range') || '30d';
      const result = await cmsClient.getPageviewAnalytics(range);
      json(res, result);
    } catch (e) { err(res, e.message, e.status || 502); }
    return;
  }

  // ── GET /api/shop/settings/terms ─────────────────
  if (req.method === 'GET' && path === '/api/shop/settings/terms') {
    try {
      const result = await cmsClient.getTerms();
      json(res, result);
    } catch (e) { err(res, e.message, e.status || 502); }
    return;
  }

  // ── PUT /api/shop/settings/terms ─────────────────
  if (req.method === 'PUT' && path === '/api/shop/settings/terms') {
    try {
      const body   = await readBody(req);
      const result = await cmsClient.saveTerms(body.content || '');
      json(res, result);
    } catch (e) { err(res, e.message, e.status || 502); }
    return;
  }

  // ── GET /api/shop/settings/shipping ──────────────
  if (req.method === 'GET' && path === '/api/shop/settings/shipping') {
    try {
      const result = await cmsClient.getShipping();
      json(res, result);
    } catch (e) { err(res, e.message, e.status || 502); }
    return;
  }

  // ── PUT /api/shop/settings/shipping ──────────────
  if (req.method === 'PUT' && path === '/api/shop/settings/shipping') {
    try {
      const body   = await readBody(req);
      const result = await cmsClient.saveShipping(body);
      json(res, result);
    } catch (e) { err(res, e.message, e.status || 502); }
    return;
  }

  // ── GET /api/shop/vektor/users ───────────────────
  // Proxy to Vektor admin API.
  // • In-memory cache (TTL 10 min) for the current process
  // • R2-persisted cache (cache/vektor-users.json) survives Render restarts
  // • Auto-retry up to 3× on 429/503 (Render free-tier cold start) with 4 s backoff
  // • Falls back to last-known R2 snapshot rather than surfacing an error
  if (req.method === 'GET' && path === '/api/shop/vektor/users') {
    const adminKey   = process.env.VEKTOR_ADMIN_KEY;
    const serviceKey = process.env.VEKTOR_SERVICE_KEY;
    if (!adminKey || !serviceKey) { err(res, 'Vektor keys not set in environment', 500); return; }

    const now   = Date.now();
    const sleep = ms => new Promise(r => setTimeout(r, ms));

    // 1. Serve in-memory cache if still fresh
    if (_vektorUsersCache && (now - _vektorUsersCacheTs) < VEKTOR_CACHE_TTL) {
      json(res, _vektorUsersCache); return;
    }

    let lastStatus = null;
    let lastError  = null;

    // 2. Try to fetch fresh data from Vektor, with retries on cold-start responses
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const vRes = await fetch('https://vektor-xr-1.onrender.com/admin/users', {
          headers: { 'x-api-key': serviceKey, 'x-admin-secret': adminKey },
          signal:  AbortSignal.timeout(35_000), // Render free-tier cold start takes up to ~30 s
        });
        lastStatus = vRes.status;

        if (vRes.status === 429 || vRes.status === 503) {
          if (attempt < 3) { await sleep(4_000); continue; }
          break; // exhausted — fall through to stale cache
        }

        if (!vRes.ok) { lastError = `Vektor API returned ${vRes.status}`; break; }

        // Success — update in-memory cache and persist to R2
        const data          = await vRes.json();
        _vektorUsersCache   = data;
        _vektorUsersCacheTs = now;
        putJsonCache(VEKTOR_R2_KEY, { ...data, _cachedAt: now }).catch(() => {}); // fire-and-forget
        json(res, data);
        return;

      } catch (e) {
        lastError = e.message || 'Network error';
        if (attempt < 3) { await sleep(4_000); continue; }
        break;
      }
    }

    // 3. All live attempts failed — try R2 snapshot first, then in-memory stale
    let stale = _vektorUsersCache;
    if (!stale) {
      try { stale = await getJsonCache(VEKTOR_R2_KEY); } catch {}
      if (stale) { _vektorUsersCache = stale; _vektorUsersCacheTs = stale._cachedAt ?? 0; }
    }

    if (stale) {
      const reason = lastStatus === 429 ? 'rate_limited' : (lastError || `status_${lastStatus}`);
      json(res, { ...stale, _stale: true, _staleReason: reason });
    } else {
      const msg = lastStatus === 429
        ? 'Vektor is warming up — please refresh in a moment.'
        : (lastError || `Vektor API returned ${lastStatus}`);
      err(res, msg, lastStatus || 502);
    }
    return;
  }

  // ── PATCH /api/shop/vektor/plan ──────────────────
  // Proxy plan changes to Vektor admin API (avoids browser CORS).
  if (req.method === 'PATCH' && path === '/api/shop/vektor/plan') {
    const adminKey   = process.env.VEKTOR_ADMIN_KEY;
    const serviceKey = process.env.VEKTOR_SERVICE_KEY;
    if (!adminKey || !serviceKey) { err(res, 'Vektor keys not set in environment', 500); return; }
    try {
      const body = await readBody(req);
      if (!body.email || !body.plan) { err(res, 'email and plan required', 400); return; }
      const vRes = await fetch('https://vektor-xr-1.onrender.com/admin/users/plan', {
        method:  'PATCH',
        headers: {
          'Content-Type':   'application/json',
          'x-api-key':      serviceKey,
          'x-admin-secret': adminKey,
        },
        body: JSON.stringify({ email: body.email, plan: body.plan }),
        signal: AbortSignal.timeout(35_000),
      });
      const data = await vRes.json().catch(() => ({}));
      if (!vRes.ok) { err(res, data.error || `Vektor API returned ${vRes.status}`, vRes.status); return; }
      _vektorUsersCache   = null;
      _vektorUsersCacheTs = 0;
      json(res, data);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ═══════════════════════════════════════════════════
  // MEDIA LIBRARY — Cloudflare R2 blog-media/ prefix
  // ═══════════════════════════════════════════════════

  // ── GET /api/media/list ──────────────────────────
  if (req.method === 'GET' && path === '/api/media/list') {
    try {
      const assets = await listMediaAssets();
      json(res, { assets });
    } catch (e) { err(res, e.message || 'Failed to list media'); }
    return;
  }

  // ── POST /api/media/upload ───────────────────────
  // Expects raw binary body with ?filename=xxx&type=image/jpeg
  if (req.method === 'POST' && path === '/api/media/upload') {
    try {
      const filename    = url.searchParams.get('filename') || 'upload.bin';
      const contentType = url.searchParams.get('type')     || 'application/octet-stream';
      const body        = await readRawBody(req);
      if (!body.length) { err(res, 'Empty upload body', 400); return; }
      const asset = await uploadMediaAsset(filename, body, contentType);
      json(res, asset, 201);
    } catch (e) { err(res, e.message || 'Upload failed'); }
    return;
  }

  // ── GET /api/media/:key — stream blog-media asset (writer preview + public fallback) ──
  const mediaFileMatch = path.match(/^\/api\/media\/(.+)$/);
  if (req.method === 'GET' && mediaFileMatch) {
    try {
      const key = decodeURIComponent(mediaFileMatch[1]);
      if (!key.startsWith('blog-media/')) { err(res, 'Forbidden', 403); return; }
      const { body, contentType } = await fetchMediaObject(key);
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'public, max-age=86400',
      });
      res.end(body);
    } catch (e) { err(res, e.message || 'Not found', 404); }
    return;
  }

  // ── DELETE /api/media/:key* ──────────────────────
  // key may contain slashes (e.g. blog-media/123-file.jpg) — URL-encoded
  const mediaDeleteMatch = path.match(/^\/api\/media\/(.+)$/);
  if (req.method === 'DELETE' && mediaDeleteMatch) {
    try {
      const key    = decodeURIComponent(mediaDeleteMatch[1]);
      const result = await deleteMediaAsset(key);
      json(res, result);
    } catch (e) { err(res, e.message || 'Delete failed'); }
    return;
  }

  // ═══════════════════════════════════════════════════
  // AGENT NETWORK — /api/agents/*
  // ═══════════════════════════════════════════════════

  // ── POST /api/agents/:agentId/run  (and /task alias) ───────────────────────
  // Dispatch a task to a specific agent. Body is the task instruction object.
  // Example: POST /api/agents/atlas/run  { action: 'research', topic: 'SaaS BD' }
  //          POST /api/agents/synthesizer/task  { action: 'ingest_all' }
  const agentRunMatch = path.match(/^\/api\/agents\/([\w-]+)\/(run|task)$/);
  if (req.method === 'POST' && agentRunMatch) {
    const agentId = agentRunMatch[1];
    const agent   = AGENTS[agentId];
    if (!agent) { err(res, `Unknown agent: ${agentId}`, 404); return; }
    try {
      const body   = await readBody(req);
      const result = await agent.run(body);
      json(res, result);
    } catch (e) { err(res, e.message || 'Agent run failed', 500); }
    return;
  }

  // ── POST /api/agents/nexus/orchestrate ───────────────────────────────────
  // Send a natural-language instruction — Nexus decomposes and routes it.
  if (req.method === 'POST' && path === '/api/agents/nexus/orchestrate') {
    try {
      const { instruction, priority, researchBrief, nextStep } = await readBody(req);
      if (!instruction) { err(res, 'instruction required', 400); return; }
      const result = await nexus.orchestrate(instruction, { priority, researchBrief, nextStep });
      json(res, result);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/agents/status ───────────────────────────────────────────────
  // Live snapshot of all agents and their active tasks.
  if (req.method === 'GET' && path === '/api/agents/status') {
    try {
      const status = await nexus.getNetworkStatus();
      json(res, status);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/tasks ───────────────────────────────────────────────
  // Create a manual task and optionally dispatch it to an agent immediately.
  // Body: { title, description, agent_id, priority, type, due_at }
  if (req.method === 'POST' && path === '/api/agents/tasks') {
    try {
      const body = await readBody(req);
      const { title, description, agent_id, priority = 3, type = 'general', due_at } = body;
      if (!title) { err(res, 'title is required', 400); return; }

      const db = getSupabase();
      if (!db) {
        err(res, 'Task storage unavailable — configure SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY on Render', 503);
        return;
      }
      const { RUNNABLE_AGENT_IDS, kickJobRunner } = await import('./skills/jobRunner.js');
      const runnable = Boolean(agent_id && RUNNABLE_AGENT_IDS.includes(agent_id));
      const taskRow = {
        title,
        description:  description || null,
        agent_id:     agent_id    || null,
        created_by:   'team',
        status:       'pending',
        priority:     Math.min(5, Math.max(1, parseInt(priority, 10) || 3)),
        type:         type || 'general',
        due_at:       due_at || null,
        input:        description ? { instruction: description } : null,
        // Assigned to a real agent → the job runner claims it (durable, retried,
        // dead-lettered), instead of a fire-and-forget promise a restart loses.
        runnable,
      };
      const { data, error: dbErr } = await db.from('tasks').insert(taskRow).select().single();
      if (dbErr) { err(res, dbErr.message, 500); return; }
      if (runnable) kickJobRunner();

      // Nexus acknowledges task creation to owner via WhatsApp SMS only (no Chrome push)
      const agentLabel    = agent_id ? agent_id.charAt(0).toUpperCase() + agent_id.slice(1) : 'Unassigned';
      const priorityMap   = { 1: '🔴 Critical', 2: '🟠 High', 3: '🟡 Normal', 4: '🟢 Low', 5: '⚪ Minimal' };
      const priorityLabel = priorityMap[taskRow.priority] || 'Normal';
      const waMessage     = `✅ *Task Logged — Nexus*\n\n*${title}*\n• Agent: ${agentLabel}\n• Priority: ${priorityLabel}\n• Type: ${type}${description ? `\n• Brief: ${description.slice(0, 150)}` : ''}`;
      _notifyOwnerWhatsApp(waMessage)
        .catch(e => console.warn('[Server] Nexus WhatsApp task-ack failed:', e.message));

      json(res, { success: true, task: data });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/tasks/purge — permanently remove old tasks ─────────────────
  // Operator-gated via the default /api gate. Body: { before?, statuses?, dryRun?, allowPending? }
  if (req.method === 'POST' && path === '/api/tasks/purge') {
    try {
      const body = await readBody(req);
      const { resolvePurgeParams, isPurgeAllowed, countTasksToPurge, purgeTasks } = await import('./skills/taskPurge.js');
      const { statuses, before } = resolvePurgeParams({ before: body.before, statuses: body.statuses });
      if (Number.isNaN(before.getTime())) { err(res, 'before must be a valid ISO date', 400); return; }
      if (!isPurgeAllowed(statuses, body.allowPending)) {
        err(res, 'Refusing to purge pending tasks without allowPending: true', 400);
        return;
      }

      const db = getSupabase();
      if (!db) { err(res, 'Supabase not configured', 503); return; }

      if (body.dryRun === true) {
        const wouldRemove = await countTasksToPurge(db, { before, statuses });
        json(res, { removed: 0, wouldRemove, dryRun: true, before: before.toISOString(), statuses });
        return;
      }

      const removed = await purgeTasks(db, { before, statuses });
      json(res, { removed, before: before.toISOString(), statuses });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/agents/tasks ────────────────────────────────────────────────
  // Task history with optional ?agent=atlas&status=completed&limit=30 filters
  if (req.method === 'GET' && path === '/api/agents/tasks') {
    try {
      const agentId = url.searchParams.get('agent')  || null;
      const status  = url.searchParams.get('status') || null;
      const limit   = parseInt(url.searchParams.get('limit')  || '30', 10);
      const offset  = parseInt(url.searchParams.get('offset') || '0',  10);
      const result  = await nexus.getTaskHistory({ agentId, status, limit, offset });
      json(res, result);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/agents/synthesizer/debug-r2 ────────────────────────────────
  // Diagnostic: shows which env vars are present and attempts an R2 listing.
  // Returns env key names (never values) + raw API response for debugging.
  if (req.method === 'GET' && path === '/api/agents/synthesizer/debug-r2') {
    const accountId = (process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
    const bucket    = (process.env.CLOUDFLARE_R2_BUCKET  || process.env.R2_BUCKET_NAME || '').trim();
    const apiToken  = (process.env.CLOUDFLARE_API_TOKEN  || '').trim();
    const s3Key     = (process.env.R2_ACCESS_KEY_ID      || process.env.CLOUDFLARE_R2_ACCESS_KEY_ID || '').trim();
    const s3Secret  = (process.env.R2_SECRET_ACCESS_KEY  || process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY || '').trim();

    const envReport = {
      CLOUDFLARE_ACCOUNT_ID:  accountId  ? `set (${accountId.length} chars)` : 'MISSING',
      CLOUDFLARE_R2_BUCKET:   process.env.CLOUDFLARE_R2_BUCKET   ? `set → "${process.env.CLOUDFLARE_R2_BUCKET}"` : 'not set',
      R2_BUCKET_NAME:         process.env.R2_BUCKET_NAME         ? `set → "${process.env.R2_BUCKET_NAME}"` : 'not set',
      CLOUDFLARE_API_TOKEN:   apiToken   ? `set (${apiToken.length} chars)` : 'MISSING',
      R2_ACCESS_KEY_ID:       s3Key      ? `set (${s3Key.length} chars)`    : 'not set',
      R2_SECRET_ACCESS_KEY:   s3Secret   ? 'set' : 'not set',
      resolvedBucket:         bucket     || 'NONE — neither CLOUDFLARE_R2_BUCKET nor R2_BUCKET_NAME is set!',
    };

    // Test S3 listing (preferred path) if credentials are available
    let s3Test = null;
    if (accountId && bucket && s3Key && s3Secret) {
      try {
        const { synthesizer: _syn } = await import('./agents/synthesizer.js');
        // We can't call the private helper directly, so just try ingestAll with limit=0 dry-run
        // Instead, manually do a small S3 list to verify credentials
        const { createHash, createHmac } = await import('crypto');
        const now      = new Date();
        const amzDate  = now.toISOString().replace(/[:-]|\.\d{3}/g, '').slice(0, 15) + 'Z';
        const dateStamp = amzDate.slice(0, 8);
        const host     = `${accountId}.r2.cloudflarestorage.com`;
        const path_    = `/${bucket}`;
        const qparams  = `list-type=2&max-keys=5&prefix=knowledge%2F`;
        const payloadHash = createHash('sha256').update('').digest('hex');
        const hdrs = { host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
        const sortedHdrs = Object.keys(hdrs).sort();
        const canonicalHeaders = sortedHdrs.map(k => `${k}:${hdrs[k]}\n`).join('');
        const signedHeaders = sortedHdrs.join(';');
        const canonicalRequest = ['GET', path_, qparams, canonicalHeaders, signedHeaders, payloadHash].join('\n');
        const credScope = `${dateStamp}/auto/s3/aws4_request`;
        const strToSign = ['AWS4-HMAC-SHA256', amzDate, credScope, createHash('sha256').update(canonicalRequest).digest('hex')].join('\n');
        const kDate    = createHmac('sha256', 'AWS4' + s3Secret).update(dateStamp).digest();
        const kRegion  = createHmac('sha256', kDate).update('auto').digest();
        const kService = createHmac('sha256', kRegion).update('s3').digest();
        const kSigning = createHmac('sha256', kService).update('aws4_request').digest();
        const signature = createHmac('sha256', kSigning).update(strToSign).digest('hex');
        const auth = `AWS4-HMAC-SHA256 Credential=${s3Key}/${credScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
        const s3Url = `https://${host}${path_}?${qparams}`;
        const s3r = await fetch(s3Url, { headers: { ...hdrs, Authorization: auth } });
        const s3body = await s3r.text();
        const keys = [...s3body.matchAll(/<Key>([^<]+)<\/Key>/g)].map(m => m[1]);
        s3Test = { status: s3r.status, objectsFound: keys.length, sampleKeys: keys.slice(0, 5) };
      } catch (e) {
        s3Test = { error: e.message };
      }
    } else {
      s3Test = { skipped: 'S3 credentials not set — add R2_ACCESS_KEY_ID + R2_SECRET_ACCESS_KEY on Render' };
    }

    // Also test REST API (for reference — expected to 401 unless you have a dashboard token)
    let restTest = null;
    if (accountId && bucket && apiToken) {
      try {
        const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/r2/buckets/${encodeURIComponent(bucket)}/objects?prefix=knowledge%2F&limit=5`;
        const r = await fetch(url, { headers: { Authorization: `Bearer ${apiToken}` } });
        const body = await r.text();
        restTest = { status: r.status, note: r.status === 401 ? 'Expected — CLOUDFLARE_API_TOKEN is not a dashboard REST token' : 'OK', body: body.slice(0, 200) };
      } catch (e) {
        restTest = { error: e.message };
      }
    }

    json(res, { env: envReport, s3Test, restTest });
    return;
  }

  // ── GET /api/agents/synthesizer/knowledge-stats ──────────────────────────
  // Returns the count, domain breakdown, and recent entries in the knowledge_base.
  if (req.method === 'GET' && path === '/api/agents/synthesizer/knowledge-stats') {
    try {
      const { getSupabase: _kdb } = await import('./supabaseClient.js');
      const db = _kdb();
      if (!db) { json(res, { error: 'Supabase not configured' }, 503); return; }

      // Total count
      const { count: total } = await db.from('knowledge_base').select('*', { count: 'exact', head: true });

      // Count per domain — must set limit > 1000 to avoid Supabase default cap
      const { data: domainRows } = await db.from('knowledge_base').select('domain').order('domain').limit(20000);
      const domainCounts = {};
      for (const row of (domainRows || [])) {
        domainCounts[row.domain] = (domainCounts[row.domain] || 0) + 1;
      }

      // Unique PDFs ingested — same high limit
      const { data: sourceRows } = await db.from('knowledge_base').select('source_key').order('source_key').limit(20000);
      const uniqueSources = [...new Set((sourceRows || []).map(r => r.source_key))];

      // 5 most recent entries
      const { data: recent } = await db.from('knowledge_base')
        .select('id, title, domain, source_name, relevance_score, created_at')
        .order('created_at', { ascending: false })
        .limit(5);

      json(res, {
        totalUnits:      total || 0,
        uniquePDFs:      uniqueSources.length,
        domainCounts,
        ingestedSources: uniqueSources,
        recentEntries:   recent || [],
        status: (total || 0) > 0 ? '✅ Knowledge base populated' : '⚠️ Knowledge base is empty',
      });
    } catch (e) {
      json(res, { error: e.message }, 500);
    }
    return;
  }

  // ── GET /api/agents/tasks/:taskId ───────────────────────────────────────
  // Poll a single task by its Supabase UUID — used by the frontend to track
  // long-running agent jobs (ingest, research, synthesis, etc.)
  const taskPollMatch = path.match(/^\/api\/agents\/tasks\/([\w-]+)$/);
  if (req.method === 'GET' && taskPollMatch) {
    const taskId = taskPollMatch[1];
    try {
      const { getSupabase: _db3 } = await import('./supabaseClient.js');
      const db = _db3();
      if (!db) { err(res, 'Supabase not configured', 503); return; }
      const { data, error } = await db
        .from('tasks')
        .select('*')
        .eq('id', taskId)
        .single();
      if (error || !data) { err(res, 'Task not found', 404); return; }

      // Normalise status: Supabase uses 'in_progress'/'completed', frontend also checks 'done'
      const status = data.status === 'completed' ? 'done' : data.status;

      // Extract a readable result string from the JSONB output blob
      const raw = data.output || {};
      let result = null;
      if (typeof raw.result === 'string')       result = raw.result;
      else if (typeof raw.result === 'object')  result = JSON.stringify(raw.result, null, 2);
      else if (typeof raw === 'string')         result = raw;
      else                                       result = JSON.stringify(raw, null, 2);

      json(res, {
        ...data,
        taskId:    data.id,
        status,
        result,
        output:    data.output || null,
        error:     data.error_message || data.error || null,
      });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/agents/report ───────────────────────────────────────────────
  // Generate a status report from Nexus. ?type=daily|weekly|monthly
  if (req.method === 'GET' && path === '/api/agents/report') {
    try {
      const period = url.searchParams.get('period') || 'weekly';
      const report = await nexus.generateStatusReport();
      json(res, { report, period });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  /* ── /api/agents/synthesizer/curated ──────────────────────────────────────
     Curated knowledge: a source read and written up deliberately rather than
     extracted in bulk from a PDF. GET reports what is in the table against
     what is in the repo; POST replaces the table's copy with the repo's.

     The repo is the authority, exactly as it is for prompts. Ingest deletes by
     source key before inserting, so re-running after an edit replaces rather
     than accumulating — three drifting copies of one claim are worse than
     none, because an agent finds one and cannot tell it is stale. */
  if (path === '/api/agents/synthesizer/curated') {
    try {
      const ck = await import('./skills/curatedKnowledge.js');
      if (req.method === 'GET') { json(res, await ck.curatedStatus()); return; }
      if (req.method === 'POST') {
        const body = await readBody(req).catch(() => ({}));
        json(res, await ck.ingestCurated({ key: body?.key || null }));
        return;
      }
    } catch (e) {
      console.error('[Curated]', e.message);
      err(res, e.message, 500);
      return;
    }
  }

  // ── POST /api/agents/synthesizer/ingest ─────────────────────────────────
  // Trigger PDF ingestion. Body: { prefix, domain } or { r2Key, domain }
  if (req.method === 'POST' && path === '/api/agents/synthesizer/ingest') {
    try {
      const { r2Key, prefix, domain } = await readBody(req);
      let result;
      if (r2Key) {
        result = await synthesizer.ingestPDF(r2Key, domain || 'general');
      } else {
        result = await synthesizer.ingestAll(prefix || 'knowledge/', domain || 'general');
      }
      json(res, result);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/firm-ip/library ─────────────────────────────────────────────
  // Unified catalog: operating frameworks (agent DNA) + Intelligence Library (paywalled).
  if (req.method === 'GET' && path === '/api/firm-ip/library') {
    try {
      const { buildFirmIpLibraryCatalog, seedEngagementModelKnowledge } = await import('./skills/firmKnowledge.js');
      const db = getSupabase();
      if (db) await seedEngagementModelKnowledge(db);
      const manifest = await listFirmIpDocuments();
      const catalog = buildFirmIpLibraryCatalog(manifest);
      json(res, catalog);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/agents/synthesizer/frameworks ───────────────────────────────
  // Probe knowledge_base for firm operating frameworks (registry + KB status).
  if (req.method === 'GET' && path === '/api/agents/synthesizer/frameworks') {
    try {
      const result = await synthesizer.getFirmFrameworks();
      json(res, result);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/synthesizer/query ──────────────────────────────────
  // Query the knowledge base. Body: { query, forAgent, domains }
  if (req.method === 'POST' && path === '/api/agents/synthesizer/query') {
    try {
      const { query, forAgent, domains } = await readBody(req);
      if (!query) { err(res, 'query required', 400); return; }
      const answer = await synthesizer.answer(query, forAgent || 'team', domains || []);
      json(res, { answer });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/atlas/research ─────────────────────────────────────
  // Full research + document production. Returns JSON with result text + doc metadata.
  // Body: { topic, docType, docFormat, depth, audience, researchType, client, buildDoc }
  if (req.method === 'POST' && path === '/api/agents/atlas/research') {
    try {
      const body   = await readBody(req);
      const { topic, ...options } = body;
      if (!topic) { err(res, 'topic required', 400); return; }
      const output = await atlas.research(topic, options);
      // Strip the raw buffer from JSON response — use /download for file delivery
      const docMeta = output.document
        ? { filename: output.document.filename, format: output.document.format, hasDoc: true }
        : null;
      json(res, { result: output.result || output, sources: output.sources || [], document: docMeta });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/agents/atlas/download/:filename ─────────────────────────────
  // Serve persisted Atlas DOCX/PDF from R2 (see atlasDeliverables.js).
  const atlasDlMatch = path.match(/^\/api\/agents\/atlas\/download\/(.+)$/);
  if (req.method === 'GET' && atlasDlMatch) {
    try {
      const filename = decodeURIComponent(atlasDlMatch[1]);
      const { getAtlasDocumentByFilename } = await import('./lib/atlasDeliverables.js');
      const doc = await getAtlasDocumentByFilename(filename);
      if (!doc?.buffer) { err(res, 'Document not found or R2 not configured', 404); return; }
      const ct = doc.format === 'pdf'
        ? 'application/pdf'
        : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      res.setHeader('Content-Type', ct);
      res.setHeader('Content-Disposition', `attachment; filename="${doc.filename}"`);
      res.end(doc.buffer);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/atlas/produce-doc ──────────────────────────────────
  // Build a consulting document from provided content (no research step).
  // Body: { content, title, subtitle, docType, format, author, client }
  if (req.method === 'POST' && path === '/api/agents/atlas/produce-doc') {
    try {
      const { buildConsultingDoc, listDocTemplates } = await import('./skills/docBuilder.js');
      const body = await readBody(req);
      if (!body.content || !body.title) { err(res, 'content and title required', 400); return; }
      const doc  = await buildConsultingDoc(body);
      res.setHeader('Content-Type', doc.format === 'docx'
        ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        : doc.format === 'pdf' ? 'application/pdf' : 'text/html');
      res.setHeader('Content-Disposition', `attachment; filename="${doc.filename}"`);
      res.end(doc.buffer);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/atlas/synthesize-playbook ──────────────────────────
  // Phase 1+2+3: Extract → Hybridize → Store agency IP.
  // Body: { title, slug, domain, type, sources[], tagline, access, instruction }
  //   sources: array of framework names e.g. ['McKinsey 7S', 'BCG DAI', 'IBM Garage']
  //   instruction: optional extra guidance for hybridisation
  if (req.method === 'POST' && path === '/api/agents/atlas/synthesize-playbook') {
    try {
      const body = await readBody(req);
      if (!body.title) { err(res, 'title is required', 400); return; }
      const { runIpFactory } = await import('./skills/ipFactory.js');
      const result = await runIpFactory({
        title:              body.title,
        domain:             body.domain || 'business_development',
        type:               body.type || 'playbook',
        sources:            body.sources || [],
        instruction:        body.instruction || '',
        tagline:            body.tagline || '',
        access:             body.access || 'premium',
        promote:            body.promote === true,
        promoteAsOperating: body.promoteAsOperating === true,
        audience:           body.audience,
        industry:           body.industry,
      });
      json(res, { ok: true, entry: result.entry, slug: result.slug, quality: result.quality, promotion: result.promotion, preview: result.preview });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // AETHER — Marketing Studio Routes
  // ══════════════════════════════════════════════════════════════════════════

  // ── GET /api/agents/aether/ops — marketing queue + frameworks snapshot ───
  if (req.method === 'GET' && path === '/api/agents/aether/ops') {
    try {
      json(res, await aether.getMarketingOpsStatus());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/aether/strategy-session ─────────────────────────────
  // Interactive strategy session with note-taking. Aether as co-strategist.
  // Body: { message, sessionId, brand?, topic?, goals? }
  if (req.method === 'POST' && path === '/api/agents/aether/strategy-session') {
    try {
      const body = await readBody(req);
      const { message, sessionId, brand = '', topic = '', goals = '' } = body;
      if (!message) { err(res, 'message is required', 400); return; }
      const sid = sessionId || `session-${Date.now()}`;
      const result = await aether.strategySession(message, sid, { brand, topic, goals });
      json(res, result);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/agents/aether/session-notes/:sessionId ──────────────────────
  // Retrieve all notes and compiled brief from a strategy session.
  const sessionNotesMatch = path.match(/^\/api\/agents\/aether\/session-notes\/([^/]+)$/);
  if (req.method === 'GET' && sessionNotesMatch) {
    try {
      const sessionId = decodeURIComponent(sessionNotesMatch[1]);
      const result = await aether.getSessionNotes(sessionId);
      json(res, result);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/aether/diagnostic ───────────────────────────────────
  // Run the Content Maturity Scorecard for a client.
  // Body: { brand, answers: { q1: 3, q2: 4, ... } | "free text description", context? }
  if (req.method === 'POST' && path === '/api/agents/aether/diagnostic') {
    try {
      const body = await readBody(req);
      const { brand, answers, context = '' } = body;
      if (!brand) { err(res, 'brand is required', 400); return; }
      const result = await aether.runDiagnostic(brand, answers || '', context);
      json(res, result);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/aether/c2c-pipeline ─────────────────────────────────
  // Run the full 4-phase Content-to-Capital Pipeline for a brand.
  // Body: { brand, audience?, goals?, channels?, context? }
  if (req.method === 'POST' && path === '/api/agents/aether/c2c-pipeline') {
    try {
      const body = await readBody(req);
      const { brand, audience, goals, channels, context, topicArea, hubTopic } = body;
      if (!brand) { err(res, 'brand is required', 400); return; }
      const result = await aether.runFullPipeline(brand, { audience, goals, channels, context, topicArea, hubTopic });
      json(res, result);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/aether/framework ────────────────────────────────────
  // Build a proprietary digital media framework using the C2C architecture.
  // Body: { frameworkName, targetAudience?, industry?, instruction? }
  if (req.method === 'POST' && path === '/api/agents/aether/framework') {
    try {
      const body = await readBody(req);
      const { frameworkName, targetAudience, industry, instruction } = body;
      if (!frameworkName) { err(res, 'frameworkName is required', 400); return; }
      const result = await aether.buildDigitalMediaFramework(frameworkName, { targetAudience, industry, instruction });
      json(res, { ok: true, framework: result });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/aether/write-blog ───────────────────────────────────
  // Aether writes a blog derivative (teaser) from Orion research or a stored playbook.
  // Body: { topic, researchBrief? | playbookSlug?, force?, audience?, tone?, wordCount?,
  //         seoKeyword?, niche?, ctaGoal?, personaId?, frameworkId?, publish? (default true) }
  if (req.method === 'POST' && path === '/api/agents/aether/write-blog') {
    try {
      const body = await readBody(req);
      const {
        topic, audience, tone, wordCount, seoKeyword, niche, ctaGoal, personaId,
        voiceNotes, publish = true, researchBrief, playbookSlug, frameworkId, force = false,
      } = body;
      if (!topic?.trim()) { err(res, 'topic is required', 400); return; }

      const { validateBlogDerivativeInput } = await import('./skills/contentAdvocate.js');
      const gate = validateBlogDerivativeInput({ researchBrief, playbookSlug, force });
      if (!gate.ok) { err(res, gate.error, 422); return; }

      let playbookTitle   = '';
      let playbookExcerpt = '';
      if (playbookSlug?.trim()) {
        const pb = await getAgencyPlaybook(playbookSlug.trim());
        if (!pb) { err(res, `Playbook not found: ${playbookSlug}`, 404); return; }
        playbookTitle   = pb.title || playbookSlug;
        const raw       = pb.content ?? pb.body ?? '';
        playbookExcerpt = typeof raw === 'string' ? raw : JSON.stringify(raw);
      }

      // Step 1 — Aether produces raw content grounded in research / playbook IP
      const rawContent = await aether.produceContent('blog post', topic, {
        audience: audience || 'business professionals in digital transformation, automation, or media',
        voiceNotes: voiceNotes || '',
        callToAction: ctaGoal || 'Book a free strategy session at digitafusion.com/agency/booking',
        wordCount: wordCount || 1200,
        stdcStage: 'THINK — consideration and authority-building',
        researchBrief: researchBrief || '',
        playbookTitle,
        playbookExcerpt,
        frameworkId: frameworkId || '',
      });

      const { resolveContentAuthor } = await import('./skills/contentAuthorRegistry.js');
      const { loadContentAuthorSettings } = await import('./skills/contentAuthorSettings.js');
      const authorSettings = await loadContentAuthorSettings().catch(() => ({}));
      const resolvedAuthor = resolveContentAuthor({
        topic,
        niche:         niche || body.domain,
        domain:        body.domain || body.contentDomain,
        category:      body.category,
        authorId:      body.authorId,
        domainAuthors: authorSettings.domainAuthors,
      });

      // Step 2 — Pass through the full blog publisher pipeline (HTML + image + CMS)
      const result = await generateAndPublishBlogPost({
        topic,
        audience,
        tone:           tone || 'authoritative yet accessible',
        seoKeyword:     seoKeyword || topic,
        niche:          niche || resolvedAuthor.contentDomain,
        ctaGoal,
        personaId,
        aetherContent:  rawContent,
        postType:       body.postType || 'article',
        author:         body.author || resolvedAuthor.byline,
        researchBrief:  researchBrief || '',
        playbookSlug:   playbookSlug || '',
        playbookTitle,
        playbookExcerpt,
        frameworkId:    frameworkId || '',
        platforms: publish ? [{
          type:    'digifusion',
          status:  'published',
          siteUrl: process.env.DIGIFUSION_API_URL || 'http://localhost:3000',
        }] : [],
      });

      json(res, { ok: true, ...result, agent: 'aether', published: publish });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // ATLAS — Senior Research Partner & BD Director (Deal Engine)
  // ═══════════════════════════════════════════════════════════════════════════

  // ── POST /api/agents/atlas/strategy-session ───────────────────────────────
  // Interactive BD strategy session with note-taking. Atlas as co-strategist.
  // Body: { message, sessionId, accountName?, dealStage?, context? }
  if (req.method === 'POST' && path === '/api/agents/atlas/strategy-session') {
    try {
      const body = await readBody(req);
      const { message, sessionId, accountName = '', dealStage = '', context = '' } = body;
      if (!message) { err(res, 'message is required', 400); return; }
      const sid = sessionId || `session-${Date.now()}`;
      const result = await atlas.strategySession(message, sid, { accountName, dealStage, context });
      json(res, result);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/agents/atlas/ops — pipeline + BD tools snapshot ─────────────
  if (req.method === 'GET' && path === '/api/agents/atlas/ops') {
    try {
      json(res, await atlas.getBdOpsStatus());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/agents/atlas/session-notes/:sessionId ───────────────────────
  // Retrieve compiled Deal Brief from a strategy session.
  const atlasSessionNotesMatch = path.match(/^\/api\/agents\/atlas\/session-notes\/([^/]+)$/);
  if (req.method === 'GET' && atlasSessionNotesMatch) {
    try {
      const sessionId = decodeURIComponent(atlasSessionNotesMatch[1]);
      const result = await atlas.getSessionNotes(sessionId);
      json(res, result);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/atlas/deal-diagnostic ────────────────────────────────
  // Run the BD Maturity Scorecard for a prospect account.
  // Body: { accountName, answers: { q1: 3, q2: 4, ... } | "free text", context? }
  if (req.method === 'POST' && path === '/api/agents/atlas/deal-diagnostic') {
    try {
      const body = await readBody(req);
      const { accountName, answers, context = '' } = body;
      if (!accountName) { err(res, 'accountName is required', 400); return; }
      const result = await atlas.runDealDiagnostic(accountName, answers || '', context);
      json(res, result);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/atlas/deal-engine ────────────────────────────────────
  // Run the full 4-phase Deal Engine for a target account.
  // Body: { accountName, industry?, decisionMakers?, context?, painPoints? }
  if (req.method === 'POST' && path === '/api/agents/atlas/deal-engine') {
    try {
      const body = await readBody(req);
      const { accountName, industry, decisionMakers, context, painPoints, dealSize } = body;
      if (!accountName) { err(res, 'accountName is required', 400); return; }
      const result = await atlas.runFullDealEngine(accountName, { industry, decisionMakers, context, painPoints, dealSize });
      json(res, result);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/atlas/phase1-intelligence ────────────────────────────
  // Body: { accountName, industry?, context? }
  if (req.method === 'POST' && path === '/api/agents/atlas/phase1-intelligence') {
    try {
      const body = await readBody(req);
      const { accountName, industry = '', context = '' } = body;
      if (!accountName) { err(res, 'accountName is required', 400); return; }
      const result = await atlas.runPhase1Intelligence(accountName, industry, context);
      json(res, { ok: true, phase: 'intelligence', output: result });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/atlas/phase2-diagnostic ─────────────────────────────
  // Body: { accountName, context? }
  if (req.method === 'POST' && path === '/api/agents/atlas/phase2-diagnostic') {
    try {
      const body = await readBody(req);
      const { accountName, context = '' } = body;
      if (!accountName) { err(res, 'accountName is required', 400); return; }
      const result = await atlas.runPhase2Diagnostic(accountName, context);
      json(res, { ok: true, phase: 'diagnostic', output: result });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/atlas/phase3-insight ────────────────────────────────
  // Body: { accountName, context? }
  if (req.method === 'POST' && path === '/api/agents/atlas/phase3-insight') {
    try {
      const body = await readBody(req);
      const { accountName, context = '' } = body;
      if (!accountName) { err(res, 'accountName is required', 400); return; }
      const result = await atlas.runPhase3Insight(accountName, context);
      json(res, { ok: true, phase: 'insight', output: result });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/atlas/phase4-consensus ───────────────────────────────
  // Body: { accountName, context? }
  if (req.method === 'POST' && path === '/api/agents/atlas/phase4-consensus') {
    try {
      const body = await readBody(req);
      const { accountName, context = '' } = body;
      if (!accountName) { err(res, 'accountName is required', 400); return; }
      const result = await atlas.runPhase4Consensus(accountName, context);
      json(res, { ok: true, phase: 'consensus', output: result });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/atlas/client-maturity ────────────────────────────────
  // Assess a CLIENT's own BD maturity: Ad-Hoc → Managed → Predictable Growth Engine.
  // Body: { clientName, inputs: { q1: 3, ... } | "free text", context? }
  if (req.method === 'POST' && path === '/api/agents/atlas/client-maturity') {
    try {
      const body = await readBody(req);
      const { clientName, inputs, context = '' } = body;
      if (!clientName) { err(res, 'clientName is required', 400); return; }
      const result = await atlas.runClientMaturityAssessment(clientName, inputs || '', context);
      json(res, result);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/atlas/dream50 ───────────────────────────────────────
  // Build a Dream 50 target account strategy.
  // Body: { industry, services?, geography?, dealSizeTarget?, context? }
  if (req.method === 'POST' && path === '/api/agents/atlas/dream50') {
    try {
      const body = await readBody(req);
      const { industry, services, geography, dealSizeTarget, context } = body;
      if (!industry) { err(res, 'industry is required', 400); return; }
      const result = await atlas.buildDream50(industry, { services, geography, dealSizeTarget, context });
      json(res, { ok: true, dream50: result });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/atlas/research ──────────────────────────────────────
  // Deep market / prospect research. Body: { topic, depth?, focus?, context? }
  if (req.method === 'POST' && path === '/api/agents/atlas/research') {
    try {
      const body = await readBody(req);
      const { topic, depth, focus, context } = body;
      if (!topic) { err(res, 'topic is required', 400); return; }
      const result = await atlas.research(topic, { depth, focus, context });
      json(res, { ok: true, research: result });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/atlas/analyse-prospect ───────────────────────────────
  // Analyse a prospect through the Deal Engine lens.
  // Body: { companyName, context? }
  if (req.method === 'POST' && path === '/api/agents/atlas/analyse-prospect') {
    try {
      const body = await readBody(req);
      const { companyName, context = '' } = body;
      if (!companyName) { err(res, 'companyName is required', 400); return; }
      const result = await atlas.analyseProspect(companyName, context);
      json(res, { ok: true, analysis: result });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // NOVA — Automation Velocity Engine Routes
  // ══════════════════════════════════════════════════════════════════════════

  // ── POST /api/agents/nova/strategy-session ────────────────────────────────
  // Conversational strategy session with Nova.
  // Body: { message, sessionId?, sessionMeta? }
  if (req.method === 'POST' && path === '/api/agents/nova/strategy-session') {
    try {
      const body = await readBody(req);
      const { message, sessionId, sessionMeta = {} } = body;
      if (!message) { err(res, 'message is required', 400); return; }
      const result = await nova.strategySession(message, sessionId, sessionMeta);
      json(res, { ok: true, ...result });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/agents/nova/session-notes/:sessionId ─────────────────────────
  // Get Technical Design Brief compiled from session history.
  if (req.method === 'GET' && /^\/api\/agents\/nova\/session-notes\/[^/]+$/.test(path)) {
    try {
      const sessionId = path.split('/').pop();
      const notes = await nova.getSessionNotes(sessionId);
      json(res, { ok: true, notes });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/nova/maturity-assessment ─────────────────────────────
  // Run the Automation Maturity Assessment (3-tier classification).
  // Body: { clientName, inputs, context? }
  if (req.method === 'POST' && path === '/api/agents/nova/maturity-assessment') {
    try {
      const body = await readBody(req);
      const { clientName, inputs, context = '' } = body;
      if (!clientName || !inputs) { err(res, 'clientName and inputs are required', 400); return; }
      const result = await nova.runAutomationMaturityAssessment(clientName, inputs, context);
      json(res, { ok: true, assessment: result });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/nova/velocity-engine ─────────────────────────────────
  // Run the full 5-phase Automation Velocity Engine pipeline.
  // Body: { clientName, options? }
  if (req.method === 'POST' && path === '/api/agents/nova/velocity-engine') {
    try {
      const body = await readBody(req);
      const { clientName, options = {} } = body;
      if (!clientName) { err(res, 'clientName is required', 400); return; }
      const result = await nova.runFullVelocityEngine(clientName, options);
      json(res, { ok: true, engine: result });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/nova/phase1-diagnose ─────────────────────────────────
  if (req.method === 'POST' && path === '/api/agents/nova/phase1-diagnose') {
    try {
      const body = await readBody(req);
      const { clientName, options = {} } = body;
      if (!clientName) { err(res, 'clientName is required', 400); return; }
      const result = await nova.runPhase1Diagnose(clientName, options);
      json(res, { ok: true, phase1: result });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/nova/phase2-architect ────────────────────────────────
  if (req.method === 'POST' && path === '/api/agents/nova/phase2-architect') {
    try {
      const body = await readBody(req);
      const { clientName, options = {} } = body;
      if (!clientName) { err(res, 'clientName is required', 400); return; }
      const result = await nova.runPhase2Architect(clientName, options);
      json(res, { ok: true, phase2: result });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/nova/phase3-build ────────────────────────────────────
  if (req.method === 'POST' && path === '/api/agents/nova/phase3-build') {
    try {
      const body = await readBody(req);
      const { clientName, options = {} } = body;
      if (!clientName) { err(res, 'clientName is required', 400); return; }
      const result = await nova.runPhase3Build(clientName, options);
      json(res, { ok: true, phase3: result });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/nova/phase4-deploy ───────────────────────────────────
  if (req.method === 'POST' && path === '/api/agents/nova/phase4-deploy') {
    try {
      const body = await readBody(req);
      const { clientName, options = {} } = body;
      if (!clientName) { err(res, 'clientName is required', 400); return; }
      const result = await nova.runPhase4Deploy(clientName, options);
      json(res, { ok: true, phase4: result });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/nova/phase5-scale ────────────────────────────────────
  if (req.method === 'POST' && path === '/api/agents/nova/phase5-scale') {
    try {
      const body = await readBody(req);
      const { clientName, options = {} } = body;
      if (!clientName) { err(res, 'clientName is required', 400); return; }
      const result = await nova.runPhase5Scale(clientName, options);
      json(res, { ok: true, phase5: result });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/nova/build-framework ─────────────────────────────────
  // Generate a bespoke automation framework for a client.
  // Body: { frameworkName, options? }
  if (req.method === 'POST' && path === '/api/agents/nova/build-framework') {
    try {
      const body = await readBody(req);
      const { frameworkName, options = {} } = body;
      if (!frameworkName) { err(res, 'frameworkName is required', 400); return; }
      const result = await nova.buildAutomationFramework(frameworkName, options);
      json(res, { ok: true, framework: result });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // ── PHASE 2 GODMODE — Delivery Leverage API Routes ─────────────────────────
  // ══════════════════════════════════════════════════════════════════════════

  // ── POST /api/agents/nova/exception-harvest ──────────────────────────────
  // Ingest raw ticket/correction logs, produce a 4-field deviation catalog.
  // Body: { rawInput, industry?, tokenLimit?, costLimitUsdMills? }
  if (req.method === 'POST' && path === '/api/agents/nova/exception-harvest') {
    try {
      const body = await readBody(req);
      if (!body.rawInput) { err(res, 'rawInput is required', 400); return; }
      const result = await runExceptionHarvest({
        agentId: 'nova',
        rawInput: body.rawInput,
        industry: body.industry,
        tokenLimit: body.tokenLimit,
        costLimitUsdMills: body.costLimitUsdMills,
      });
      json(res, { ok: true, catalog: result.catalog, summary: result.summary, runId: result.runId });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/nova/friction-tax ───────────────────────────────────
  // Extract Friction Tax inputs from raw client data and compute the figure.
  // Body: { rawData, industry?, currency?, revenue?, wedgeShare?, buildCost? }
  if (req.method === 'POST' && path === '/api/agents/nova/friction-tax') {
    try {
      const body = await readBody(req);
      if (!body.rawData) { err(res, 'rawData is required', 400); return; }
      const result = await runFrictionTaxAssembly({
        agentId: 'nova', rawData: body.rawData, industry: body.industry,
        currency: body.currency, revenue: body.revenue,
        wedgeShare: body.wedgeShare, buildCost: body.buildCost,
        tokenLimit: body.tokenLimit, costLimitUsdMills: body.costLimitUsdMills,
      });
      json(res, { ok: true, result: result.result, inputs: result.inputs, runId: result.runId });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/nova/three-ink ──────────────────────────────────────
  // Classify operational flows green/blue/red. Agent proposes; human disposes.
  // Body: { processDescription, tokenLimit?, costLimitUsdMills? }
  if (req.method === 'POST' && path === '/api/agents/nova/three-ink') {
    try {
      const body = await readBody(req);
      if (!body.processDescription) { err(res, 'processDescription is required', 400); return; }
      const result = await runThreeInkFirstPass({
        agentId: 'nova', processDescription: body.processDescription,
        tokenLimit: body.tokenLimit, costLimitUsdMills: body.costLimitUsdMills,
      });
      json(res, { ok: true, flows: result.flows, classifications: result.classifications, inkDistribution: result.inkDistribution, runId: result.runId });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/nova/three-ink/reclassify ────────────────────────────
  // Record the consultant's reclassification after human review.
  // Body: { runId, reclassified: [{ name, original_ink, final_ink, reason }] }
  if (req.method === 'POST' && path === '/api/agents/nova/three-ink/reclassify') {
    try {
      const body = await readBody(req);
      if (!body.runId || !Array.isArray(body.reclassified)) { err(res, 'runId and reclassified array are required', 400); return; }
      const rate = await recordReclassification({ runId: body.runId, agentId: 'nova', reclassified: body.reclassified });
      json(res, { ok: true, ...rate });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/agents/nova/three-ink/rate ───────────────────────────────────
  // Aggregate reclassification rate across all runs — the honest metric.
  if (req.method === 'GET' && path === '/api/agents/nova/three-ink/rate') {
    try {
      const rate = await getAggregateReclassificationRate();
      json(res, { ok: true, ...(rate || { rate: null, note: 'not enough data — need human-reviewed classifications' }) });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // ── PHASE 3 GODMODE — Calibration at Scale ─────────────────────────────────
  // ══════════════════════════════════════════════════════════════════════════

  // ── POST /api/agents/nova/calibration/outcome ────────────────────────────
  // Record a completed engagement's structured outcome.
  // Body: { engagementId, outcome, selfScore, assessorScore, frictionTax?, ... }
  if (req.method === 'POST' && path === '/api/agents/nova/calibration/outcome') {
    try {
      const body = await readBody(req);
      if (!body.engagementId || !body.outcome) { err(res, 'engagementId and outcome required', 400); return; }
      const result = await recordEngagementOutcome(body);
      json(res, { ok: true, outcome: result });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/agents/nova/calibration/status ──────────────────────────────
  // Current calibration state: basis, outcome counts, by-band breakdown.
  if (req.method === 'GET' && path === '/api/agents/nova/calibration/status') {
    try {
      const status = await getCalibrationStatus();
      json(res, { ok: true, ...status });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/nova/calibration/compute ────────────────────────────
  // Compute measured priors from engagement outcomes and persist.
  if (req.method === 'POST' && path === '/api/agents/nova/calibration/compute') {
    try {
      const result = await computeMeasuredPriors();
      json(res, { ok: true, ...(result || { note: 'no outcomes to calibrate against' }) });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/agents/nova/calibration/priors ──────────────────────────────
  // Get the currently active priors — measured if calibrated, declared otherwise.
  if (req.method === 'GET' && path === '/api/agents/nova/calibration/priors') {
    try {
      const priors = await getActivePriors();
      json(res, { ok: true, ...priors });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/agents/nova/calibration/divergence ───────────────────────────
  // Self-score vs assessor-score divergence per band and sector.
  if (req.method === 'GET' && path === '/api/agents/nova/calibration/divergence') {
    try {
      const div = await computeDivergence();
      json(res, { ok: true, ...(div || { note: 'not enough paired scores' }) });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/nova/calibration/extract ────────────────────────────
  // Agent-assisted extraction: pull structured outcomes from engagement artifacts.
  // Body: { engagementId, rawArtifacts }
  if (req.method === 'POST' && path === '/api/agents/nova/calibration/extract') {
    try {
      const body = await readBody(req);
      if (!body.rawArtifacts) { err(res, 'rawArtifacts is required', 400); return; }
      const result = await extractEngagementOutcome({
        agentId: 'nova', engagementId: body.engagementId, rawArtifacts: body.rawArtifacts,
      });
      json(res, { ok: true, runId: result.runId });
    } catch (e) { err(res, e.message, 500); }
    return;
  }


  // ══════════════════════════════════════════════════════════════════════════
  // ── PHASE 4 GODMODE — The Productised Service ──────────────────────────────
  // ══════════════════════════════════════════════════════════════════════════

  // ── GET /api/agents/nova/harness/health ──────────────────────────────────
  // Score the agent estate across 4 dimensions (0–100). The product pitch.
  if (req.method === 'GET' && path === '/api/agents/nova/harness/health') {
    try {
      const health = await scoreHarnessHealth();
      json(res, { ok: true, ...health });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/agents/nova/harness/health/band ──────────────────────────────
  // Quick check — just band and total.
  if (req.method === 'GET' && path === '/api/agents/nova/harness/health/band') {
    try {
      const band = await getHarnessHealthBand();
      json(res, { ok: true, ...band });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/nova/harness/charter ────────────────────────────────
  // Generate and persist a governance charter for a client.
  // Body: { clientId, governor, tokenCeiling?, costCeilingUsdMills?, ... }
  if (req.method === 'POST' && path === '/api/agents/nova/harness/charter') {
    try {
      const body = await readBody(req);
      if (!body.clientId || !body.governor) { err(res, 'clientId and governor required', 400); return; }
      const result = await saveCharter(body);
      json(res, { ok: true, health: result.health, charter: result.charter.slice(0, 500) + '...' });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/agents/nova/harness/charter/:clientId ───────────────────────
  // Retrieve the latest charter for a client.
  if (req.method === 'GET' && /^\/api\/agents\/nova\/harness\/charter\/([^/]+)$/.test(path)) {
    try {
      const clientId = path.split('/').pop();
      const charter = await getCharter(clientId);
      if (!charter) { err(res, 'Charter not found', 404); return; }
      json(res, { ok: true, charter });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/agents/nova/harness/charters ────────────────────────────────
  // List all active client charters.
  if (req.method === 'GET' && path === '/api/agents/nova/harness/charters') {
    try {
      const charters = await listCharters();
      json(res, { ok: true, charters });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/agents/nova/harness/charter/:clientId/full ───────────────────
  // Get the full charter document as markdown (for rendering).
  if (req.method === 'GET' && /^\/api\/agents\/nova\/harness\/charter\/([^/]+)\/full$/.test(path)) {
    try {
      const clientId = path.split('/harness/charter/')[1]?.replace('/full', '');
      const charter = await getCharter(clientId);
      if (!charter?.charter) { err(res, 'Charter not found', 404); return; }
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
      res.end(charter.charter);
    } catch (e) { err(res, e.message, 500); }
    return;
  }



  // ── GET /api/agents/agency-ip ────────────────────────────────────────────
  // List all generated agency playbooks/frameworks (metadata only).
  if (req.method === 'GET' && path === '/api/agents/agency-ip') {
    try {
      const access = url.searchParams.get('access') || undefined;
      const type   = url.searchParams.get('type')   || undefined;
      const items  = await listAgencyPlaybooks({ access, type });
      json(res, { playbooks: items });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/agents/agency-ip/:slug ─────────────────────────────────────
  // Retrieve full content of one agency playbook.
  if (req.method === 'GET' && /^\/api\/agents\/agency-ip\/[^/]+$/.test(path)) {
    try {
      const slug = path.split('/').pop();
      const pb   = await getAgencyPlaybook(slug);
      if (!pb) { err(res, 'Not found', 404); return; }
      json(res, pb);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── DELETE /api/agents/agency-ip/:slug ───────────────────────────────────
  if (req.method === 'DELETE' && /^\/api\/agents\/agency-ip\/[^/]+$/.test(path)) {
    try {
      const slug = path.split('/').pop();
      const result = await deleteAgencyPlaybook(slug);
      json(res, result);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/agents/doc-templates ───────────────────────────────────────
  if (req.method === 'GET' && path === '/api/agents/doc-templates') {
    try {
      const { listDocTemplates } = await import('./skills/docBuilder.js');
      json(res, { templates: listDocTemplates() });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/pulse/sweep ────────────────────────────────────────
  // Run a monitoring sweep manually.
  if (req.method === 'POST' && path === '/api/agents/pulse/sweep') {
    try {
      const report = await pulse.sweep();
      json(res, report);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/agents/pulse/report
  if (req.method === 'GET' && path === '/api/agents/pulse/report') {
    try {
      const period = url.searchParams.get('period') || 'weekly';
      json(res, await pulse.generateReport(period));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/pulse/dispatch ─────────────────────────────────────
  // Manually trigger notification dispatch (push + WhatsApp for all pending).
  if (req.method === 'POST' && path === '/api/agents/pulse/dispatch') {
    try {
      const { dispatchPendingNotifications } = await import('./skills/notifier.js');
      const result = await dispatchPendingNotifications(100);
      json(res, result);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ════════════════════════════════════════════════════════════════════════
  // SERVICE BOOKINGS
  // ════════════════════════════════════════════════════════════════════════

  // GET /api/bookings — list all bookings (Services › Calendly tab).
  // `booking` (migration 0021) is the single source of truth for Calendly
  // events: one row per event_uri, attributed through intake_id. Track is
  // resolved from the linked intake row so the tab still shows which playbook
  // the session belongs to.
  if (req.method === 'GET' && path === '/api/bookings') {
    const db = getSupabase(); if (!db) { err(res, 'Supabase not configured', 503); return; }
    try {
      const status = url.searchParams.get('status');
      const limit  = parseInt(url.searchParams.get('limit') || '200', 10);

      let q = db.from('booking').select('*').order('starts_at', { ascending: false }).limit(limit);
      if (status) q = q.eq('status', (status === 'cancelled' || status === 'canceled') ? 'canceled' : 'active');
      const { data: rows, error } = await q;
      if (error) throw new Error(error.message);

      const intakeIds = [...new Set((rows || []).map((r) => r.intake_id).filter(Boolean))];
      const { data: intakes } = intakeIds.length
        ? await db.from('intake_submission').select('id, track').in('id', intakeIds)
        : { data: [] };
      const trackById = new Map((intakes || []).map((i) => [i.id, i.track]));

      const bookings = (rows || []).map((r) => ({
        id: r.id,
        client_name: r.invitee_name,
        client_email: r.invitee_email,
        track: r.intake_id ? (trackById.get(r.intake_id) ?? null) : null,
        source: r.provider || 'calendly',
        status: r.status === 'canceled' ? 'cancelled' : 'confirmed',
        booking_time: r.starts_at,
        calendly_event_id: r.event_uri,
      }));

      json(res, { bookings });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // PATCH /api/bookings/:id — update a booking. `booking.status` is Calendly's
  // own vocabulary ('active' | 'canceled'); the legacy CRM values are mapped so
  // existing callers keep working.
  if (req.method === 'PATCH' && path.startsWith('/api/bookings/')) {
    const id = path.split('/')[3];
    const db = getSupabase(); if (!db) { err(res, 'Supabase not configured', 503); return; }
    try {
      const body = await readBody(req);
      const patch = { ...body };
      if (patch.status === 'confirmed') patch.status = 'active';
      if (patch.status === 'cancelled') patch.status = 'canceled';
      const { data, error } = await db.from('booking').update(patch).eq('id', id).select().single();
      if (error) throw new Error(error.message);
      json(res, { booking: data });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── /api/webhooks/whatsapp — Twilio inbound WhatsApp messages ───────────────
  // Twilio POSTs application/x-www-form-urlencoded on inbound messages.
  // GET returns 200 for console/browser checks (Twilio validation, manual test).
  // Webhook URL: https://pathguru-publishers.onrender.com/api/webhooks/whatsapp
  if (path === '/api/webhooks/whatsapp' || path === '/api/webhooks/whatsapp/') {
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (req.method === 'HEAD') { res.writeHead(200); res.end(); return; }
      json(res, { ok: true, webhook: 'whatsapp', inbound: 'POST', hint: 'Twilio inbound messages use POST' });
      return;
    }
    if (req.method !== 'POST') {
      err(res, 'Method not allowed — use POST for inbound messages', 405);
      return;
    }
    try {
      // readBody now branches on content-type, so Twilio's urlencoded payload
      // parses into a plain object and body._raw carries the exact body string.
      const body = await readBody(req);

      // Validate X-Twilio-Signature (HMAC-SHA1 over the full URL + sorted params).
      if (!verifyTwilioSignature(req, body)) {
        console.warn('[WhatsApp] Rejected request with missing/invalid Twilio signature');
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Invalid Twilio signature');
        return;
      }

      const from        = (body.From || '').replace('whatsapp:', '').trim();
      const msgBody     = (body.Body || '').trim();
      const profileName = body.ProfileName || '';
      const waId        = body.WaId || '';
      const messageSid  = body.MessageSid || '';

      const twiml = reply => {
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        res.end(`<?xml version="1.0" encoding="UTF-8"?><Response><Message>${reply.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}</Message></Response>`);
      };

      // Shared processing (owner gate → approval gate → Nexus chat). The queue
      // drain calls the same function when replaying a previously-verified message.
      const { handleWhatsAppMessage } = await import('./skills/whatsappInbound.js');
      const { reply } = await handleWhatsAppMessage({ from, body: msgBody, profileName, waId, messageSid });
      const safe = (reply || '').length > 1550 ? reply.slice(0, 1547) + '…' : reply;
      return twiml(safe);

    } catch (e) {
      console.error('[WhatsApp webhook] Error:', e.message);
      res.writeHead(200, { 'Content-Type': 'text/xml' });
      res.end(`<?xml version="1.0" encoding="UTF-8"?><Response><Message>Nexus encountered an error: ${e.message.slice(0, 100)}</Message></Response>`);
    }
    return;
  }

  // ── /api/webhooks/inbound-email — HMAC-authenticated inbound email ──────────
  // Signature: HMAC-SHA256 over the raw body using INBOUND_WEBHOOK_SECRET.
  // Headers: x-signature (hex), x-timestamp (unix seconds, must be ≤ 5 min old).
  if (req.method === 'POST' && path === '/api/webhooks/inbound-email') {
    try {
      const raw     = await readRawBody(req);
      const rawBody = raw.toString('utf8');
      const { verifyInboundEmailSignature } = await import('./skills/inboundEmail.js');
      const ok = verifyInboundEmailSignature({
        rawBody,
        timestamp: req.headers['x-timestamp'],
        signature: req.headers['x-signature'],
      });
      if (!ok) { err(res, 'Invalid signature or stale timestamp', 401); return; }

      let payload;
      try { payload = JSON.parse(rawBody || '{}'); } catch { err(res, 'Invalid JSON body', 400); return; }

      const { messageId, threadId, from, to, subject, body, receivedAt } = payload;
      if (!subject && !body && !from) { err(res, 'Missing email fields (from/subject/body)', 400); return; }

      // Hand off to Nexus for classification + drafting. Nexus NEVER sends — it
      // writes a draft reply onto the row and creates an [APPROVAL] task.
      const result = await nexus.processInboundEmail({ messageId, threadId, from, to, subject, body, receivedAt });
      json(res, { ok: true, ...result });
    } catch (e) {
      console.error('[InboundEmail] error:', e.message);
      err(res, e.message, 500);
    }
    return;
  }

  // ── /api/webhooks/slack — Slack approvals + /pause & /resume slash commands ──
  if (req.method === 'POST' && path === '/api/webhooks/slack') {
    try {
      const raw         = await readRawBody(req);
      const rawBody     = raw.toString('utf8');
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      const { verifySlackSignature, handleSlackBlockAction, parseSlackPayload, handleSlashCommand, handleSlackEventCallback, handleSlackViewSubmission } = await import('./skills/slackApprovals.js');
      if (!verifySlackSignature({
        rawBody,
        timestamp: req.headers['x-slack-request-timestamp'],
        signature: req.headers['x-slack-signature'],
      })) {
        err(res, 'Invalid Slack signature', 401);
        return;
      }

      // Slash commands post urlencoded with a top-level `command` field (no
      // `payload` field). Handle /pause and /resume before the payload parse,
      // which would otherwise reject them as unparseable.
      if (contentType.includes('application/x-www-form-urlencoded')) {
        const form = Object.fromEntries(new URLSearchParams(rawBody));
        if (form.command) { json(res, await handleSlashCommand(form)); return; }
      }

      // Slack's Interactivity endpoint posts urlencoded (a single `payload` field
      // of URL-encoded JSON); the Events API posts raw JSON. Signature verification
      // above stays over the RAW body in both cases — never over the parsed form.
      const payload = parseSlackPayload(rawBody, req.headers['content-type']);
      if (!payload || typeof payload !== 'object') { err(res, 'Invalid payload', 400); return; }

      // Slack's URL verification handshake — must echo the challenge.
      if (payload.type === 'url_verification') { json(res, { challenge: payload.challenge }); return; }

      // Interactive buttons (Approve / Reject / Edit) carrying a task id. Acknowledge
      // immediately (Slack's 3-second budget), then process in the background.
      if (payload.type === 'block_actions') {
        handleSlackBlockAction(payload).catch((e) => console.error('[Slack] block action failed:', e.message));
        json(res, { ok: true });
        return;
      }

      // Modal submissions (Reject reason / Edit + approve in one action).
      if (payload.type === 'view_submission') {
        const result = await handleSlackViewSubmission(payload).catch((e) => {
          console.error('[Slack] view_submission failed:', e.message);
          return { handled: false, error: e.message };
        });
        if (result.error === 'draft required') {
          json(res, { response_action: 'errors', errors: { draft: 'Draft is required' } });
          return;
        }
        json(res, { response_action: 'clear' });
        return;
      }

      // Events API — app_mention (commission intake) and thread replies (Gate 1).
      if (payload.type === 'event_callback') {
        handleSlackEventCallback(payload).catch((e) => console.error('[Slack] event callback failed:', e.message));
        json(res, { ok: true });
        return;
      }

      // Any other event — acknowledge so Slack stops retrying.
      json(res, { ok: true });
    } catch (e) {
      console.error('[Slack] webhook error:', e.message);
      err(res, e.message, 500);
    }
    return;
  }

  // POST /api/bookings/calendly-webhook — legacy Calendly webhook. The canonical
  // handler is DigiFusion's /api/booking/calendly; this mirror writes the same
  // single `booking` table so a webhook still pointed here keeps working.
  // Requires Calendly's signature (CALENDLY_WEBHOOK_SIGNING_KEY) or an operator.
  if (req.method === 'POST' && path === '/api/bookings/calendly-webhook') {
    try {
      const raw = (await readRawBody(req)).toString('utf8');
      if (!verifyOperator(req) && !verifyCalendlySignature(raw, req.headers['calendly-webhook-signature'])) {
        err(res, 'Invalid Calendly signature', 401);
        return;
      }
      let body;
      try { body = JSON.parse(raw || '{}'); } catch { err(res, 'Invalid JSON body', 400); return; }
      const db = getSupabase();
      if (db && body.event === 'invitee.created') {
        const inv = body.payload?.invitee || {};
        const evt = body.payload?.event   || {};
        const eventUri = evt.uri || evt.uuid;
        const row = {
          provider:      'calendly',
          event_uri:     eventUri,
          invitee_uri:   inv.uri || null,
          status:        'active',
          invitee_name:  inv.name,
          invitee_email: inv.email,
          event_name:    evt.name || null,
          starts_at:     evt.start_time || null,
          invitee_tz:    inv.timezone || null,
          questions:     inv.questions_and_answers || null,
          raw:           body,
        };
        const { data: existing } = await db.from('booking')
          .select('id').eq('event_uri', eventUri).maybeSingle();
        const { data } = existing?.id
          ? await db.from('booking').update(row).eq('id', existing.id).select().single()
          : await db.from('booking').insert(row).select().single();
        if (data) {
          const db2 = getSupabase();
          if (db2) {
            supabaseWrite(db2.from('content_attribution_events').insert({
              event_type: 'booking',
              email:      inv.email,
              metadata:   { bookingId: data.id, source: 'calendly', startTime: evt.start_time },
            }), 'calendly attribution');
          }
          nexus.escalateToOwner({
            subject:  `Calendly booking — ${inv.name}`,
            body:     `${inv.name} (${inv.email}) booked a session for ${evt.start_time}`,
            severity: 'warning',
            context:  { bookingId: data.id },
          }).catch(() => {});
        }
      }
      json(res, { received: true });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ════════════════════════════════════════════════════════════════════════
  // NEWSLETTER
  // ════════════════════════════════════════════════════════════════════════

  // GET /api/newsletter/campaigns — list campaigns (for approval UI)
  if (req.method === 'GET' && path === '/api/newsletter/campaigns') {
    const db = getSupabase(); if (!db) { err(res, 'Supabase not configured', 503); return; }
    try {
      const status = url.searchParams.get('status');
      let q = db.from('newsletter_campaigns').select('*').order('created_at', { ascending: false }).limit(20);
      if (status) q = q.eq('status', status);
      const { data, error } = await q;
      if (error) throw new Error(error.message);
      json(res, { campaigns: data || [] });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/newsletter/propose — Nexus generates topic proposals
  if (req.method === 'POST' && path === '/api/newsletter/propose') {
    try {
      const result = await nexus.proposeNewsletterTopics();
      json(res, result);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/newsletter/approve/:id — approve a campaign → Aether curates
  if (req.method === 'POST' && path.startsWith('/api/newsletter/approve/')) {
    const id = path.split('/')[4];
    try {
      const result = await nexus.approveNewsletter(id);
      json(res, result);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/newsletter/reject/:id — reject a proposal
  if (req.method === 'POST' && path.startsWith('/api/newsletter/reject/')) {
    const id = path.split('/')[4];
    const db = getSupabase(); if (!db) { err(res, 'Supabase not configured', 503); return; }
    try {
      const { data, error } = await db.from('newsletter_campaigns').update({ status: 'rejected' }).eq('id', id).select().single();
      if (error) throw new Error(error.message);
      json(res, { rejected: true, id });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/newsletter/send/:id — send a ready campaign to all subscribers
  if (req.method === 'POST' && path.startsWith('/api/newsletter/send/')) {
    const id = path.split('/')[4];
    const db = getSupabase(); if (!db) { err(res, 'Supabase not configured', 503); return; }
    try {
      const { data: campaign } = await db.from('newsletter_campaigns').select('*').eq('id', id).single();
      if (!campaign || campaign.status !== 'ready') { err(res, 'Campaign not ready', 400); return; }
      const { data: subs } = await db.from('newsletter_subscribers').select('email,name').eq('status', 'active');
      const { sendNewsletter } = await import('./skills/emailer.js');
      const result = await sendNewsletter({
        subject:     campaign.subject_line,
        html:        campaign.html_body,
        text:        campaign.plain_body,
        subscribers: subs || [],
      });
      await db.from('newsletter_campaigns').update({
        status:          'sent',
        sent_at:         new Date().toISOString(),
        recipient_count: result.sent,
        resend_batch_id: result.batchId,
      }).eq('id', id);
      json(res, { sent: result.sent, failed: result.failed });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/newsletter/subscribe — add a subscriber (from digifusion.com)
  if (req.method === 'POST' && path === '/api/newsletter/subscribe') {
    const db = getSupabase(); if (!db) { err(res, 'Supabase not configured', 503); return; }
    try {
      const body = await readBody(req);
      if (!body.email) { err(res, 'email required', 400); return; }
      const { data, error } = await db.from('newsletter_subscribers')
        .upsert({ email: body.email.toLowerCase().trim(), name: body.name || null, source: body.source || 'website', status: 'active' }, { onConflict: 'email' })
        .select().single();
      if (error) throw new Error(error.message);
      json(res, { subscribed: true, id: data.id });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/newsletter/unsubscribe — remove a subscriber
  if (req.method === 'POST' && path === '/api/newsletter/unsubscribe') {
    const db = getSupabase(); if (!db) { err(res, 'Supabase not configured', 503); return; }
    try {
      const body = await readBody(req);
      const email = (body.email || url.searchParams.get('email') || '').toLowerCase().trim();
      if (!email) { err(res, 'email required', 400); return; }
      await db.from('newsletter_subscribers').update({ status: 'unsubscribed', unsubscribed_at: new Date().toISOString() }).eq('email', email);
      json(res, { unsubscribed: true });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/agents/notifications ───────────────────────────────────────
  // Fetch recent notifications for the dashboard.
  if (req.method === 'GET' && path === '/api/agents/notifications') {
    const { getSupabase: _db2 } = await import('./supabaseClient.js');
    const db = _db2();
    if (!db) { err(res, 'Supabase not configured', 503); return; }
    try {
      const status = url.searchParams.get('status') || null;
      const limit  = parseInt(url.searchParams.get('limit') || '50', 10);
      let q = db.from('notifications').select('*').order('created_at', { ascending: false }).limit(limit);
      if (status) q = q.eq('status', status);
      const { data, error } = await q;
      if (error) throw new Error(error.message);
      json(res, { notifications: data || [] });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/agents/assistant/chat
  if (req.method === 'POST' && path === '/api/agents/assistant/chat') {
    // Public, unauthenticated, and every turn is a model call we pay for. The
    // limiter runs before readBody so a flood costs us a header write, not a
    // parsed payload. See http/rateLimit.js for what in-process does and does
    // not buy us.
    if (rateLimit('chat', req, res)) return;
    try {
      const body = await readBody(req);
      if (!body.message) { err(res, 'message required', 400); return; }
      json(res, await assistant.chat(body));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/agents/assistant/lead
  if (req.method === 'POST' && path === '/api/agents/assistant/lead') {
    if (rateLimit('lead', req, res)) return;
    try {
      json(res, await assistant.saveLead(await readBody(req)));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/agents/assistant/intake  — start or continue a structured intake conversation
  if (req.method === 'POST' && path === '/api/agents/assistant/intake') {
    if (rateLimit('intake', req, res)) return;
    try {
      const body = await readBody(req);
      if (!body.track) { err(res, 'track required (bd|automation|digital_media)', 400); return; }
      json(res, await assistant.startIntake(body));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/agents/assistant/knowledge?q=... — on-demand knowledge query
  if (req.method === 'GET' && path === '/api/agents/assistant/knowledge') {
    try {
      const q = url.searchParams.get('q') || '';
      if (!q) { err(res, 'q parameter required', 400); return; }
      json(res, { knowledge: await assistant.queryKnowledge(q) });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/agents/chat/search?q=&agent= — search persisted conversations
  if (req.method === 'GET' && path === '/api/agents/chat/search') {
    try {
      const q = url.searchParams.get('q') || '';
      const agentFilter = url.searchParams.get('agent') || null;
      const { searchChatMessages } = await import('./skills/agentChatStore.js');
      json(res, { results: await searchChatMessages(q, { agentId: agentFilter }) });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/agents/:id/chat/history — load persisted thread
  const chatHistoryMatch = path.match(/^\/api\/agents\/([a-z]+)\/chat\/history$/);
  if (req.method === 'GET' && chatHistoryMatch) {
    try {
      const agentId = chatHistoryMatch[1];
      const { loadChatHistory } = await import('./skills/agentChatStore.js');
      const q = url.searchParams.get('q') || '';
      const allEpochs = url.searchParams.get('all') === '1';
      const limit = parseInt(url.searchParams.get('limit') || '80', 10);
      json(res, await loadChatHistory(agentId, { q, allEpochs, limit }));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/agents/:id/chat/clear — start new thread epoch (history archived, not deleted)
  const chatClearMatch = path.match(/^\/api\/agents\/([a-z]+)\/chat\/clear$/);
  if (req.method === 'POST' && chatClearMatch) {
    try {
      const { clearChatThread } = await import('./skills/agentChatStore.js');
      json(res, await clearChatThread(chatClearMatch[1]));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // DELETE /api/agents/chat/messages/:id — soft-delete one message
  const chatMsgDeleteMatch = path.match(/^\/api\/agents\/chat\/messages\/([^/]+)$/);
  if (req.method === 'DELETE' && chatMsgDeleteMatch) {
    try {
      const { softDeleteMessage } = await import('./skills/agentChatStore.js');
      const ok = await softDeleteMessage(decodeURIComponent(chatMsgDeleteMatch[1]));
      json(res, { ok });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/agents/chat/messages/:id/rate — thumbs / stars + optional feedback
  const chatMsgRateMatch = path.match(/^\/api\/agents\/chat\/messages\/([^/]+)\/rate$/);
  if (req.method === 'POST' && chatMsgRateMatch) {
    try {
      const body = await readBody(req);
      const { rateMessage, recordFeedbackMemory } = await import('./skills/agentChatStore.js');
      const row = await rateMessage(decodeURIComponent(chatMsgRateMatch[1]), body.rating, body.feedback || '');
      if (row) await recordFeedbackMemory(row.agent_id, row, body.rating, body.feedback || '');
      json(res, { ok: true, message: row });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/agents/:id/chat  — team direct conversation with any agent
  //   body: { message, history?, replyTo?, parentId? }
  //   Persists to Supabase; history survives refresh
  if (req.method === 'POST' && path.match(/^\/api\/agents\/[a-z]+\/chat$/)) {
    const agentId = path.split('/')[3];
    const agent = AGENTS[agentId];
    if (!agent) { err(res, `Agent ${agentId} not found`, 404); return; }
    try {
      const body = await readBody(req);
      const {
        message,
        history: clientHistory = [],
        replyTo = null,
        parentId = null,
      } = body;
      if (!message?.trim()) { err(res, 'message is required', 400); return; }

      const {
        loadChatContext,
        appendChatMessage,
        resolveReplyContext,
      } = await import('./skills/agentChatStore.js');

      const parentRef = replyTo || parentId || null;
      const agentMessage = await resolveReplyContext(parentRef, message.trim());

      const dbHistory = clientHistory.length
        ? clientHistory
        : await loadChatContext(agentId, 16);

      const userRow = await appendChatMessage(agentId, 'user', message.trim(), {
        parentId: parentRef,
        metadata: parentRef ? { replyTo: parentRef } : {},
      });

      const chatTimeoutMs = Number(process.env.AGENT_CHAT_TIMEOUT_MS || 28000);
      const reply = await Promise.race([
        agent.chat(agentMessage, dbHistory),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Request timed out — server or AI provider is slow. On Render free tier, wake the service with /ping and retry.')), chatTimeoutMs),
        ),
      ]);

      const assistantRow = await appendChatMessage(agentId, 'assistant', reply, {
        parentId: userRow?.id || null,
      });

      json(res, {
        reply,
        agentId,
        userMessageId:      userRow?.id || null,
        assistantMessageId: assistantRow?.id || null,
        timestamp:          new Date().toISOString(),
      });
    } catch (e) {
      console.error(`[Chat/${path.split('/')[3]}]`, e.message);
      json(res, {
        reply:    `⚠ ${e.message}`,
        agentId:  path.split('/')[3],
        error:    true,
        timestamp: new Date().toISOString(),
      });
    }
    return;
  }

  // GET /api/agents/nexus/approval-status — fast approval snapshot (no LLM)
  if (req.method === 'GET' && path === '/api/agents/nexus/approval-status') {
    try {
      const { buildApprovalStatusReply } = await import('./skills/approvalStatus.js');
      json(res, { reply: await buildApprovalStatusReply(), timestamp: new Date().toISOString() });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/agents/nexus/resolve-approval — Boss YES/NO from UI (bypasses WhatsApp webhook)
  //   body: { decision: 'approved'|'rejected', feedback?: string }
  if (req.method === 'POST' && path === '/api/agents/nexus/resolve-approval') {
    try {
      const body = await readBody(req);
      const decision = (body.decision || 'approved').toLowerCase();
      const publishTimeoutMs = Number(process.env.BLOG_PUBLISH_TIMEOUT_MS || 180000);
      const { forceResolvePendingApproval } = await import('./skills/approvalActions.js');
      const result = await Promise.race([
        forceResolvePendingApproval(
          decision === 'rejected' ? 'rejected' : 'approved',
          body.feedback || `Manual ${decision} via PathGuru UI`,
        ),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Publish timed out — check logs; approval may still be processing.')), publishTimeoutMs),
        ),
      ]);
      if (!result.handled) { err(res, result.error || 'No pending approval', 404); return; }
      json(res, { reply: result.reply, approval: result.approval, timestamp: new Date().toISOString() });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/agents/approvals — pending approval tasks + child task output ──
  if (req.method === 'GET' && path === '/api/agents/approvals') {
    try {
      const { listPendingApprovals } = await import('./skills/approvalQueue.js');
      json(res, await listPendingApprovals());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/agents/approvals/:id — { decision: 'approve'|'reject', note } ──
  if (req.method === 'POST' && /^\/api\/agents\/approvals\/[^/]+$/.test(path)) {
    try {
      const id = decodeURIComponent(path.split('/').pop());
      const body = await readBody(req);
      const decision = String(body.decision || '').toLowerCase();
      if (decision !== 'approve' && decision !== 'reject') {
        err(res, 'decision must be "approve" or "reject"', 400);
        return;
      }
      const note = String(body.note || '').slice(0, 2000);
      const { decideApproval } = await import('./skills/approvalQueue.js');
      const result = await decideApproval(id, decision, note, {}, { surface: 'web', channel: 'web' });
      if (!result.handled) { err(res, result.error || 'Approval not found or already resolved', 404); return; }
      json(res, { reply: result.reply, approval: result.approval, timestamp: new Date().toISOString() });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/approvals/events — the approval audit trail ─────────────────
  if (req.method === 'GET' && path === '/api/approvals/events') {
    try {
      const { listApprovalEvents } = await import('./skills/approvalEvent.js');
      json(res, await listApprovalEvents({
        approvalId: url.searchParams.get('approval_id') || null,
        decision:   url.searchParams.get('decision') || null,
        surface:    url.searchParams.get('surface') || null,
        limit:      url.searchParams.get('limit') || 200,
      }));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/outbound/approved — approved drafts not yet sent (Make polls) ──
  // Public at the gate; the handler requires Make's credential (INBOUND_WEBHOOK_SECRET
  // HMAC binding "<timestamp>.<method>.<path>", or MAKE_OUTBOUND_TOKEN) OR an operator.
  if (req.method === 'GET' && path === '/api/outbound/approved') {
    try {
      const { verifyOutboundAuth, listApprovedDrafts, normaliseAddress } = await import('./skills/inboundEmail.js');
      if (!outboundOrOperator(req, verifyOutboundAuth({
        timestamp: req.headers['x-timestamp'],
        signature: req.headers['x-signature'],
        method: 'GET',
        path,
        authorization: req.headers['authorization'],
      }))) { err(res, 'Unauthorized', 401); return; }

      // EMAIL_TRANSPORT=zoho: the backend sends approved drafts itself, so Make
      // gets an empty list and can never send the same draft a second time.
      const { emailTransport } = await import('./skills/emailTransport.js');
      if (emailTransport() === 'zoho') { json(res, { drafts: [], transport: 'zoho' }); return; }

      const { drafts, error } = await listApprovedDrafts();
      if (error) { err(res, error, 500); return; }
      json(res, {
        drafts: drafts.map((d) => ({
          id:           d.id,
          messageId:    d.message_id,   // original email id → In-Reply-To
          threadId:     d.thread_id,    // original thread id → References
          from:         d.from_addr,
          to:           d.to_addr,
          sendTo:       normaliseAddress(d.from_addr),   // reply recipient = original sender
          sendFrom:     normaliseAddress(d.to_addr),     // mailbox we reply from
          subject:      d.subject,
          draftSubject: d.draft_subject,
          draftBody:    d.draft_body,
          approvedAt:   d.approved_at,
        })),
      });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/outbound/:id/sent — mark a draft sent with its provider message id ─
  if (req.method === 'POST' && /^\/api\/outbound\/[^/]+\/sent$/.test(path)) {
    try {
      const { verifyOutboundAuth, markInboundSent } = await import('./skills/inboundEmail.js');
      if (!outboundOrOperator(req, verifyOutboundAuth({
        timestamp: req.headers['x-timestamp'],
        signature: req.headers['x-signature'],
        method: 'POST',
        path,
        authorization: req.headers['authorization'],
      }))) { err(res, 'Unauthorized', 401); return; }

      const id  = decodeURIComponent(path.split('/')[3]);
      const raw = await readRawBody(req);
      let body = {};
      try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch {}
      const result = await markInboundSent(id, body.providerMessageId || null);
      if (result.error) { err(res, result.error, 404); return; }
      json(res, result);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/queue/drain — HMAC-authenticated webhook queue drain ──────────
  // Public path (no operator gate) but authenticated by HMAC-SHA256 over
  // "<timestamp>.POST./api/queue/drain" (x-signature / x-timestamp, ≤5 min),
  // byte-for-byte identical to wakeBackend() in pathguru-webhook/src/index.js.
  // Fails closed: a missing secret is 503, never an unauthenticated drain.
  if (req.method === 'POST' && path === '/api/queue/drain') {
    const secret = (process.env.INBOUND_WEBHOOK_SECRET || '').trim();
    if (!secret) {
      console.error('[Queue] drain rejected: INBOUND_WEBHOOK_SECRET not set');
      err(res, 'Queue drain unavailable: INBOUND_WEBHOOK_SECRET not set', 503);
      return;
    }

    const timestamp = req.headers['x-timestamp'];
    const signature = req.headers['x-signature'];
    if (!timestamp || !signature) {
      console.error('[Queue] drain rejected: missing x-timestamp/x-signature');
      err(res, 'Invalid signature or stale timestamp', 401);
      return;
    }

    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) {
      console.error('[Queue] drain rejected: stale timestamp');
      err(res, 'Invalid signature or stale timestamp', 401);
      return;
    }

    const expected = createHmac('sha256', secret)
      .update(`${timestamp}.POST./api/queue/drain`)
      .digest('hex');
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(String(signature), 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      console.error('[Queue] drain rejected: signature mismatch');
      err(res, 'Invalid signature or stale timestamp', 401);
      return;
    }

    console.log('[Queue] drain authorised');
    // Record the authorised-drain heartbeat and run the invariant sweep; the
    // sweep posts alerts but must not delay the drain response.
    try {
      const { recordDrainAuthorised, sweepInvariants } = await import('./skills/invariantAlerts.js');
      await recordDrainAuthorised();
      sweepInvariants().catch((e) => console.warn('[Invariant] sweep error:', e.message));
    } catch (e) {
      console.warn('[Invariant] heartbeat record failed:', e.message);
    }
    try {
      await readRawBody(req); // drain the request stream (unused by this route)
      const { drainWebhookQueue } = await import('./skills/webhookQueue.js');
      const summary = await drainWebhookQueue();
      // The Worker's 5-minute wake is also the job bus safety net.
      import('./skills/jobRunner.js').then((m) => m.tickOnce()).catch((e) => console.warn('[JobRunner] drain tick:', e.message));
      // …and the mail safety net: Zoho inbox poll + approved-reply sends.
      import('./skills/emailTransport.js').then((m) => m.runMailTick()).catch((e) => console.warn('[EmailTransport] drain tick:', e.message));
      json(res, summary);
    } catch (e) {
      console.error('[Queue] drain error:', e.message);
      err(res, e.message, 500);
    }
    return;
  }

  // ── C2C Funnel: lead magnet → email → nurture → attribution ───────────────
  if (req.method === 'GET' && path === '/api/funnel/lead-magnets') {
    try {
      const { listLeadMagnets } = await import('./skills/leadMagnetFunnel.js');
      json(res, await listLeadMagnets());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  if (req.method === 'POST' && path === '/api/funnel/lead-magnet') {
    try {
      const body = await readBody(req);
      const { createLeadMagnet } = await import('./skills/leadMagnetFunnel.js');
      json(res, await createLeadMagnet(body));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  if (req.method === 'POST' && path === '/api/funnel/capture') {
    try {
      const body = await readBody(req);
      const { captureLeadMagnet } = await import('./skills/leadMagnetFunnel.js');
      json(res, await captureLeadMagnet(body));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  if (req.method === 'GET' && path === '/api/funnel/attribution') {
    try {
      const range = url.searchParams.get('range') || '30d';
      const { getAttributionDashboard } = await import('./skills/attributionDashboard.js');
      json(res, await getAttributionDashboard(range));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  if (req.method === 'GET' && path === '/api/cron/nurture') {
    if (!verifyCronAuth(req, url)) { cronAuthFail(res, err); return; }
    try {
      const { processNurtureQueue } = await import('./skills/leadMagnetFunnel.js');
      json(res, await processNurtureQueue());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GEM Lattice / Synthesizer crystallization ───────────────────────────
  if (req.method === 'POST' && path === '/api/agents/synthesizer/crystallize') {
    try {
      const body = await readBody(req);
      json(res, await synthesizer.crystallize(body));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  if (req.method === 'GET' && path === '/api/agents/synthesizer/gems') {
    try {
      const q = url.searchParams.get('q') || '';
      const domain = url.searchParams.get('domain') || 'general';
      json(res, { gems: await synthesizer.mineGems(q, [domain]) });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  if (req.method === 'GET' && path === '/api/agents/synthesizer/crystallizations') {
    try {
      const db = getSupabase();
      if (!db) { json(res, { items: [] }); return; }
      const { data } = await db.from('gem_crystallizations').select('*').order('created_at', { ascending: false }).limit(20);
      json(res, { items: data || [] });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── Engagement Delivery OS ──────────────────────────────────────────────
  if (req.method === 'GET' && path === '/api/engagements') {
    try {
      const status = url.searchParams.get('status') || undefined;
      const { listEngagements } = await import('./skills/engagementDelivery.js');
      json(res, await listEngagements({ status }));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  if (req.method === 'GET' && path.startsWith('/api/engagements/') && path.split('/').length === 4
      && !['board', 'ready', 'create'].includes(path.split('/')[3])) {
    try {
      const id = path.split('/')[3];
      const { getEngagementDetail } = await import('./skills/engagementDelivery.js');
      json(res, await getEngagementDetail(id));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  if (req.method === 'POST' && path.match(/^\/api\/engagements\/[^/]+\/milestones\/[^/]+\/signoff$/)) {
    try {
      const parts = path.split('/');
      const milestoneId = parts[5];
      const body = await readBody(req);
      const { signOffMilestone } = await import('./skills/engagementDelivery.js');
      json(res, await signOffMilestone(milestoneId, body.signedOffBy || 'Boss'));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  if (req.method === 'PATCH' && path.match(/^\/api\/engagements\/deliverables\/[^/]+$/)) {
    try {
      const id = path.split('/')[4];
      const body = await readBody(req);
      const { updateDeliverable } = await import('./skills/engagementDelivery.js');
      json(res, await updateDeliverable(id, body));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── Partner economics ─────────────────────────────────────────────────
  if (req.method === 'GET' && path === '/api/ops/economics') {
    try {
      const { getEconomicsDashboard } = await import('./skills/partnerEconomics.js');
      json(res, await getEconomicsDashboard());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  if (req.method === 'PATCH' && path.match(/^\/api\/engagements\/[^/]+\/economics$/)) {
    try {
      const engagementId = path.split('/')[3];
      const body = await readBody(req);
      const { updateEngagementEconomics } = await import('./skills/partnerEconomics.js');
      json(res, await updateEngagementEconomics(engagementId, body));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── Client 360 ────────────────────────────────────────────────────────
  if (req.method === 'GET' && path === '/api/clients') {
    try {
      const { listClientAccounts } = await import('./skills/client360.js');
      json(res, await listClientAccounts());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  if (req.method === 'GET' && path.startsWith('/api/clients/') && path.split('/').length === 4) {
    try {
      const id = path.split('/')[3];
      const { getClient360 } = await import('./skills/client360.js');
      json(res, await getClient360(id));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── Utilization ───────────────────────────────────────────────────────
  if (req.method === 'GET' && path === '/api/ops/utilization') {
    try {
      const { computeCurrentUtilization } = await import('./skills/utilization.js');
      json(res, await computeCurrentUtilization());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── NPS ───────────────────────────────────────────────────────────────
  if (req.method === 'GET' && path === '/api/ops/nps') {
    try {
      const { getNpsDashboard } = await import('./skills/npsSurvey.js');
      json(res, await getNpsDashboard());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  if (req.method === 'GET' && path === '/api/nps/respond') {
    try {
      const id = url.searchParams.get('id');
      const score = url.searchParams.get('score');
      const comment = url.searchParams.get('comment') || '';
      if (!id || score == null) { err(res, 'id and score required', 400); return; }
      const { recordNpsResponse } = await import('./skills/npsSurvey.js');
      await recordNpsResponse(id, score, comment);
      res.writeHead(302, { Location: 'https://www.digitafusion.com/?nps=thanks' });
      res.end();
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── ERP / invoices ────────────────────────────────────────────────────
  if (req.method === 'POST' && path === '/api/invoices') {
    try {
      const body = await readBody(req);
      const { createInvoice } = await import('./skills/erpHooks.js');
      json(res, await createInvoice(body));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // Operator only (deny-by-default gate): it marks invoices paid and has no
  // signature of its own. An ERP integration calls it with the operator bearer token.
  if (req.method === 'POST' && path === '/api/webhooks/erp') {
    try {
      const body = await readBody(req);
      const { handleErpWebhook } = await import('./skills/erpHooks.js');
      json(res, await handleErpWebhook(body));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  if (req.method === 'GET' && path === '/api/cron/engagement-drift') {
    if (!verifyCronAuth(req, url)) { cronAuthFail(res, err); return; }
    try {
      const { checkEngagementDrift } = await import('./skills/engagementDelivery.js');
      const drift = await checkEngagementDrift();
      if (drift.overdue?.length) {
        const { sendImmediate } = await import('./skills/notifier.js');
        await sendImmediate('Engagement drift', drift.overdue.map(o => `${o.client}: ${o.milestone}`).join('\n'), 'whatsapp');
      }
      json(res, drift);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  if (req.method === 'GET' && path === '/api/cron/ops-snapshot') {
    if (!verifyCronAuth(req, url)) { cronAuthFail(res, err); return; }
    try {
      const { snapshotUtilization } = await import('./skills/utilization.js');
      const { checkOverdueInvoices } = await import('./skills/erpHooks.js');
      const { processDueNpsSurveys } = await import('./skills/npsSurvey.js');
      json(res, {
        utilization: await snapshotUtilization(),
        invoices: await checkOverdueInvoices(),
        nps: await processDueNpsSurveys(),
      });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/agents/nexus/lifecycle  — sync a client milestone
  //   body: { milestone, leadId, clientName, track, agentId, data }
  if (req.method === 'POST' && path === '/api/agents/nexus/lifecycle') {
    try {
      const body = await readBody(req);
      const { milestone, ...payload } = body;
      if (!milestone) { err(res, 'milestone is required', 400); return; }
      json(res, await AGENTS.nexus.syncClientLifecycle(milestone, payload));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/agents/nexus/daily-briefing  — generate morning briefing
  if (req.method === 'POST' && path === '/api/agents/nexus/daily-briefing') {
    if (!verifyCronAuth(req, url)) { cronAuthFail(res, err); return; }
    try {
      // Idempotent per UTC day; ?force=1 regenerates without re-sending WhatsApp.
      json(res, await runScheduledBriefing('morning', 'POST /api/agents/nexus/daily-briefing', { force: url.searchParams.get('force') === '1' }));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/agents/nexus/task-hygiene — cancel stale tasks, dedupe research, reconcile ghosts
  if (req.method === 'POST' && path === '/api/agents/nexus/task-hygiene') {
    if (!verifyCronAuth(req, url)) { cronAuthFail(res, err); return; }
    try {
      const { runTaskHygiene } = await import('./skills/taskHygiene.js');
      const dryRun = url.searchParams.get('dryRun') === '1';
      json(res, await runTaskHygiene({ dryRun }));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/cron/morning-briefing — external cron (cron-job.org, GitHub Actions)
  if (req.method === 'GET' && path === '/api/cron/morning-briefing') {
    if (!verifyCronAuth(req, url)) { cronAuthFail(res, err); return; }
    try {
      json(res, await runScheduledBriefing('morning', 'GET /api/cron/morning-briefing'));
    } catch (e) {
      console.error('[Cron] morning-briefing failed:', e.message);
      err(res, e.message, 500);
    }
    return;
  }

  // GET /api/cron/morning-digest — 07:00 WAT ops digest → SLACK_OPS_CHANNEL
  /* GET /api/cron/provider-health — which AI keys actually work, right now.
     Every AI fault this estate has had was a provider problem in disguise: a
     retired Groq model surfaced as "blog publish failed", a dead Tavily key as
     six weeks of two-word briefs. The fallback chain hides the cause by design,
     so there has to be one place that asks each provider directly. Same boot
     check runs at startup; this route re-runs it without a redeploy. */
  if (req.method === 'GET' && path === '/api/cron/provider-health') {
    if (!verifyCronAuth(req, url)) { cronAuthFail(res, err); return; }
    try {
      const { checkProviders } = await import('./aiProviders.js');
      json(res, await checkProviders());
    } catch (e) {
      console.error('[AI] provider-health failed:', e.message);
      err(res, e.message, 500);
    }
    return;
  }

  /* ── Prompt library & registry ─────────────────────────────────────────
     Behind the operator gate like every other /api/* route.

     OPERATOR-FACING TODAY. Nothing served here is resolved into any agent's
     live prompt — Nexus, Aria, Atlas and the rest keep the prompts they were
     designed with, in their own files. The registry supports an `agent`
     audience so that lane exists when a prompt is ready to move, and until one
     is, this stays the library the human reaches for.

     Every prompt resolves from backend/prompts unless an override has been
     published; the registry stores only what the repo cannot. See
     skills/promptRegistry.js. */
  if (req.method === 'GET' && path === '/api/prompts') {
    try {
      const { searchPrompts, categoryCounts, INDUSTRIES, CLAUSES, CLAUSE_PRESETS, variablesIn } =
        await import('./prompts/index.js');
      const { registryIndex, usageSummary } = await import('./skills/promptRegistry.js');
      const q = url.searchParams.get('q') || '';
      const category = url.searchParams.get('category') || null;
      const list = searchPrompts(q, category);

      /* Registry state and usage are fetched alongside the list rather than
         per-card. Seventy-two cards asking one question each is seventy-two
         round trips to answer something two queries already know. */
      const [registry, usage] = await Promise.all([
        registryIndex().catch(() => ({})),
        usageSummary({ days: 60 }).catch(() => ({ byPrompt: {} })),
      ]);

      json(res, {
        total: list.length,
        categories: categoryCounts(),
        industries: INDUSTRIES.map(({ id, name }) => ({ id, name })),
        clauses: CLAUSES.map(({ id, name, guards }) => ({ id, name, guards })),
        presets: CLAUSE_PRESETS,
        registry,
        usage: usage.byPrompt || {},
        usageDays: usage.days || 60,
        prompts: list.map((p) => ({ ...p, variables: variablesIn(p.body) })),
      });
    } catch (e) {
      console.error('[Prompts] list failed:', e.message);
      err(res, e.message, 500);
    }
    return;
  }

  /* Full text of one industry block or clause, for copying on its own. */
  if (req.method === 'GET' && path === '/api/prompts/blocks') {
    try {
      const { INDUSTRIES, CLAUSES } = await import('./prompts/index.js');
      json(res, { industries: INDUSTRIES, clauses: CLAUSES });
    } catch (e) {
      err(res, e.message, 500);
    }
    return;
  }

  /* POST /api/prompts/compose — the assembled text.
     Composition happens on the server so the console, a future Slack command
     and anything else all get byte-identical output from identical input. Two
     places doing their own assembly is two places to drift. */
  if (req.method === 'POST' && path === '/api/prompts/compose') {
    try {
      const body = await readBody(req);
      const { resolvePrompt } = await import('./skills/promptRegistry.js');
      const out = await resolvePrompt(body.promptId, {
        vars: body.vars || {},
        industry: body.industry || null,
        clauses: body.clauses || [],
      });
      json(res, out);
    } catch (e) {
      err(res, e.message, /unknown prompt/.test(e.message) ? 404 : 400);
    }
    return;
  }

  /* POST /api/prompts/used — record that a prompt was copied.
     Deliberately fire-and-forget from the caller's point of view: a telemetry
     write must never be the reason a copy appears to have failed. */
  if (req.method === 'POST' && path === '/api/prompts/used') {
    try {
      const body = await readBody(req);
      const { recordUsage } = await import('./skills/promptRegistry.js');
      json(res, await recordUsage(body));
    } catch (e) {
      json(res, { recorded: false, error: e.message });
    }
    return;
  }

  /* GET /api/prompts/usage?days=30 — counts per prompt, and what is never used. */
  if (req.method === 'GET' && path === '/api/prompts/usage') {
    try {
      const { usageSummary } = await import('./skills/promptRegistry.js');
      const days = Math.min(365, Math.max(1, parseInt(url.searchParams.get('days') || '30', 10) || 30));
      json(res, await usageSummary({ days }));
    } catch (e) {
      err(res, e.message, 500);
    }
    return;
  }

  /* ── One prompt: history, drafts, publish, revert ──────────────────────
     /api/prompts/<id>/<action>. Prompt ids contain a dot ('assess.report-draft')
     but never a slash, so a four-segment split is unambiguous. */
  if (path.startsWith('/api/prompts/') && path.split('/').length === 5) {
    const [, , , rawId, action] = path.split('/');
    const promptId = decodeURIComponent(rawId);
    try {
      const reg = await import('./skills/promptRegistry.js');

      if (req.method === 'GET' && action === 'versions') {
        json(res, await reg.versionsOf(promptId));
        return;
      }
      if (req.method === 'POST' && action === 'draft') {
        const body = await readBody(req);
        json(res, await reg.saveDraft(promptId, body.body, { note: body.note || null }));
        return;
      }
      if (req.method === 'POST' && action === 'publish') {
        const body = await readBody(req);
        const version = parseInt(body.version, 10);
        if (!Number.isFinite(version)) { err(res, 'version is required', 400); return; }
        json(res, await reg.publishVersion(promptId, version));
        return;
      }
      if (req.method === 'POST' && action === 'revert') {
        json(res, await reg.revertToSeed(promptId));
        return;
      }
    } catch (e) {
      err(res, e.message, /unknown prompt|has no version/.test(e.message) ? 404 : 400);
      return;
    }
  }

  if (req.method === 'GET' && path === '/api/cron/morning-digest') {
    if (!verifyCronAuth(req, url)) { cronAuthFail(res, err); return; }
    try {
      const { postMorningDigest } = await import('./skills/morningDigest.js');
      json(res, await postMorningDigest());
    } catch (e) {
      console.error('[Cron] morning-digest failed:', e.message);
      err(res, e.message, 500);
    }
    return;
  }

  // GET /api/cron/invariant-sweep — check broken invariants → SLACK_OPS_CHANNEL
  if (req.method === 'GET' && path === '/api/cron/invariant-sweep') {
    if (!verifyCronAuth(req, url)) { cronAuthFail(res, err); return; }
    try {
      const { sweepInvariants } = await import('./skills/invariantAlerts.js');
      json(res, await sweepInvariants());
    } catch (e) {
      console.error('[Cron] invariant-sweep failed:', e.message);
      err(res, e.message, 500);
    }
    return;
  }

  // GET /api/cron/tasks-purge — nightly 30-day journal purge
  if (req.method === 'GET' && path === '/api/cron/tasks-purge') {
    if (!verifyCronAuth(req, url)) { cronAuthFail(res, err); return; }
    try {
      const { runNightlyPurge } = await import('./skills/taskPurge.js');
      json(res, await runNightlyPurge());
    } catch (e) {
      console.error('[Cron] tasks-purge failed:', e.message);
      err(res, e.message, 500);
    }
    return;
  }

  // GET /api/cron/evening-briefing
  if (req.method === 'GET' && path === '/api/cron/evening-briefing') {
    if (!verifyCronAuth(req, url)) { cronAuthFail(res, err); return; }
    try {
      json(res, await runScheduledBriefing('evening', 'GET /api/cron/evening-briefing'));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/cron/content-cadence — retired. Content is now commissioned, not scheduled.
  if (req.method === 'GET' && path === '/api/cron/content-cadence') {
    json(res, { error: 'content is now commissioned, not scheduled — see /api/content/commission' }, 410);
    return;
  }

  // GET /api/cron/process-scheduled-content — retired. Content is now commissioned, not scheduled.
  if (req.method === 'GET' && path === '/api/cron/process-scheduled-content') {
    json(res, { error: 'content is now commissioned, not scheduled — see /api/content/commission' }, 410);
    return;
  }

  // GET /api/cron/run-jobs — one agent job bus tick (safety net for the in-process runner)
  if (req.method === 'GET' && path === '/api/cron/run-jobs') {
    if (!verifyCronAuth(req, url)) { cronAuthFail(res, err); return; }
    try {
      const { tickOnce } = await import('./skills/jobRunner.js');
      json(res, await tickOnce());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/agents/jobs — job bus status + recent dead letters (operator)
  if (req.method === 'GET' && path === '/api/agents/jobs') {
    try {
      const db = getSupabase();
      if (!db) { err(res, 'Supabase not configured', 503); return; }
      const { getJobBusStats } = await import('./skills/jobRunner.js');
      const status = url.searchParams.get('status');
      let q = db.from('tasks')
        .select('id, title, agent_id, status, attempts, max_attempts, next_attempt_at, error, created_at, completed_at')
        .eq('runnable', true).order('created_at', { ascending: false }).limit(50);
      if (status) q = q.eq('status', status);
      const { data, error } = await q;
      if (error) { err(res, error.message, 500); return; }
      json(res, { stats: await getJobBusStats({ db }), jobs: data || [] });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/agents/jobs/:id/retry — requeue a dead-lettered/failed job (operator)
  {
    const m = req.method === 'POST' && path.match(/^\/api\/agents\/jobs\/([0-9a-f-]{36})\/retry$/i);
    if (m) {
      try {
        const { retryJob } = await import('./skills/jobRunner.js');
        const r = await retryJob(m[1]);
        r.ok ? json(res, r) : err(res, r.error, 404);
      } catch (e) { err(res, e.message, 500); }
      return;
    }
  }

  // GET /api/cron/process-orchestration — due campaign steps → agent delegation
  if (req.method === 'GET' && path === '/api/cron/process-orchestration') {
    if (!verifyCronAuth(req, url)) { cronAuthFail(res, err); return; }
    try {
      json(res, await AGENTS.nexus.processOrchestrationCampaigns());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/cron/commission-retry — retry content commissions whose draft failed
  if (req.method === 'GET' && path === '/api/cron/commission-retry') {
    if (!verifyCronAuth(req, url)) { cronAuthFail(res, err); return; }
    try {
      const { retryFailedCommissionDrafts } = await import('./skills/contentCommissionPipeline.js');
      json(res, await retryFailedCommissionDrafts());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/inbound/:id/redraft — re-run classify/draft for a stuck inbound email (operator).
  // Never sends: the draft lands in the normal Slack approval gate.
  {
    const m = req.method === 'POST' && path.match(/^\/api\/inbound\/([0-9a-f-]{36})\/redraft$/i);
    if (m) {
      try {
        const r = await AGENTS.nexus.redraftInboundMessage(m[1]);
        r.ok === false ? err(res, r.error, 409) : json(res, r);
      } catch (e) { err(res, e.message, 500); }
      return;
    }
  }

  // GET /api/agents/nexus/campaigns — list orchestration campaigns + steps
  if (req.method === 'GET' && path === '/api/agents/nexus/campaigns') {
    try {
      const limit = parseInt(url.searchParams.get('limit') || '10', 10);
      json(res, await AGENTS.nexus.listCampaigns({ limit }));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/cron/content-suggestions — Nexus proposes a commission from search intent
  // (cadence-limited; Tosin still approves the angle in Slack before anything runs)
  if (req.method === 'GET' && path === '/api/cron/content-suggestions') {
    if (!verifyCronAuth(req, url)) { cronAuthFail(res, err); return; }
    try {
      const { proposeContentFromSearchIntent } = await import('./skills/nexusContentSignals.js');
      json(res, await proposeContentFromSearchIntent());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/agents/nexus/content-suggestions — same, on demand (operator); ignores cadence
  if (req.method === 'POST' && path === '/api/agents/nexus/content-suggestions') {
    try {
      const { proposeContentFromSearchIntent } = await import('./skills/nexusContentSignals.js');
      json(res, await proposeContentFromSearchIntent({ force: true }));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/cron/engagement-retune — weekly client blueprint adjustments
  if (req.method === 'GET' && path === '/api/cron/engagement-retune') {
    if (!verifyCronAuth(req, url)) { cronAuthFail(res, err); return; }
    try {
      json(res, await AGENTS.nexus.retuneEngagements());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── Marketer v1 (client acquisition; MARKETER_ENABLED=1 to run/send) ──────
  // GET /api/marketer/unsubscribe?p=<prospectId>&t=<hmac> — PUBLIC opt-out link
  if (req.method === 'GET' && path === '/api/marketer/unsubscribe') {
    try {
      const { unsubscribeProspect } = await import('./skills/marketer/marketer.js');
      const r = await unsubscribeProspect(url.searchParams.get('p') || '', url.searchParams.get('t') || '');
      res.writeHead(r.ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(r.ok
        ? '<!doctype html><meta charset="utf-8"><title>Unsubscribed</title><body style="font-family:sans-serif;max-width:520px;margin:60px auto"><h2>You are unsubscribed</h2><p>Digital Fusion Labs (DigiFusion) will not email this address again.</p></body>'
        : '<!doctype html><meta charset="utf-8"><title>Link not valid</title><body style="font-family:sans-serif;max-width:520px;margin:60px auto"><h2>This link is not valid</h2><p>Reply "unsubscribe" to the email instead and we will remove you.</p></body>');
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/cron/marketer-run — enqueue today's prospect run (idempotent per UTC day)
  if (req.method === 'GET' && path === '/api/cron/marketer-run') {
    if (!verifyCronAuth(req, url)) { cronAuthFail(res, err); return; }
    try {
      const { scheduleDailyRun } = await import('./skills/marketer/marketer.js');
      json(res, await scheduleDailyRun());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/cron/marketer-send — send approved outreach within window + cap
  if (req.method === 'GET' && path === '/api/cron/marketer-send') {
    if (!verifyCronAuth(req, url)) { cronAuthFail(res, err); return; }
    try {
      const { runSendTick } = await import('./skills/marketer/marketer.js');
      json(res, await runSendTick());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/cron/mail-tick — Zoho inbox poll + send approved replies (no-op in make mode)
  if (req.method === 'GET' && path === '/api/cron/mail-tick') {
    if (!verifyCronAuth(req, url)) { cronAuthFail(res, err); return; }
    try {
      const { runMailTick } = await import('./skills/emailTransport.js');
      json(res, await runMailTick());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/email/transport — which way mail flows + inbox poll health (operator)
  if (req.method === 'GET' && path === '/api/email/transport') {
    try {
      const { getEmailTransportStatus } = await import('./skills/emailTransport.js');
      json(res, await getEmailTransportStatus());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── Ops room (operator-gated: these are non-public /api/* paths) ──────────
  // GET /api/ops/briefs?status=…   list · GET /api/ops/briefs/:id   thread + blueprint
  // POST /api/ops/briefs {text}    open a brief from the console (OPS_ROOM_ENABLED=1)
  // POST /api/ops/briefs/:id/cancel · GET /api/ops/status
  if (path === '/api/ops/status' && req.method === 'GET') {
    try {
      const { getOpsRoomStatus, formatOpsRoomLine } = await import('./skills/opsRoom/opsRoom.js');
      const s = await getOpsRoomStatus();
      json(res, { ...s, line: formatOpsRoomLine(s) });
    } catch (e) { err(res, e.message, 500); }
    return;
  }
  if (path === '/api/ops/briefs' && req.method === 'GET') {
    try {
      const { listBriefs } = await import('./skills/opsRoom/opsRoom.js');
      json(res, { briefs: await listBriefs({ status: url.searchParams.get('status'), limit: url.searchParams.get('limit') }) });
    } catch (e) { err(res, e.message, 500); }
    return;
  }
  if (path === '/api/ops/briefs' && req.method === 'POST') {
    try {
      const raw = await readRawBody(req);
      let body = {};
      try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch {}
      const { createBrief } = await import('./skills/opsRoom/opsRoom.js');
      const r = await createBrief({ text: body.text, source: body.leadId ? 'aria' : 'console', sourceRef: body.leadId || null });
      if (!r.ok && !r.duplicate) { err(res, r.error, 400); return; }
      json(res, r);
    } catch (e) { err(res, e.message, 500); }
    return;
  }
  if (/^\/api\/ops\/briefs\/[0-9a-f-]{36}$/.test(path) && req.method === 'GET') {
    try {
      const { getBriefDetail } = await import('./skills/opsRoom/opsRoom.js');
      const r = await getBriefDetail(path.split('/')[4]);
      if (!r) { err(res, 'not found', 404); return; }
      json(res, r);
    } catch (e) { err(res, e.message, 500); }
    return;
  }
  if (/^\/api\/ops\/briefs\/[0-9a-f-]{36}\/cancel$/.test(path) && req.method === 'POST') {
    try {
      const { cancelBrief } = await import('./skills/opsRoom/opsRoom.js');
      const r = await cancelBrief(path.split('/')[4]);
      if (!r.ok) { err(res, r.error, 409); return; }
      json(res, r);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/marketer/status — funnel counts (operator)
  if (req.method === 'GET' && path === '/api/marketer/status') {
    try {
      const { getMarketerStatus, formatMarketerStatusLine } = await import('./skills/marketer/marketer.js');
      const status = await getMarketerStatus();
      json(res, { ...status, line: formatMarketerStatusLine(status) });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/marketer/prospects?status=drafted&limit=50 (operator)
  if (req.method === 'GET' && path === '/api/marketer/prospects') {
    try {
      const db = getSupabase();
      if (!db) { err(res, 'Supabase not configured', 503); return; }
      let q = db.from('marketer_prospect')
        .select('id, domain, company_name, website, market, city, sector, sender_persona, contact_email, contact_source_url, source_url, consent_basis, fit_score, fit_reasons, status, lost_reason, drafted_at, approved_at, sent_at, replied_at, reply_sentiment, lead_id, last_error, created_at, updated_at')
        .order('updated_at', { ascending: false })
        .limit(Math.min(200, parseInt(url.searchParams.get('limit') || '50', 10) || 50));
      const st = url.searchParams.get('status');
      if (st) q = q.eq('status', st);
      const { data, error } = await q;
      if (error) { err(res, error.message, 500); return; }
      json(res, { prospects: data || [] });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/marketer/run — enqueue a prospect run now (operator; still needs MARKETER_ENABLED=1)
  if (req.method === 'POST' && path === '/api/marketer/run') {
    try {
      const { scheduleDailyRun } = await import('./skills/marketer/marketer.js');
      json(res, await scheduleDailyRun({ force: true }));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/marketer/prospects/:id/outcome { outcome: 'won'|'lost', note } (operator)
  if (req.method === 'POST' && /^\/api\/marketer\/prospects\/[^/]+\/outcome$/.test(path)) {
    try {
      const body = await readBody(req);
      const { setProspectOutcome } = await import('./skills/marketer/marketer.js');
      const r = await setProspectOutcome(decodeURIComponent(path.split('/')[4]), body.outcome, { note: body.note || '' });
      if (!r.ok) { err(res, r.error, 400); return; }
      json(res, r);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/marketer/suppress { value: 'name@company.com' | 'company.com', reason } (operator)
  if (req.method === 'POST' && path === '/api/marketer/suppress') {
    try {
      const body = await readBody(req);
      const { suppress } = await import('./skills/marketer/compliance.js');
      if (!body.value) { err(res, 'value required', 400); return; }
      await suppress(getSupabase(), body.value, { reason: body.reason || 'manual', source: 'operator' });
      json(res, { ok: true });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/marketer/zoho/accounts — setup helper: lists Zoho Mail accountIds (operator)
  if (req.method === 'GET' && path === '/api/marketer/zoho/accounts') {
    try {
      const { listZohoAccounts, zohoMissingVars } = await import('./skills/marketer/zohoMail.js');
      const missing = zohoMissingVars({ requireAccount: false });
      if (missing.length) { err(res, `Set ${missing.join(', ')} first`, 400); return; }
      json(res, { accounts: await listZohoAccounts(), missingForSending: zohoMissingVars() });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/marketer/import (operator) { rows:[...] | csv:"...", dryRun?:true, defaults?:{sector,source,market,city,mailbox}, batch?:string }
  // Import prospects. Rows with a sent date are logged as proposals already sent by hand and enter the follow-up
  // sequence from that date; rows without one become qualified prospects for the normal first-touch draft.
  // DRY RUN BY DEFAULT: pass "dryRun": false to write. Nothing is ever sent from here.
  if (req.method === 'POST' && (path === '/api/marketer/import' || path === '/api/marketer/proposals')) {
    try {
      const body = await readBody(req);
      const { importProspects, parseCsv } = await import('./skills/marketer/importProspects.js');
      const rowsIn = Array.isArray(body.rows) ? body.rows : (typeof body.csv === 'string' ? parseCsv(body.csv) : null);
      if (!rowsIn) { err(res, 'send "rows" (array of objects) or "csv" (text with a header row)', 400); return; }
      const out = await importProspects({
        rows: rowsIn, defaults: body.defaults || {}, batch: body.batch || null,
        dryRun: body.dryRun !== false, requireSentAt: path === '/api/marketer/proposals',
      });
      json(res, out, out.errors?.length && !out.created?.length && !out.linked?.length && !out.dryRun ? 400 : 200);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/marketer/sequence — follow-up sequence status (operator)
  if (req.method === 'GET' && path === '/api/marketer/sequence') {
    try {
      const db = getSupabase();
      if (!db) { err(res, 'Supabase not configured', 503); return; }
      const { loadConfig } = await import('./skills/marketer/config.js');
      const cfg = await loadConfig(db);
      const f = await db.from('marketer_followup').select('id, prospect_id, step, status, due_at, sent_at, skip_reason, draft_subject').order('created_at', { ascending: false }).limit(Math.min(200, parseInt(url.searchParams.get('limit') || '50', 10) || 50));
      json(res, { sequence: cfg.sequence, campaigns: cfg.campaigns, followups: f.data || [], note: f.error ? 'apply migration 0053 to enable follow-ups: ' + f.error.message : undefined });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/marketer/followups/run { force? } — draft the follow-ups that are due now (they go to Slack for approval)
  if (req.method === 'POST' && path === '/api/marketer/followups/run') {
    try {
      const body = await readBody(req);
      const { planFollowups } = await import('./skills/marketer/sequence.js');
      json(res, await planFollowups({ force: Boolean(body.force) }));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/marketer/bounces/scan { days?:60, apply?:true } — find bounces already in the inbox and suppress hard ones
  if (req.method === 'POST' && path === '/api/marketer/bounces/scan') {
    try {
      const body = await readBody(req);
      const { scanBounces } = await import('./skills/marketer/bounces.js');
      json(res, await scanBounces({ days: Math.min(365, Math.max(1, parseInt(body.days, 10) || 60)), apply: body.apply !== false }));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/marketer/approvals/batch { ids?:[...], postCard?:true } — approve a list of Marketer drafts, or post the Slack batch card
  if (req.method === 'POST' && path === '/api/marketer/approvals/batch') {
    try {
      const body = await readBody(req);
      const bm = await import('./skills/marketer/batchApprove.js');
      if (body.postCard) { json(res, await bm.postBatchApprovalCard({ min: 1 })); return; }
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
      if (!ids.length) { err(res, 'ids required (or postCard:true)', 400); return; }
      json(res, await bm.batchApprove({ ids, decidedBy: 'operator-api', surface: 'api' }));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/marketer/zoho/sent?limit=100&start=0&keyword=proposal|school&since=2026-11-01 — READ-ONLY list of the
  // mailbox's Sent folder, shaped as import rows (operator). Review, then POST them to /api/marketer/proposals.
  if (req.method === 'GET' && path === '/api/marketer/zoho/sent') {
    try {
      const { readZohoSent, zohoMissingVars } = await import('./skills/marketer/zohoMail.js');
      const { proposalsFromSent } = await import('./skills/marketer/importProspects.js');
      const missing = zohoMissingVars();
      if (missing.length) { err(res, 'Set ' + missing.join(', ') + ' first', 400); return; }
      const sent = await readZohoSent({ limit: Math.min(200, parseInt(url.searchParams.get('limit') || '100', 10) || 100), start: parseInt(url.searchParams.get('start') || '1', 10) || 1, folderId: url.searchParams.get('folderId') || undefined });
      if (!sent.ok) { err(res, (sent.error || 'could not read the Sent folder') + (sent.hint ? ' — ' + sent.hint : ''), 502); return; }
      const since = url.searchParams.get('since');
      json(res, {
        folderId: sent.folderId, messages: sent.messages.length,
        rows: proposalsFromSent(sent.messages, { keyword: url.searchParams.get('keyword') || null, mailbox: process.env.ZOHO_FROM || 'enquiries@digitafusion.com', sinceMs: since ? Date.parse(since) : null }),
      });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── IP Factory ───────────────────────────────────────────────────────────
  if (req.method === 'POST' && path === '/api/ip-factory/synthesize') {
    try {
      const body = await readBody(req);
      const { runIpFactory } = await import('./skills/ipFactory.js');
      json(res, await runIpFactory(body));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  if (req.method === 'GET' && path === '/api/ip-factory/catalog') {
    try {
      const { getIpFactoryCatalog } = await import('./skills/ipFactory.js');
      json(res, await getIpFactoryCatalog());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  if (req.method === 'POST' && path === '/api/ip-factory/promote') {
    try {
      const body = await readBody(req);
      const { promoteFrameworkToDna } = await import('./skills/ipFactory.js');
      if (!body.slug || !body.title) { err(res, 'slug and title required', 400); return; }
      json(res, await promoteFrameworkToDna(body));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── Client Blueprint ─────────────────────────────────────────────────────
  if (req.method === 'POST' && path === '/api/client-blueprint') {
    try {
      const body = await readBody(req);
      json(res, await AGENTS.nexus.createClientBlueprint(body));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  if (req.method === 'GET' && path === '/api/client-blueprint') {
    try {
      json(res, await AGENTS.nexus.listClientBlueprints());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  if (req.method === 'GET' && path.startsWith('/api/client-blueprint/')) {
    try {
      const id = path.slice('/api/client-blueprint/'.length);
      const bp = await AGENTS.nexus.getClientBlueprint(id);
      if (!bp) { err(res, 'Blueprint not found', 404); return; }
      json(res, bp);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── C2C Growth Engine ────────────────────────────────────────────────────
  if (req.method === 'POST' && path === '/api/c2c/pillar-plan') {
    try {
      const body = await readBody(req);
      json(res, await AGENTS.nexus.planC2cGrowth(body));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  if (req.method === 'POST' && path === '/api/c2c/playbook-teasers') {
    try {
      const body = await readBody(req);
      if (!body.playbookSlug) { err(res, 'playbookSlug required', 400); return; }
      json(res, { teasers: await AGENTS.nexus.derivePlaybookBlogTeasers(body.playbookSlug, body.count || 3) });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/agents/nexus/pipeline  — client pipeline view
  if (req.method === 'GET' && path === '/api/agents/nexus/pipeline') {
    try {
      json(res, await AGENTS.nexus.getPipelineView());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/agents/nexus/ceo-ops — Digital CEO dashboard (cadence, approvals, queue)
  if (req.method === 'GET' && path === '/api/agents/nexus/ceo-ops') {
    try {
      json(res, await AGENTS.nexus.getCeoOpsStatus());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET/PUT /api/settings/content-authors — domain → author routing
  if (path === '/api/settings/content-authors') {
    try {
      const { loadContentAuthorSettings, saveContentAuthorSettings, listAuthorProfiles } =
        await import('./skills/contentAuthorSettings.js');
      if (req.method === 'GET') {
        const settings = await loadContentAuthorSettings();
        json(res, { settings, profiles: listAuthorProfiles() });
        return;
      }
      if (req.method === 'PUT' || req.method === 'POST') {
        const body = await readBody(req);
        const settings = await saveContentAuthorSettings(body);
        json(res, { settings, profiles: listAuthorProfiles() });
        return;
      }
      err(res, 'Method not allowed', 405);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/agents/nexus/evening-briefing
  if (req.method === 'POST' && path === '/api/agents/nexus/evening-briefing') {
    if (!verifyCronAuth(req, url)) { cronAuthFail(res, err); return; }
    try {
      json(res, await runScheduledBriefing('evening', 'POST /api/agents/nexus/evening-briefing', { force: url.searchParams.get('force') === '1' }));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/agents/nexus/design-workflow  body: { processDescription, clientName?, industry? }
  if (req.method === 'POST' && path === '/api/agents/nexus/design-workflow') {
    try {
      const body = await readBody(req);
      if (!body.processDescription) { err(res, 'processDescription required', 400); return; }
      json(res, await AGENTS.nexus.designWorkflow(body));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/agents/nexus/content-cadence-check — retired. Content is now commissioned, not scheduled.
  if (req.method === 'POST' && path === '/api/agents/nexus/content-cadence-check') {
    json(res, { error: 'content is now commissioned, not scheduled — see /api/content/commission' }, 410);
    return;
  }

  // POST /api/agents/nexus/research  — dispatch Researcher for a topic
  //   body: { topic, forAgent?, context?, focusAreas?, depth? }
  if (req.method === 'POST' && path === '/api/agents/nexus/research') {
    try {
      const body = await readBody(req);
      if (!body.topic) { err(res, 'topic is required', 400); return; }
      json(res, await AGENTS.nexus.dispatchResearch(body));
    } catch (e) {
      if (e.code === 'RESEARCH_GATED') {
        json(res, { error: e.message, code: e.code, grade: e.grade, failures: e.failures }, 422);
      } else {
        err(res, e.message, 500);
      }
    }
    return;
  }

  // GET /api/agents/notion/workspace — leads + client projects from Notion DBs
  if (req.method === 'GET' && path === '/api/agents/notion/workspace') {
    try {
      const { notion } = await import('./notionClient.js');
      json(res, await notion.listWorkspaceRecords());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/agents/notion/health — read-only: each configured DB, client call stats, mirror health
  if (req.method === 'GET' && path === '/api/agents/notion/health') {
    try {
      const { probeNotionDatabases, checkNotionSyncHealth } = await import('./skills/notionSync.js');
      const { getNotionClientStats } = await import('./notionClient.js');
      const [databases, sync] = await Promise.all([probeNotionDatabases(), checkNotionSyncHealth()]);
      json(res, { configured: Boolean(process.env.NOTION_API_KEY), databases, client: getNotionClientStats(), sync });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/agents/notion/sync — enqueue a Notion mirror pass now (Nexus, job runner)
  if (req.method === 'POST' && path === '/api/agents/notion/sync') {
    try {
      const { enqueueAgentJob } = await import('./skills/jobRunner.js');
      const taskId = await enqueueAgentJob({
        agentId: 'nexus', createdBy: 'tosin', type: 'notion_sync', priority: 3, maxAttempts: 1,
        title: 'Notion sync — manual', input: { action: 'notion_sync' },
      });
      json(res, { ok: Boolean(taskId), taskId });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/agents/nexus/sync-notion — push CEO dashboard to Notion
  if (req.method === 'POST' && path === '/api/agents/nexus/sync-notion') {
    try {
      json(res, await AGENTS.nexus.syncCeoNotionDashboard('manual'));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/agents/notion/ping — test Notion connection and log a test task entry
  if (req.method === 'GET' && path === '/api/agents/notion/ping') {
    try {
      const { notion } = await import('./notionClient.js');
      const pingResult = await notion.ping();
      // Also log a test task entry so you can see it appear in the Tasks DB
      await notion.logTask({
        agentId:   'nexus',
        agentName: 'Nexus',
        taskTitle: 'Notion connection test — PathGuru ping',
        taskType:  'system',
        outcome:   'success',
        notes:     `Notion integration verified at ${new Date().toISOString()}`,
      });
      json(res, {
        connected: true,
        workspace: pingResult?.name || pingResult?.workspace_name || 'Connected',
        message:   'Notion is connected. Check your Tasks database — a test entry was just logged.',
      });
    } catch (e) {
      json(res, { connected: false, error: e.message });
    }
    return;
  }

  // POST /api/agents/nexus/escalate  — manually escalate to Ola
  //   body: { subject, body, severity?, context? }
  if (req.method === 'POST' && path === '/api/agents/nexus/escalate') {
    try {
      const body = await readBody(req);
      if (!body.subject) { err(res, 'subject is required', 400); return; }
      json(res, await AGENTS.nexus.escalateToOwner(body));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/agents/nexus/fill-gaps  — detect and fill knowledge gaps in pending tasks
  if (req.method === 'POST' && path === '/api/agents/nexus/fill-gaps') {
    try {
      json(res, await AGENTS.nexus.detectAndFillGaps());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/agents/nexus/check-escalations  — run escalation trigger check
  if (req.method === 'GET' && path === '/api/agents/nexus/check-escalations') {
    try {
      json(res, { escalations: await AGENTS.nexus.checkEscalationTriggers() });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/agents/research/deliverables — list Orion research deliverables
  if (req.method === 'GET' && path === '/api/agents/research/deliverables') {
    try {
      const limit  = parseInt(url.searchParams.get('limit')  || '30', 10);
      const offset = parseInt(url.searchParams.get('offset') || '0',  10);
      const { listResearchDeliverables } = await import('./lib/researchDeliverables.js');
      json(res, await listResearchDeliverables({ limit, offset }));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  const deliverableMatch = path.match(/^\/api\/agents\/research\/deliverables\/([\w-]+)$/);
  if (req.method === 'GET' && deliverableMatch) {
    try {
      const { getResearchDeliverable } = await import('./lib/researchDeliverables.js');
      const item = await getResearchDeliverable(deliverableMatch[1]);
      if (!item) { err(res, 'Deliverable not found', 404); return; }
      json(res, item);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/agents/researcher/research  — direct Researcher call
  //   body: { topic, forAgent?, context?, focusAreas?, depth?, mergeWithKB? }
  if (req.method === 'POST' && path === '/api/agents/researcher/research') {
    try {
      const body = await readBody(req);
      if (!body.topic) { err(res, 'topic is required', 400); return; }

      const db = getSupabase();
      let taskId = null;
      if (db && body.persist !== false) {
        const { data: taskRow } = await db.from('tasks').insert({
          title:       `[Orion] ${body.topic.slice(0, 80)}`,
          description: body.topic,
          agent_id:    'researcher',
          created_by:  'team',
          status:      'in_progress',
          priority:    3,
          type:        'research',
        }).select('id').single();
        taskId = taskRow?.id || null;
      }

      const result = await AGENTS.researcher.research(body);

      if (taskId) {
        const { scoreResearchBrief, notifyFailedResearchBrief } = await import('./skills/researchQualityGate.js');
        const { completeResearchDeliverable, failResearchDeliverable, MIN_BRIEF_LENGTH } = await import('./lib/researchDeliverables.js');
        const qScore = scoreResearchBrief(result);
        const briefText = String(result.brief || '').trim();

        if (!qScore.passed || briefText.length < MIN_BRIEF_LENGTH) {
          await notifyFailedResearchBrief({
            topic: body.topic,
            qScore,
            extraReason: briefText.length < MIN_BRIEF_LENGTH
              ? `Brief is ${briefText.length} characters — shorter than the ${MIN_BRIEF_LENGTH}-character minimum.`
              : null,
          });
          await failResearchDeliverable({
            taskId,
            instruction: body.topic,
            qualityScore: qScore,
            reason: !qScore.passed
              ? `Research brief failed the quality gate (${qScore.score}/100)`
              : `Research brief shorter than ${MIN_BRIEF_LENGTH} characters — not stored as a completed artifact`,
            depth: result.depth || body.depth || 'standard',
            forAgent: body.forAgent || 'nexus',
          });
        } else {
          await completeResearchDeliverable({
            taskId,
            instruction: body.topic,
            brief:       result.brief,
            sources:     result.sources,
            gaps:        result.gaps,
            qualityScore: qScore,
            depth:       result.depth || body.depth || 'standard',
            forAgent:    body.forAgent || 'nexus',
            mergedWithKB: result.mergedWithKB,
          });
        }
      }

      json(res, { ...result, taskId });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/agents/:id/evaluation  — trigger or process a post-service evaluation
  //   body: { action: 'trigger'|'process', clientName, clientEmail, leadId, responses, nps, ... }
  if (req.method === 'POST' && path.match(/^\/api\/agents\/(atlas|nova|aether)\/evaluation$/)) {
    const agentId = path.split('/')[3];
    const agent = AGENTS[agentId];
    if (!agent) { err(res, `Agent ${agentId} not found`, 404); return; }
    try {
      const body = await readBody(req);
      const action = body.action === 'process' ? 'process_evaluation' : 'trigger_evaluation';
      json(res, await agent.execute({ ...body, action }));
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/agents/leads
  if (req.method === 'GET' && path === '/api/agents/leads') {
    const { getSupabase: _getDb } = await import('./supabaseClient.js');
    const db = _getDb();
    if (!db) { err(res, 'Supabase not configured', 503); return; }
    try {
      const status = url.searchParams.get('status') || null;
      const limit  = parseInt(url.searchParams.get('limit') || '50', 10);
      let q = db.from('leads').select('*', { count: 'exact' }).order('created_at', { ascending: false }).limit(limit);
      if (status) q = q.eq('status', status);
      const { data, count, error } = await q;
      if (error) throw new Error(error.message);
      json(res, { leads: data || [], total: count });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // DELETE /api/agents/leads?id= — remove a lead from the pipeline.
  if (req.method === 'DELETE' && path === '/api/agents/leads') {
    const db = getSupabase(); if (!db) { err(res, 'Supabase not configured', 503); return; }
    try {
      const id = url.searchParams.get('id');
      if (!id) { err(res, 'missing id', 400); return; }
      const { error } = await db.from('leads').delete().eq('id', id);
      if (error) throw new Error(error.message);
      json(res, { ok: true, deleted: true, id });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/intake — web intake submissions (intake_submission table). The
  // web form is the self-serve path; Aria's conversational path lives in
  // `leads`. One pipeline reads both so no prospect is invisible.
  if (req.method === 'GET' && path === '/api/intake') {
    const { getSupabase: _getDb } = await import('./supabaseClient.js');
    const db = _getDb();
    if (!db) { err(res, 'Supabase not configured', 503); return; }
    try {
      const limit = parseInt(url.searchParams.get('limit') || '200', 10);
      const { data, error } = await db
        .from('intake_submission')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(limit);
      if (error) throw new Error(error.message);
      json(res, { intakes: data || [] });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // DELETE /api/intake?id= — remove a web intake submission.
  if (req.method === 'DELETE' && path === '/api/intake') {
    const db = getSupabase(); if (!db) { err(res, 'Supabase not configured', 503); return; }
    try {
      const id = url.searchParams.get('id');
      if (!id) { err(res, 'missing id', 400); return; }
      const { error } = await db.from('intake_submission').delete().eq('id', id);
      if (error) throw new Error(error.message);
      json(res, { ok: true, deleted: true, id });
    } catch (e) { err(res, e.message, 500); }
    return;
  }


  // ══════════════════════════════════════════════════════════════════
  // FIRM IP & BLUEPRINT ROUTES
  // GET  /api/blueprints              — list all purchasable blueprints
  // GET  /api/blueprints/:slug        — get single blueprint metadata
  // POST /api/blueprints/:slug/purchase — record a purchase
  // GET  /api/blueprints/:slug/download — gated download (requires purchase)
  // GET  /api/products                — alias for blueprints list
  // ══════════════════════════════════════════════════════════════════

  // GET /api/blueprints — public catalogue (metadata only, no bytes)
  if (req.method === 'GET' && path === '/api/blueprints') {
    try {
      const docs = await listFirmIpDocuments({ access: 'purchasable' });
      // Enrich with Supabase product pricing if available
      const db = getSupabase();
      let products = [];
      if (db) {
        const { data } = await db.from('products').select('*').eq('active', true);
        products = data || [];
      }
      const enriched = docs.map(d => {
        const prod = products.find(p => p.firm_ip_slug === d.slug);
        return { ...d, priceUsd: prod?.price_usd ?? d.priceUsd, priceNgn: prod?.price_ngn, productId: prod?.id };
      });
      json(res, { blueprints: enriched, total: enriched.length });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/blueprints/:slug — single blueprint metadata
  if (req.method === 'GET' && path.match(/^\/api\/blueprints\/[^/]+$/) && !path.endsWith('/download') && !path.endsWith('/purchase')) {
    const slug = path.split('/').pop();
    try {
      const meta = await getFirmIpMeta(slug);
      if (!meta) { err(res, `Blueprint not found: ${slug}`, 404); return; }
      json(res, { blueprint: meta });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/blueprints/:slug/purchase — record a purchase (manual/webhook)
  if (req.method === 'POST' && path.match(/^\/api\/blueprints\/[^/]+\/purchase$/)) {
    const slug = path.split('/')[3];
    const body = await readBody(req);
    const { buyerEmail, buyerName, paymentRef, paymentMethod = 'manual', amountPaid, currency = 'USD' } = body;
    if (!buyerEmail) { err(res, 'buyerEmail is required', 400); return; }
    const db = getSupabase();
    if (!db) { err(res, 'Database not configured', 503); return; }
    try {
      // Look up product
      const { data: product } = await db.from('products').select('id').eq('firm_ip_slug', slug).single();
      if (!product) { err(res, `Product not found for slug: ${slug}`, 404); return; }
      const { data: purchase, error: pe } = await db.from('purchases').insert({
        product_id: product.id, buyer_email: buyerEmail, buyer_name: buyerName,
        amount_paid: amountPaid, currency, payment_ref: paymentRef,
        payment_method: paymentMethod, status: paymentMethod === 'manual' ? 'completed' : 'pending',
        expires_at: null,
      }).select().single();
      if (pe) throw new Error(pe.message);
      json(res, { purchase, message: 'Purchase recorded. Use /api/blueprints/:slug/download with your email to download.' });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/blueprints/:slug/download?email=buyer@email.com — gated download
  if (req.method === 'GET' && path.match(/^\/api\/blueprints\/[^/]+\/download$/)) {
    const slug = path.split('/')[3];
    const buyerEmail = url.searchParams.get('email');
    if (!buyerEmail) { err(res, 'email query parameter required', 400); return; }
    const db = getSupabase();
    if (!db) { err(res, 'Database not configured', 503); return; }
    try {
      // Verify purchase
      const { data: product } = await db.from('products').select('id, title').eq('firm_ip_slug', slug).single();
      if (!product) { err(res, 'Product not found', 404); return; }
      const { data: purchase } = await db.from('purchases')
        .select('*').eq('product_id', product.id).eq('buyer_email', buyerEmail)
        .eq('status', 'completed').order('created_at', { ascending: false }).limit(1).single();
      if (!purchase) {
        err(res, 'No valid purchase found for this email. Purchase the blueprint at digifusion.ng/intelligence', 403);
        return;
      }
      if (purchase.expires_at && new Date(purchase.expires_at) < new Date()) {
        err(res, 'Your download link has expired. Please contact support@digifusion.ng', 403); return;
      }
      if (purchase.download_count >= purchase.max_downloads) {
        err(res, 'Maximum download limit reached. Contact support@digifusion.ng for assistance.', 403); return;
      }
      // Try to get a pre-signed URL, fall back to server proxy
      let downloadUrl = await getFirmIpDownloadUrl(slug, 3600);
      if (downloadUrl) {
        // Increment download count
        await db.from('purchases').update({ download_count: purchase.download_count + 1, updated_at: new Date().toISOString() }).eq('id', purchase.id);
        await db.from('download_log').insert({ purchase_id: purchase.id, product_id: product.id, buyer_email: buyerEmail, ip_address: req.socket?.remoteAddress });
        res.writeHead(302, { Location: downloadUrl });
        res.end();
      } else {
        // Proxy the PDF bytes directly
        const result = await getFirmIpDocumentBytes(slug);
        if (!result) { err(res, 'Document not available', 404); return; }
        await db.from('purchases').update({ download_count: purchase.download_count + 1, updated_at: new Date().toISOString() }).eq('id', purchase.id);
        await db.from('download_log').insert({ purchase_id: purchase.id, product_id: product.id, buyer_email: buyerEmail, ip_address: req.socket?.remoteAddress });
        const safeName = result.entry.title?.replace(/[^a-z0-9 ]/gi, '_').replace(/\s+/g, '_') || slug;
        res.writeHead(200, {
          'Content-Type':        'application/pdf',
          'Content-Disposition': `attachment; filename="${safeName}.pdf"`,
          'Content-Length':      result.bytes.length,
          'Cache-Control':       'no-store',
        });
        res.end(result.bytes);
      }
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/products — alias for blueprints catalogue (used by DigiFusion webapp)
  if (req.method === 'GET' && path === '/api/products') {
    try {
      const db = getSupabase();
      if (!db) { json(res, { products: [] }); return; }
      const { data, error: pe } = await db.from('products').select('*').eq('active', true).order('price_usd');
      if (pe) throw new Error(pe.message);
      json(res, { products: data || [] });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/purchases?email=x — check purchase history for an email
  if (req.method === 'GET' && path === '/api/purchases') {
    const email = url.searchParams.get('email');
    if (!email) { err(res, 'email query parameter required', 400); return; }
    const db = getSupabase();
    if (!db) { err(res, 'Database not configured', 503); return; }
    try {
      const { data, error: pe } = await db.from('purchases').select('*, products(title, industry, category)')
        .eq('buyer_email', email).eq('status', 'completed').order('created_at', { ascending: false });
      if (pe) throw new Error(pe.message);
      json(res, { purchases: data || [] });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ══════════════════════════════════════════════════════════════════
  // CONTENT WORKFLOW ROUTES — Nexus-orchestrated content production
  // POST /api/content/brief         — create a content brief (Nexus assigns Researcher + Aether)
  // POST /api/content/publish       — Aether writes + publishes a blog post from a brief
  // GET  /api/content/calendar      — upcoming scheduled content
  // ══════════════════════════════════════════════════════════════════

  // POST /api/content/commission — open a content commission (URL or topic)
  //   body: { url?, topic?, note?, commissionedBy?, slackChannel?, slackThreadTs? }
  if (req.method === 'POST' && path === '/api/content/commission') {
    try {
      const body = await readBody(req);
      const sourceUrl  = String(body.url || '').trim() || null;
      const sourceNote = String(body.note || body.topic || '').trim() || null;
      if (!sourceUrl && !sourceNote) { err(res, 'url or topic is required', 400); return; }

      const { createContentCommission, assessContentCommission, assertCommissionCapacity } = await import('./skills/contentCommission.js');
      const capacity = await assertCommissionCapacity({});
      if (!capacity.ok) {
        json(res, { ok: false, atCapacity: true, count: capacity.count, inFlight: capacity.inFlight }, 409);
        return;
      }
      const created = await createContentCommission({
        sourceUrl,
        sourceNote,
        commissionedBy: body.commissionedBy || null,
        slackChannel:   body.slackChannel || null,
        slackThreadTs:  body.slackThreadTs || null,
        mirror: false,
      });
      if (!created.ok) { err(res, created.error, 500); return; }

      // Assessment is async: fetch + read the URL, then propose candidate angles.
      if (sourceUrl) {
        assessContentCommission({ id: created.commission.id }).catch((e) => {
          console.error('[ContentCommission] assessment failed:', e.message);
        });
      }

      json(res, { ok: true, commission: created.commission }, 201);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/content/brief — generate a research-backed content brief
  if (req.method === 'POST' && path === '/api/content/brief') {
    const body = await readBody(req);
    const {
      topic, sector, angle, targetAudience = 'business leaders',
      contentType = 'article', depth = 'standard', publish = false,
    } = body;
    if (!topic) { err(res, 'topic is required', 400); return; }
    try {
      // Step 1: Researcher gathers intelligence
      console.log(`[Content] Researching: ${topic}`);
      const researchResult = await AGENTS.researcher.research({
        topic, forAgent: 'aether', focusAreas: sector ? [sector] : [],
        depth, mergeWithKB: true,
      });

      // Step 2: Aether builds the content brief
      const briefPrompt = `You are DigiFusion's senior content strategist. Based on the research brief below, create a detailed content outline for a ${contentType} targeting ${targetAudience}.

TOPIC: ${topic}
${sector ? `SECTOR: ${sector}` : ''}
${angle ? `ANGLE / HOOK: ${angle}` : ''}

RESEARCH BRIEF:
${researchResult.brief || JSON.stringify(researchResult).slice(0, 3000)}

Produce a structured content brief with:
1. A punchy, SEO-optimised headline (and 2 alternatives)
2. Target keyword and 5 secondary keywords
3. Article structure: intro hook, 4–6 main sections with sub-points, strong CTA
4. Key statistics or data points to include
5. DigiFusion angle: how our proprietary IP frameworks are relevant (AVE, Deal Engine, C2C, Engagement Model, SME Scale, Enterprise Velocity, GovTech, FIRA)
6. Recommended word count and content type

Keep it sharp and actionable. This is a DigiFusion content asset.`;

      const brief = await AGENTS.aether.chat(briefPrompt);

      const result = {
        topic, sector, contentType, targetAudience,
        brief, researchSources: researchResult.sources || [],
        generatedAt: new Date().toISOString(),
      };

      // Step 3: Auto-publish if requested
      if (publish) {
        console.log(`[Content] Auto-publishing: ${topic}`);
        const publishResult = await AGENTS.aether.execute({
          action: 'write_blog_post',
          topic, sector, brief, researchBrief: researchResult.brief,
        });
        result.published = publishResult;
      }

      json(res, result);
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/content/publish — Aether writes and publishes a full blog post
  if (req.method === 'POST' && path === '/api/content/publish') {
    const body = await readBody(req);
    const { topic, sector, brief, researchBrief, aiProvider, tags, category } = body;
    if (!topic) { err(res, 'topic is required', 400); return; }
    try {
      // Build the full article prompt for Aether
      const writePrompt = `You are DigiFusion's senior content strategist. Write a complete, publication-ready ${sector || 'business'} article for DigiFusion's blog.

TOPIC: ${topic}
${sector ? `SECTOR FOCUS: ${sector}` : ''}
${brief ? `CONTENT BRIEF:\n${brief}` : ''}
${researchBrief ? `RESEARCH INSIGHTS:\n${researchBrief}` : ''}

REQUIREMENTS:
- Length: 1,200–1,800 words
- Tone: Authoritative, insightful, practitioner-grade — not generic or fluffy
- Structure: Strong opening hook, clear section headers (H2/H3), data-backed claims, concrete takeaways
- DigiFusion perspective: naturally weave in our firm's viewpoint on what businesses in this sector need to do — without revealing internal methodology steps
- Close with a clear CTA pointing to DigiFusion's strategy session or intelligence reports
- SEO optimised: include keywords naturally throughout
- Format: Markdown with proper heading hierarchy

Write the full article now.`;

      const articleContent = await AGENTS.aether.chat(writePrompt);

      // Extract a title from the content
      const titleMatch = articleContent.match(/^#\s+(.+)$/m);
      const title = titleMatch?.[1] || topic;

      // Publish via blog publisher
      const { generateAndPublishBlogPost: publish } = await import('./blogPublisher.js');
      const publishResult = await publish({
        title,
        content: articleContent,
        sector: sector || 'business',
        tags:   tags || [sector, 'digifusion', 'strategy'].filter(Boolean),
        category: category || sector || 'business-intelligence',
        aiProvider: aiProvider || null,
        authorName: null,
        status: 'published',
      });

      json(res, {
        success: true,
        title,
        topic,
        post: publishResult,
        wordCount: articleContent.split(/\s+/).length,
        publishedAt: new Date().toISOString(),
      });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // POST /api/content/schedule — queue up to 5 articles for Nexus to publish over coming days
  if (req.method === 'POST' && path === '/api/content/schedule') {
    const body = await readBody(req);
    const { articles } = body; // [{ topic, sector, angle }]
    if (!Array.isArray(articles) || articles.length === 0) {
      err(res, 'articles array is required', 400); return;
    }
    try {
      const queued = articles.slice(0, 5).map((a, i) => ({
        ...a,
        scheduledFor: new Date(Date.now() + i * 24 * 60 * 60 * 1000).toISOString(),
        status: 'queued',
      }));
      // Store schedule in R2 cache for Nexus to pick up
      const existing = (await getJsonCache('cache/content-schedule.json')) || [];
      await putJsonCache('cache/content-schedule.json', [...queued, ...existing].slice(0, 20));
      json(res, { scheduled: queued, message: `${queued.length} articles queued. Nexus will publish them on schedule.` });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // GET /api/content/calendar — view the content schedule
  if (req.method === 'GET' && path === '/api/content/calendar') {
    try {
      let schedule = [];
      try {
        schedule = (await getJsonCache('cache/content-schedule.json')) || [];
      } catch (cacheErr) {
        console.warn('[content/calendar] cache miss:', cacheErr.message);
        schedule = [];
      }
      if (!Array.isArray(schedule)) schedule = [];
      json(res, { calendar: schedule, total: schedule.length });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/frameworks — the canonical IP registry ──────────────────────
  //
  // PathGuru owns this list. digitafusion.com consumes it rather than keeping a
  // second hand-maintained copy, because two lists drift and the drift shows up
  // in a client deck. The projection strips r2Key and kbSlug — internal storage
  // paths have no business leaving this process even behind a gate.
  if (req.method === 'GET' && path === '/api/frameworks') {
    try {
      const { publicFrameworkRegistry } = await import('./skills/firmFrameworks.js');
      json(res, publicFrameworkRegistry());
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  /* ══════════════════════════════════════════════════════════════════════
     FrictionIQ operator console
     ══════════════════════════════════════════════════════════════════════

     Gated by the operator check at the top of this handler — these rows are
     prospect names, emails, organisations and countries, and until August 2026
     they were served to anyone who asked.

     Two honesty rules are enforced here rather than in the UI, because a UI
     that has to remember to be honest eventually forgets:

       COUNTS ARE COUNTS, NOT PAGE LENGTHS. The old version returned
       `total: sessions.length` after a .limit(200), so "Total" quietly meant
       "total of the most recent 200". Every headline number below comes from a
       separate count query against the whole table.

       THE SCALE TRAVELS WITH THE SCORE. The screening instrument scores out of
       24 and the deep instrument out of 120. Sending `total` without `max`
       forced the client to hardcode /24, which mislabels every deep assessment.
  ── */

  /* ── The five-day assessment ──────────────────────────────────────────────
     A third register, beside the twelve-question sessions and the three-question
     gate. Same shared Supabase; the instrument's rules live in
     skills/assessment5d.js, ported from the digifusion lib so both consoles
     compute one answer rather than two.

       GET  /api/frictioniq/assessments        the register, each with its finding
       GET  /api/frictioniq/assessment?id=     one, plus the playbook copy
       POST /api/frictioniq/assessment         create
       POST /api/frictioniq/assessment/op      every write, dispatched on `op`  */
  if (req.method === 'GET' && path === '/api/frictioniq/assessments') {
    try {
      const { listAssessments, reckon } = await import('./skills/assessment5d.js');
      const rows = await listAssessments(Math.min(Number(url.searchParams.get('limit')) || 200, 500));
      json(res, {
        total: rows.length,
        assessments: rows.map((a) => ({ ...a, finding: reckon(a) })),
      });
    } catch (e) {
      console.error('[FiveDay] list failed:', e.message);
      err(res, e.message, 500);
    }
    return;
  }

  /* GET /api/frictioniq/lifecycle — the small-business funnel, gate to outcome.
     Spined on readiness_gate, which is only ever served to firms under ten
     staff, so this register cannot fill with mid-market prospects. */
  if (req.method === 'GET' && path === '/api/frictioniq/lifecycle') {
    try {
      const { loadLifecycle } = await import('./skills/lifecycle.js');
      json(res, await loadLifecycle({
        limit: Math.min(Number(url.searchParams.get('limit')) || 300, 1000),
      }));
    } catch (e) {
      console.error('[Lifecycle] failed:', e.message);
      err(res, e.message, 500);
    }
    return;
  }

  /* GET /api/engagements/board — the unified operating board. One projection
     across BOTH registers (assessment_5d + frictioniq_engagement) so the
     operator sees every delivery in one table: who, what stage, which agent,
     which framework, and for how much. The instruments stay separate in
     storage; the board is the view that makes them one pipeline. */
  if (req.method === 'GET' && path === '/api/engagements/board') {
    try {
      const { loadBoard } = await import('./skills/engagementBoard.js');
      json(res, await loadBoard({
        limit: Math.min(Number(url.searchParams.get('limit')) || 500, 1000),
      }));
    } catch (e) {
      console.error('[EngagementBoard] failed:', e.message);
      err(res, e.message, 500);
    }
    return;
  }

  /* POST /api/engagements/create — create an enterprise engagement from the
     operations layer. This is the operational home; the DigiFusion `/fiq/e`
     creation form has been retired. */
  if (req.method === 'POST' && path === '/api/engagements/create') {
    try {
      const body = await readBody(req);
      const { createEnterpriseEngagement } = await import('./skills/enterpriseEngagement.js');
      const result = await createEnterpriseEngagement(body || {});
      json(res, result ?? { ok: false, error: 'could not create' }, result ? 200 : 500);
    } catch (e) {
      err(res, e.message, 400);
    }
    return;
  }

  /* GET /api/engagements/ready — enterprise prospects that took the diagnostic,
     identified themselves (result emailed via Resend), and have not yet become
     an engagement. */
  if (req.method === 'GET' && path === '/api/engagements/ready') {
    try {
      const { loadReadyProspects } = await import('./skills/readyProspects.js');
      json(res, await loadReadyProspects({ limit: Math.min(Number(url.searchParams.get('limit')) || 100, 500) }));
    } catch (e) {
      console.error('[EngagementReady] failed:', e.message);
      err(res, e.message, 500);
    }
    return;
  }

  /* POST /api/engagements/board/op — re-route an engagement from the board.
     Writes the operating envelope onto whichever register the row came from, so
     the board is self-service rather than a round-trip to another room. */
  if (req.method === 'POST' && path === '/api/engagements/board/op') {
    try {
      const body = await readBody(req);
      const instrument = String(body.instrument || '');
      const table = instrument === '5day' ? 'assessment_5d'
        : instrument === 'fiq' ? 'frictioniq_engagement' : null;
      if (!body.id || !table) { err(res, 'bad request', 400); return; }

      const patch = {};
      if (body.assigned_agent !== undefined) patch.assigned_agent = String(body.assigned_agent || '').trim().slice(0, 40) || null;
      if (body.framework_id !== undefined) patch.framework_id = String(body.framework_id || '').trim().slice(0, 60) || null;
      if (body.next_stage !== undefined) patch.next_stage = String(body.next_stage || '').trim().slice(0, 120) || null;
      if (!Object.keys(patch).length) { err(res, 'nothing to update', 400); return; }

      const db = getSupabase(); if (!db) { err(res, 'Supabase not configured', 503); return; }
      const { error } = await db.from(table).update(patch).eq('id', String(body.id));
      if (error) throw new Error(error.message);
      json(res, { ok: true, patch });
    } catch (e) {
      console.error('[EngagementBoard] op failed:', e.message);
      err(res, e.message, 500);
    }
    return;
  }

  if (req.method === 'GET' && path === '/api/frictioniq/assessment') {
    try {
      const { loadAssessment, reckon, STAGES, VERDICTS } = await import('./skills/assessment5d.js');
      const a = await loadAssessment(url.searchParams.get('id') || '');
      if (!a) { err(res, 'no such assessment', 404); return; }
      /* The playbook travels with the record. The room shows the method beside
         the day being worked, and shipping them together means the console
         cannot drift from the instrument it is running. */
      json(res, { assessment: a, finding: reckon(a), stages: STAGES, verdicts: VERDICTS });
    } catch (e) {
      err(res, e.message, 500);
    }
    return;
  }

  if (req.method === 'POST' && path === '/api/frictioniq/assessment') {
    try {
      const body = await readBody(req);
      const { createAssessment } = await import('./skills/assessment5d.js');
      const id = await createAssessment(body || {});
      json(res, { id });
    } catch (e) {
      err(res, e.message, 400);
    }
    return;
  }

  if (req.method === 'POST' && path === '/api/frictioniq/assessment/op') {
    try {
      const body = await readBody(req);
      const { applyOp, reckon } = await import('./skills/assessment5d.js');
      const a = await applyOp(String(body.id || ''), String(body.op || ''), body);
      json(res, { assessment: a, finding: reckon(a) });
    } catch (e) {
      err(res, e.message, /no such/.test(e.message) ? 404 : 400);
    }
    return;
  }

  // DELETE /api/frictioniq/assessment?id= — remove a five-day assessment row.
  if (req.method === 'DELETE' && path === '/api/frictioniq/assessment') {
    try {
      const { deleteAssessment } = await import('./skills/assessment5d.js');
      await deleteAssessment(url.searchParams.get('id') || '');
      json(res, { ok: true, deleted: true });
    } catch (e) {
      err(res, e.message, /no such/.test(e.message) ? 404 : 400);
    }
    return;
  }

  // DELETE /api/frictioniq/gate?token= — remove a readiness-gate row and the
  // intake / booking / assessment that came through it. The links are text
  // tokens with no FK cascade, so the order is explicit: children first.
  if (req.method === 'DELETE' && path === '/api/frictioniq/gate') {
    try {
      const db = getSupabase(); if (!db) { err(res, 'Supabase not configured', 503); return; }
      const token = url.searchParams.get('token') || '';
      if (!token) { err(res, 'token required', 400); return; }

      const { data: asmts } = await db.from('assessment_5d').select('id').eq('gate_token', token);
      for (const a of (asmts || [])) await db.from('assessment_5d').delete().eq('id', a.id);

      const { data: intakes } = await db.from('intake_submission').select('id').eq('gate_token', token);
      const intakeIds = (intakes || []).map((i) => i.id);
      if (intakeIds.length) await db.from('booking').delete().in('intake_id', intakeIds);
      await db.from('intake_submission').delete().eq('gate_token', token);

      await db.from('readiness_gate').delete().eq('token', token);
      json(res, { ok: true, deleted: true });
    } catch (e) {
      err(res, e.message, 500);
    }
    return;
  }

  // ── GET /api/frictioniq/sessions ──────────────────────────────────────────
  if (req.method === 'GET' && path === '/api/frictioniq/sessions') {
    try {
      const db = getSupabase(); if (!db) { err(res, 'Supabase not configured', 503); return; }

      const limit = Math.min(Number(url.searchParams.get('limit')) || 200, 500);

      /* Every name here is a real column. `max` was not — it was invented, and
         PostgREST rejects the whole select when one name is wrong, which takes
         the register down rather than degrading it. The scale is DERIVED below
         from depth_ceiling, which migration 0011 added for exactly this reason:
         "report it beside the score or a partial assessment reads as a poor one." */

      /* Soft delete: deleted rows leave the register, tiles, band mix and
         funnel by default. `deleted=1` flips the read into recovery view —
         deleted rows only, newest deletion first — so an operator can restore
         one. A delete that still counts is worse than no delete. */
      const deletedOnly = url.searchParams.get('deleted') === '1';

      let rowsQuery = db
        .from('frictioniq_session')
        .select('token,created_at,total,depth,depth_ceiling,full_total,full_band,full_capped,band,capped,sector,role,headcount_band,country,email,stage,organization,replied_at,lead_score,priority,outcome,outcome_value,outcome_at,is_test,deleted_at,deleted_by,delete_reason')
        .order(deletedOnly ? 'deleted_at' : 'created_at', { ascending: false })
        .limit(limit);

      rowsQuery = deletedOnly
        ? rowsQuery.not('deleted_at', 'is', null)
        : rowsQuery.is('deleted_at', null);

      const { data: rows, error: dbErr } = await rowsQuery;

      if (dbErr) { err(res, dbErr.message, 500); return; }

      /* Which score to show, and out of what.
         A respondent who went deep has TWO scores on the row — the screening
         total out of 24 and the full total out of depth_ceiling. Showing the
         screening one for a deep assessment understates them by a factor of
         five; showing the full one without its ceiling makes a partial
         assessment read as a poor one. So both travel together, always. */
      const deep = r => r.depth && r.depth !== 'short' && r.full_total !== null && r.full_total !== undefined;

      const sessions = (rows ?? []).map(r => ({
        token: r.token,
        created_at: r.created_at,
        total: deep(r) ? r.full_total : r.total,
        // 24 is the screening instrument's scale. For a deep assessment the
        // ceiling is whatever depth they actually reached — null rather than a
        // guess if the column was never populated.
        max: deep(r) ? (r.depth_ceiling ?? null) : 24,
        depth: r.depth || 'short',
        band: deep(r) ? (r.full_band ?? r.band) : r.band,
        capped: (deep(r) ? r.full_capped : r.capped) === true,
        sector: r.sector,
        role: r.role,
        headcount_band: r.headcount_band,
        country: r.country,
        email: r.email,
        stage: r.stage || 'captured',
        organization: r.organization,
        replied: Boolean(r.replied_at),
        /* The outcome fields travel with the row so the console can show what
           was already recorded rather than presenting an empty control over a
           row that has an answer. null is the honest default: it renders as
           "not yet known", which is different from "did not convert". */
        outcome: r.outcome ?? null,
        outcome_value: r.outcome_value ?? null,
        outcome_at: r.outcome_at ?? null,
        lead_score: r.lead_score,
        priority: r.priority,
        is_test: r.is_test === true,
        deleted_at: r.deleted_at ?? null,
        deleted_by: r.deleted_by ?? null,
        delete_reason: r.delete_reason ?? null,
      }));

      /* Real counts, against the whole register rather than this page. Four
         head-only queries cost nothing and are the difference between a
         dashboard and a decoration. */
      const now = new Date();
      const weekAgo  = new Date(now.getTime() - 7 * 86400000).toISOString();
      const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();

      /* ── The counts, on a leash ──────────────────────────────────────────
       *
       * These four are the honest headline numbers — real counts against the
       * whole table rather than the length of one page. But they are also four
       * extra round trips on a route that previously made one, and on a slow
       * link that turns a working register into a spinner. The rows are the
       * point of this screen; the counts are decoration on top of them.
       *
       * So they get a deadline. Miss it and stats comes back null, the rows
       * still render, and the console says the counts are unavailable — rather
       * than showing zeroes, which would be a lie of exactly the kind this
       * product exists to expose in other people's dashboards. */
      const COUNT_DEADLINE_MS = Number(process.env.FRICTIONIQ_COUNT_TIMEOUT_MS) || 4000;

      const countOf = async (build) => {
        const { count } = await build(
          db.from('frictioniq_session').select('token', { count: 'exact', head: true }).is('deleted_at', null)
        );
        return count ?? 0;
      };

      let stats = null;
      if (!deletedOnly) try {
        stats = await Promise.race([
          Promise.all([
            countOf(q => q),
            countOf(q => q.gte('created_at', weekAgo)),
            countOf(q => q.gte('created_at', dayStart)),
            countOf(q => q.not('email', 'is', null)),
          ]).then(([total, thisWeek, today, withEmail]) => ({
            total, this_week: thisWeek, today, with_email: withEmail,
          })),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('count timeout')), COUNT_DEADLINE_MS)
          ),
        ]);
      } catch (e) {
        console.warn('[frictioniq] counts unavailable:', e.message);
        stats = null;
      }

      // Band distribution over the returned page. Labelled as such in the UI —
      // it is a sample, and calling a sample a benchmark is the exact failure
      // this product exists to expose in other people's operations.
      const bandDist = {};
      for (const s of sessions) {
        const band = s.band || 'Unknown';
        bandDist[band] = (bandDist[band] ?? 0) + 1;
      }

      json(res, {
        sessions,
        stats,
        band_distribution: bandDist,
        page: { returned: sessions.length, limit, truncated: sessions.length >= limit },
      });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── GET /api/frictioniq/session?token= — one prospect, with touch history ──
  if (req.method === 'GET' && path === '/api/frictioniq/session') {
    try {
      const db = getSupabase(); if (!db) { err(res, 'Supabase not configured', 503); return; }
      const token = (url.searchParams.get('token') || '').trim();
      if (!token) { err(res, 'token required', 400); return; }

      const { data: session, error: sErr } = await db
        .from('frictioniq_session').select('*').eq('token', token).maybeSingle();
      if (sErr) { err(res, sErr.message, 500); return; }
      if (!session) { err(res, 'unknown session', 404); return; }

      // The outbox, if migration 0010 has been applied. A register that has not
      // been migrated should still show the prospect rather than erroring.
      let touches = [];
      try {
        const { data } = await db
          .from('frictioniq_touch')
          .select('kind,step,scheduled_for,sent_at,cancelled_at,cancel_reason,attempts,last_error,subject,channel,delivered_on,wa_status')
          .eq('token', token)
          .order('scheduled_for', { ascending: true });
        touches = data ?? [];
      } catch { touches = []; }

      json(res, { session, touches });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/frictioniq/session — operator updates stage / replied ───────
  if (req.method === 'POST' && path === '/api/frictioniq/session') {
    try {
      const db = getSupabase(); if (!db) { err(res, 'Supabase not configured', 503); return; }
      const body  = await readBody(req);
      const token = String(body.token || '').trim();
      if (!token) { err(res, 'token required', 400); return; }

      /* An allowlist, not a passthrough. This route can write to a table
         holding personal data, and "update whatever the client sent" is how a
         console becomes an injection surface. */
      const STAGES = new Set(['captured', 'working', 'conversation', 'proposal', 'engaged', 'declined', 'dormant']);
      const patch = {};

      if (body.stage !== undefined) {
        if (!STAGES.has(body.stage)) { err(res, `unknown stage: ${body.stage}`, 400); return; }
        patch.stage = body.stage;
        patch.stage_at = new Date().toISOString();
      }

      if (body.replied !== undefined) {
        // Ticking this is the single switch that stops a live sequence talking
        // over a real conversation. Untick sets it back to null rather than to
        // a date, so the register never claims a reply that did not happen.
        patch.replied_at = body.replied ? new Date().toISOString() : null;
      }

      /* The outcome is the field this console exists to collect. It stays on
         the same allowlist discipline as the rest: a closed vocabulary, a
         number that must actually parse, and an explicit null for "clear it"
         rather than a silent no-op. Recording a wrong outcome is worse than
         recording none, because the priors it feeds are quoted to clients. */
      const OUTCOMES = new Set(['won', 'lost', 'pending']);
      if (body.outcome !== undefined) {
        const o = body.outcome === null || body.outcome === '' ? null : String(body.outcome);
        if (o !== null && !OUTCOMES.has(o)) { err(res, `unknown outcome: ${body.outcome}`, 400); return; }
        patch.outcome = o;
        patch.outcome_at = o === null ? null : new Date().toISOString();
      }

      if (body.outcome_value !== undefined) {
        if (body.outcome_value === null || body.outcome_value === '') {
          patch.outcome_value = null;
        } else {
          const v = Number(body.outcome_value);
          // Not Number.isFinite alone: a negative or zero engagement value is a
          // typo, and one typo in a sample of ten moves the mean it feeds.
          if (!Number.isFinite(v) || v <= 0) { err(res, 'outcome_value must be a positive number', 400); return; }
          patch.outcome_value = v;
        }
      }

      if (!Object.keys(patch).length) { err(res, 'nothing to update', 400); return; }

      const { error: uErr } = await db.from('frictioniq_session').update(patch).eq('token', token);
      if (uErr) { err(res, uErr.message, 500); return; }

      json(res, { ok: true, updated: Object.keys(patch) });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  /* ── DELETE /api/frictioniq/session/:token — soft delete ──────────────────
   * Soft, not hard: the row leaves the register, tiles, band mix and funnel by
   * the deleted_at filter the read routes apply by default, but the data stays
   * for recovery. The same treatment cascades to the prospect's touches (the
   * dispatcher skips rows carrying deleted_at). Outcomes live as columns on the
   * session row, so deleting the row deletes the outcome. */
  const fiqDeleteMatch = path.match(/^\/api\/frictioniq\/session\/([^/]+)$/);
  if (req.method === 'DELETE' && fiqDeleteMatch) {
    try {
      const db = getSupabase(); if (!db) { err(res, 'Supabase not configured', 503); return; }
      const token = decodeURIComponent(fiqDeleteMatch[1]);
      let body = {}; try { body = await readBody(req) || {}; } catch { body = {}; }

      const now = new Date().toISOString();
      const by = String(body.deleted_by || body.by || '').trim().slice(0, 120) || 'operator';
      const reason = String(body.delete_reason || body.reason || '').trim().slice(0, 300) || null;

      const { data: existing } = await db.from('frictioniq_session').select('token').eq('token', token).maybeSingle();
      if (!existing) { err(res, 'unknown session', 404); return; }

      const { error: uErr } = await db
        .from('frictioniq_session')
        .update({ deleted_at: now, deleted_by: by, delete_reason: reason })
        .eq('token', token);
      if (uErr) { err(res, uErr.message, 500); return; }

      // Cascade the same treatment to the outbox. The dispatcher's due query
      // excludes deleted_at, so nothing already scheduled goes out afterwards.
      try { await db.from('frictioniq_touch').update({ deleted_at: now }).eq('token', token); } catch { /* touch table may be absent pre-0010 */ }

      json(res, { ok: true, token, deleted_at: now });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/frictioniq/session/:token/restore — undo a soft delete ──────
  const fiqRestoreMatch = path.match(/^\/api\/frictioniq\/session\/([^/]+)\/restore$/);
  if (req.method === 'POST' && fiqRestoreMatch) {
    try {
      const db = getSupabase(); if (!db) { err(res, 'Supabase not configured', 503); return; }
      const token = decodeURIComponent(fiqRestoreMatch[1]);

      const { error: uErr } = await db
        .from('frictioniq_session')
        .update({ deleted_at: null, deleted_by: null, delete_reason: null })
        .eq('token', token);
      if (uErr) { err(res, uErr.message, 500); return; }

      try { await db.from('frictioniq_touch').update({ deleted_at: null }).eq('token', token); } catch { /* touch table may be absent */ }

      json(res, { ok: true, token, restored: true });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  // ── POST /api/frictioniq/sessions/mark-test — bulk test flag ──────────────
  if (req.method === 'POST' && path === '/api/frictioniq/sessions/mark-test') {
    try {
      const db = getSupabase(); if (!db) { err(res, 'Supabase not configured', 503); return; }
      const body = await readBody(req) || {};
      const tokens = Array.isArray(body.tokens)
        ? body.tokens.map((t) => String(t).trim()).filter(Boolean)
        : [];
      if (!tokens.length) { err(res, 'tokens[] required', 400); return; }
      if (tokens.length > 1000) { err(res, 'too many tokens (max 1000)', 400); return; }
      const flag = body.is_test !== false;   // default: mark as test

      const { error: uErr } = await db.from('frictioniq_session').update({ is_test: flag }).in('token', tokens);
      if (uErr) { err(res, uErr.message, 500); return; }

      json(res, { ok: true, updated: tokens.length, is_test: flag });
    } catch (e) { err(res, e.message, 500); }
    return;
  }

  err(res, `Not found: ${path}`, 404);
});

// ── Startup: ping Tavily once so a dead key is visible at boot, not after six
// weeks of D-grade briefs ──────────────────────────────────────────────────────
researcher._healthCheckTavily()
  .then((health) => {
    if (health.ok) console.log('[Researcher] Tavily health check at boot: OK');
    else console.error(`[Researcher] Tavily health check at boot FAILED: ${health.reason}`);
  })
  .catch((e) => console.error(`[Researcher] Tavily health check at boot errored: ${e.message}`));

// ── Startup: ping every configured AI provider, for the same reason. The
// fallback chain is designed to hide a broken provider, so without this the
// first symptom of a dead key is a downstream failure that names something
// else entirely. One line per provider; absent keys are reported, not treated
// as faults. Never throws — a health check that can crash the server is worse
// than no health check ────────────────────────────────────────────────────────
import('./aiProviders.js')
  .then(({ logProviderHealth }) => logProviderHealth())
  .catch((e) => console.error(`[AI] provider health check could not run: ${e.message}`));

/* Prompt library integrity, at boot. A duplicate id means one prompt silently
   shadows another and nobody finds out which — cheap to check here, expensive
   to discover from a prompt that mysteriously will not open. */
import('./prompts/index.js')
  .then(({ logLibraryHealth }) => logLibraryHealth())
  .catch((e) => console.error(`[Prompts] library check could not run: ${e.message}`));

/* And whether the registry is reachable. "The console shows repo text" and
   "the database is down" look identical from the outside, and only one of them
   needs attention — so the difference is stated at boot rather than guessed at
   later. */
import('./skills/promptRegistry.js')
  .then(({ logRegistryHealth }) => logRegistryHealth())
  .catch((e) => console.error(`[Prompts] registry check could not run: ${e.message}`));

server.listen(PORT, () => {
  console.log(`
  ┌──────────────────────────────────────────────────┐
  │   PathGuru Publishers v3 + DigiFusion Agent Net  │
  │   http://localhost:${PORT}                            │
  │                                                  │
  │   AGENT ROUTES                                   │
  │   POST /api/agents/nexus/orchestrate             │
  │   POST /api/agents/:id/chat                      │
  │   POST /api/agents/nexus/lifecycle               │
  │   POST /api/agents/nexus/daily-briefing          │
  │   POST /api/agents/nexus/research                │
  │   POST /api/agents/nexus/escalate                │
  │   GET  /ping                                     │
  │   GET  /health                                   │
  │   GET  /api/cron/ping                            │
  │   GET  /api/webhooks/whatsapp                    │
  │   POST /api/webhooks/whatsapp                    │
  │   GET  /api/cron/morning-briefing                │
  │   GET  /api/cron/evening-briefing                │
  │   GET  /api/agents/nexus/ceo-ops                 │
  │   POST /api/agents/nexus/evening-briefing        │
  │   POST /api/agents/nexus/design-workflow         │
  │   GET  /api/agents/nexus/check-escalations       │
  │   POST /api/agents/researcher/research           │
  │   POST /api/agents/synthesizer/ingest            │
  │   POST /api/agents/assistant/intake              │
  │   GET  /api/agents/assistant/knowledge           │
  │                                                  │
  │   FIRM IP / BLUEPRINTS                           │
  │   GET  /api/firm-ip/library                      │
  │   GET  /api/agents/synthesizer/frameworks        │
  │   GET  /api/blueprints                           │
  │   GET  /api/blueprints/:slug                     │
  │   POST /api/blueprints/:slug/purchase            │
  │   GET  /api/blueprints/:slug/download?email=     │
  │   GET  /api/products                             │
  │   GET  /api/purchases?email=                     │
  │                                                  │
  │   CONTENT WORKFLOW                               │
  │   POST /api/content/brief                        │
  │   POST /api/content/publish                      │
  │   POST /api/content/schedule                     │
  │   GET  /api/content/calendar                     │
  └──────────────────────────────────────────────────┘
`);
  startup();
});

server.on('error', e => { console.error('[PathGuru] Server error:', e); process.exit(1); });

async function startup() {
  try {
    const db = getSupabase();
    if (db) {
      const { seedEngagementModelKnowledge } = await import('./skills/firmKnowledge.js');
      const seed = await seedEngagementModelKnowledge(db);
      if (seed.seeded) console.log('[FirmIP] Seeded Engagement Model into knowledge_base');
    }
  } catch (e) { console.warn('[FirmIP] Engagement Model seed skipped:', e.message); }
  logOperatorAuthStatus();
  logSlackConfigStatus();
  if (isCronAuthRequired()) {
    console.log('[Cron] CRON_SECRET set — external /api/cron/* routes require auth');
  } else if (isCronOpenForDev()) {
    console.warn('[Cron] CRON_SECRET not set but CRON_ALLOW_UNAUTHENTICATED=1 (non-production) — cron routes are OPEN for local dev.');
  } else {
    console.error(
      '[Cron] CRON_SECRET is NOT SET — /api/cron/* and the CEO POST briefing routes are DISABLED (503). ' +
      'Set CRON_SECRET on Render AND on the pathguru-webhook Worker (same value) or the 06:00 digest and 04:00 purge will not run.',
    );
  }
  const PULSE_SWEEP_INTERVAL_MS = parseInt(process.env.PULSE_SWEEP_INTERVAL_MS || '300000', 10);
  setInterval(async () => {
    try { await AGENTS.pulse.sweep(); } catch(e) { console.warn('[Pulse] sweep error:', e.message); }
  }, PULSE_SWEEP_INTERVAL_MS);
  // Invariant sweep — broken invariants alert to SLACK_OPS_CHANNEL (≤1/h each).
  setInterval(async () => {
    try {
      const { sweepInvariants } = await import('./skills/invariantAlerts.js');
      await sweepInvariants();
    } catch (e) { console.warn('[Invariant] sweep error:', e.message); }
  }, 5 * 60 * 1000);
  scheduleDailyBriefing();
  scheduleEveningBriefing();
  // Agent job bus — the one consumer of agent handoffs (tasks.runnable = true).
  try {
    const { startJobRunner, tickOnce } = await import('./skills/jobRunner.js');
    startJobRunner();
    tickOnce().catch(() => {});
  } catch (e) { console.warn('[JobRunner] start failed:', e.message); }
  // Process due orchestration campaign steps — every 15 minutes
  setInterval(async () => {
    try {
      await AGENTS.nexus.processOrchestrationCampaigns();
    } catch (e) { console.warn('[Nexus Campaign] step processor error:', e.message); }
  }, 15 * 60 * 1000);
  // Notion oversight board — Nexus mirrors Supabase -> Notion via the job runner,
  // one job per 15-minute slot (no-op until NOTION_API_KEY is set).
  const kickNotionSync = async () => {
    try {
      const { scheduleNotionSync } = await import('./skills/notionSync.js');
      await scheduleNotionSync();
    } catch (e) { console.warn('[NotionSync] schedule error:', e.message); }
  };
  setInterval(kickNotionSync, 15 * 60 * 1000);
  setTimeout(kickNotionSync, 60 * 1000);
  // Content commissions whose draft failed (e.g. a 429) retry on backoff — every 10 min
  setInterval(async () => {
    try {
      const { retryFailedCommissionDrafts } = await import('./skills/contentCommissionPipeline.js');
      await retryFailedCommissionDrafts();
    } catch (e) { console.warn('[ContentCommission] retry sweep error:', e.message); }
  }, 10 * 60 * 1000);
  // Task hygiene — cancel stale work, dedupe research, reconcile ghost completions
  setInterval(async () => {
    try {
      const { runTaskHygiene } = await import('./skills/taskHygiene.js');
      await runTaskHygiene();
    } catch (e) { console.warn('[TaskHygiene] error:', e.message); }
  }, 6 * 60 * 60 * 1000);
  import('./skills/taskHygiene.js').then((m) => m.runTaskHygiene()).catch((e) => {
    console.warn('[TaskHygiene] startup pass failed:', e.message);
  });
  // Nexus content suggestions from search intent — checked hourly, acts at most
  // once per BLOG_CADENCE_DAYS (and never while a suggestion awaits Tosin).
  setInterval(async () => {
    if (new Date().getUTCHours() !== 9) return; // 09:00 UTC = 10:00 WAT, after the morning briefing
    try {
      const { proposeContentFromSearchIntent } = await import('./skills/nexusContentSignals.js');
      const r = await proposeContentFromSearchIntent();
      if (!r.skipped) console.log('[NexusSignals]', JSON.stringify({ ok: r.ok, commissionId: r.commissionId, query: r.query, error: r.error }));
    } catch (e) { console.warn('[NexusSignals] error:', e.message); }
  }, 60 * 60 * 1000);
  // Email transport — Zoho inbox poll + approved-reply sender, every 2 minutes
  // (also on every Worker drain). Both halves no-op when their flag says make.
  setInterval(async () => {
    try {
      const { runMailTick } = await import('./skills/emailTransport.js');
      const r = await runMailTick();
      if (r.inbound?.queued || r.inbound?.error || r.outbound?.sent || r.outbound?.errors?.length) {
        console.log('[EmailTransport] tick', JSON.stringify({ queued: r.inbound?.queued, inErr: r.inbound?.error, sent: r.outbound?.sent, retrying: r.outbound?.retrying, failed: r.outbound?.failed }));
      }
    } catch (e) { console.warn('[EmailTransport] tick error:', e.message); }
  }, 2 * 60 * 1000);
  import('./skills/emailTransport.js').then((m) => {
    const t = m.emailTransport(); const i = m.inboundSource();
    console.log(`[EmailTransport] outbound=${t} inbound=${i}`);
  }).catch(() => {});
  // Marketer v1 — only when MARKETER_ENABLED=1. The daily run is enqueued on the
  // job bus at MARKETER_RUN_UTC_HOUR (default 05:00 UTC = 06:00 WAT, so drafts are
  // waiting for the 08:00 WAT briefing); the sender checks every 10 minutes and
  // only sends inside business hours, under the daily cap, after approval.
  if (process.env.MARKETER_ENABLED === '1') {
    const runHour = parseInt(process.env.MARKETER_RUN_UTC_HOUR || '5', 10);
    setInterval(async () => {
      if (new Date().getUTCHours() !== runHour) return;
      try {
        const { scheduleDailyRun } = await import('./skills/marketer/marketer.js');
        const r = await scheduleDailyRun();
        if (r.taskId && !r.skipped) console.log('[Marketer] daily run enqueued', r.taskId);
      } catch (e) { console.warn('[Marketer] schedule error:', e.message); }
    }, 20 * 60 * 1000);
    setInterval(async () => {
      try {
        const { runSendTick } = await import('./skills/marketer/marketer.js');
        const r = await runSendTick();
        if (r.sent || r.errors?.length) console.log('[Marketer] send tick', JSON.stringify({ sent: r.sent, deferred: r.deferred, blocked: r.blocked, errors: r.errors?.length }));
      } catch (e) { console.warn('[Marketer] send tick error:', e.message); }
    }, 10 * 60 * 1000);
    console.log(`[Marketer] enabled — daily run at ${runHour}:00 UTC, sender every 10 min`);
  } else {
    console.log('[Marketer] disabled (set MARKETER_ENABLED=1 to start prospecting)');
  }
  // Ops room wiring — one line so the deploy log shows channels/owner/Notion and
  // whether agents post under their own names (chat:write.customize).
  try {
    const { opsRoomConfigSummary, isOpsRoomEnabled } = await import('./skills/opsRoom/config.js');
    let line = `[OpsRoom] ${opsRoomConfigSummary()}`;
    if (isOpsRoomEnabled() && process.env.SLACK_BOT_TOKEN) {
      const { canCustomizeIdentity } = await import('./skills/opsRoom/slackIdentity.js');
      line += (await canCustomizeIdentity())
        ? ', identity per-agent (chat:write.customize)'
        : ', identity name-prefix (add chat:write.customize for per-agent names)';
    }
    console.log(line);
  } catch (e) { console.warn('[OpsRoom] config check failed:', e.message); }
  // NOTE: checkEscalationTriggers() is NOT called on startup — it runs inside
  // generateDailyBriefing() at 7am only. Calling it on every restart caused
  // a Chrome notification flood on every Render deploy/spin-up.
}

/**
 * One briefing per period per UTC day, whoever triggers it. The in-process
 * timers below are the source of truth (07:00 and 18:00 UTC = 08:00 / 19:00
 * WAT); the cron/POST routes stay for external schedulers but become no-ops
 * once today's slot has run (skills/briefingSlot.js, table briefing_run).
 * force=true (manual ?force=1) regenerates without re-sending WhatsApp.
 */
async function runScheduledBriefing(period, source, { force = false } = {}) {
  const { runBriefingOnce } = await import('./skills/briefingSlot.js');
  const morning = period === 'morning';
  const result = await runBriefingOnce(period, {
    source,
    force,
    generate: () => (morning ? AGENTS.nexus.generateDailyBriefing() : AGENTS.nexus.generateEveningBriefing()),
    deliver: force ? null : async (briefing) => {
      const { sendImmediate } = await import('./skills/notifier.js');
      await sendImmediate(
        morning ? 'DigiFusion Daily Briefing' : 'DigiFusion Evening Briefing',
        briefing?.summary || (morning ? 'Daily briefing ready.' : 'Evening briefing ready.'),
        'whatsapp',
      );
    },
  });
  return result.briefing ? { ...result.briefing, slot: { period, slotDate: result.slotDate, forced: !!result.forced } } : result;
}

const BRIEFING_HOURS_UTC = { morning: 7, evening: 18 };

function scheduleBriefing(period) {
  import('./skills/briefingSlot.js').then(({ msUntilUtcHour }) => {
    const fire = async () => {
      try { await runScheduledBriefing(period, `in-process ${BRIEFING_HOURS_UTC[period]}:00 UTC timer`); }
      catch (e) { console.warn(`[Nexus] ${period} briefing error:`, e.message); }
      // Re-arm from the clock each time (no 24 h drift).
      setTimeout(fire, msUntilUtcHour(BRIEFING_HOURS_UTC[period]));
    };
    setTimeout(fire, msUntilUtcHour(BRIEFING_HOURS_UTC[period]));
  }).catch((e) => console.warn('[Nexus] briefing scheduler failed to start:', e.message));
}

function scheduleDailyBriefing() { scheduleBriefing('morning'); }
function scheduleEveningBriefing() { scheduleBriefing('evening'); }


