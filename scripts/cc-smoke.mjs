#!/usr/bin/env node
/**
 * Live Command Center smoke test — DO NOT run against production by default.
 *
 * Intended later path: Render → InstaBox cc-worker → cc_runs → Notion.
 *
 *   CC_SMOKE_ALLOW=1 \
 *   CC_CONTROL_PLANE_URL=https://pathguru-publishers.onrender.com \
 *   PATHGURU_OPERATOR_TOKEN=... \
 *   node scripts/cc-smoke.mjs
 *
 * Without CC_SMOKE_ALLOW=1 the script prints the plan and exits 0.
 * It refuses hosts that look like production unless CC_SMOKE_ALLOW_PROD=1.
 */

const base = String(process.env.CC_CONTROL_PLANE_URL || 'https://pathguru-publishers.onrender.com').replace(/\/$/, '');
const allow = process.env.CC_SMOKE_ALLOW === '1';
const allowProd = process.env.CC_SMOKE_ALLOW_PROD === '1';
const looksProd = /pathguru-publishers\.onrender\.com/i.test(base);

const plan = [
  '1. Confirm migration 0054 is applied (owner) and cc-worker is polling on InstaBox.',
  '2. POST an instabox echo_smoke task via the operator API / SQL (target_runtime=instabox).',
  '3. Wait for cc-worker to claim, heartbeat, and complete.',
  '4. Confirm a cc_runs row with status=succeeded.',
  '5. Wait up to 15 minutes for Nexus Notion mirror of cc_command_overview.',
];

console.log('[cc-smoke] plan:');
for (const line of plan) console.log('  ' + line);

if (!allow) {
  console.log('[cc-smoke] dry run only. Set CC_SMOKE_ALLOW=1 to execute against a non-production control plane.');
  process.exit(0);
}

if (looksProd && !allowProd) {
  console.error('[cc-smoke] refusing production host. Set CC_SMOKE_ALLOW_PROD=1 only with owner approval.');
  process.exit(2);
}

const token = process.env.PATHGURU_OPERATOR_TOKEN;
if (!token) {
  console.error('[cc-smoke] PATHGURU_OPERATOR_TOKEN required for live mode');
  process.exit(2);
}

const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

const health = await fetch(`${base}/api/router/health`, { headers }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
console.log('[cc-smoke] router health', health.status, health.body.store, health.body.chain);

console.log('[cc-smoke] enqueue is owner-operated after 0054: insert a tasks row with');
console.log("  runnable=true, status='pending', target_runtime='instabox', required_capabilities='{echo_smoke}', type='echo_smoke'");
console.log('[cc-smoke] then poll cc_runs and Notion. This script does not write production rows.');
