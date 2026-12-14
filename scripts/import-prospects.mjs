#!/usr/bin/env node
/**
 * Import prospects / log proposals sent by hand.
 *
 *   node scripts/import-prospects.mjs <file.csv|file.json> [--apply] [--proposals] [--batch name]
 *        [--sector school] [--source "referral"] [--market ng] [--mailbox enquiries@digitafusion.com]
 *
 * DRY RUN unless --apply. Needs SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY in the environment (same as the backend).
 * Sends nothing. --proposals requires a date-sent on every row (use it to log hand-sent proposals).
 *
 * Columns (CSV header or JSON keys; common spellings are accepted):
 *   org, contact_name, email, sector, source          the usual import
 *   sent_at (date sent), mailbox                        proposal already sent by hand → follow-ups run from that date
 *   optional: website, city, market, sender, subject, message_id, notes
 */
import { readFileSync } from 'node:fs';
import { importProspects, parseCsv } from '../backend/skills/marketer/importProspects.js';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
const flag = (n) => args.includes('--' + n);
const opt = (n) => { const i = args.indexOf('--' + n); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null; };
if (!file) { console.error('usage: node scripts/import-prospects.mjs <file.csv|file.json> [--apply] [--proposals] [--batch name]'); process.exit(2); }

const text = readFileSync(file, 'utf8');
let rows;
if (/\.json$/i.test(file) || /^\s*[[{]/.test(text)) { const j = JSON.parse(text); rows = Array.isArray(j) ? j : (j.rows || []); }
else rows = parseCsv(text);

const out = await importProspects({
  rows, dryRun: !flag('apply'), requireSentAt: flag('proposals'), batch: opt('batch'),
  defaults: { sector: opt('sector'), source: opt('source'), market: opt('market'), mailbox: opt('mailbox'), city: opt('city') },
});
console.log(out.dryRun ? 'DRY RUN (nothing written). Re-run with --apply to import.' : 'APPLIED.');
console.log(JSON.stringify(out.counts));
for (const k of ['created', 'linked', 'skipped', 'rejected']) for (const r of out[k]) console.log(k.padEnd(8), JSON.stringify(r));
for (const e of out.errors) console.error('error:', e);
process.exit(out.errors.length ? 1 : 0);
