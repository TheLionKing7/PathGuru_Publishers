/**
 * Run:  node backend/skills/marketer/importProspects.test.mjs
 * Prospect import, manual proposal logging, dedupe, and Sent-folder extraction.
 */
import { makeFakeDb } from '../_fakeSupabase.mjs';
import { DEFAULT_LIMITS } from './config.js';
import { SENDER_PERSONAS } from './persona.js';
import { importProspects, parseCsv, normaliseRow, parseSentDate, prepareRows, proposalsFromSent, parseAddressList, guessOrgFromDomain } from './importProspects.js';
import { planFollowups } from './sequence.js';

let pass = 0, fail = 0;
const t = (name, cond) => { cond ? (pass++, console.log('  PASS', name)) : (fail++, console.log('  FAIL', name)); };
process.env.MARKETER_ENABLED = '1';
const DAY = 86400000;
const NOW = Date.parse('2026-12-14T09:00:00Z');
const tables = (extra = {}) => ({
  marketer_config: [{ key: 'limits', value: { ...DEFAULT_LIMITS, go_live_at: '2026-11-30T00:00:00Z' } }],
  marketer_prospect: [], marketer_followup: [], marketer_suppression: [], outbound_send_log: [], tasks: [], intake_submission: [], ...extra,
});

console.log('— parsing —');
{
  const csv = '\uFEFFOrganisation,Contact Name,Email,Sector,Source,Date Sent,Mailbox\r\n"Greenfield ""Heights"" School, Lagos",Mrs Ade,Info@Greenfield.sch.ng,school,referral,03/12/2026,enquiries@digitafusion.com\r\nBrookes College,,admin@brookes.edu.ng,school,list,2026-12-01,\r\n';
  const rows = parseCsv(csv);
  t('CSV: BOM, CRLF, quoted commas and doubled quotes', rows.length === 2 && rows[0].organisation === 'Greenfield "Heights" School, Lagos' && rows[0].contact_name === 'Mrs Ade');
  const n = normaliseRow(rows[0]);
  t('aliases map onto org / contact_name / email / sent_at / mailbox', n.org.startsWith('Greenfield') && n.email === 'Info@Greenfield.sch.ng' && n.sent_at === '03/12/2026' && n.mailbox === 'enquiries@digitafusion.com' && n.source === 'referral');
  t('dates: DD/MM/YYYY is day-first, ISO and "3 Dec 2026" work', parseSentDate('03/12/2026').startsWith('2026-12-03') && parseSentDate('2026-12-01').startsWith('2026-12-01') && parseSentDate('3 Dec 2026')?.startsWith('2026-12-0') && parseSentDate('nonsense') === null);
  t('guess org from domain', guessOrgFromDomain('corona-schools.org') === 'Corona Schools');
}
{
  const { rows, rejected } = prepareRows([
    { org: 'A', email: 'a@a.ng' }, { org: 'B', email: 'not-an-email' }, { org: 'A2', email: 'A@a.ng' }, { org: 'C', email: 'c@a.ng' },
    { org: 'D', email: 'd@d.ng', sent_at: '2027-05-01' }, { org: 'E', email: 'e@e.ng', sent_at: 'garbage' }, { email: 'fred@gmail.com' }, { org: 'G', email: 'g@g.ng', sender: 'Femi Philips' },
  ], { now: NOW });
  const why = (n) => rejected.find((r) => r.n === n)?.reason || '';
  t('validation: bad email, in-file duplicate email, same domain, future date, unreadable date, missing org', rows.map((r) => r.n).join() === '1,8' && /email/.test(why(2)) && /duplicate/.test(why(3)) && /domain/.test(why(4)) && /future/.test(why(5)) && /unreadable/.test(why(6)) && /organisation/.test(why(7)));
  t('named sender persona kept when valid', rows[1].sender === 'Femi Philips');
}
{
  const { rejected } = prepareRows([{ org: 'A', email: 'a@a.ng' }], { requireSentAt: true, now: NOW });
  t('proposal logging requires a date sent', /date sent is required/.test(rejected[0].reason));
}

console.log('— import —');
{
  const db = makeFakeDb(tables());
  const out = await importProspects({ db, rows: [{ org: 'Greenfield School', email: 'info@greenfield.sch.ng', sector: 'school', source: 'referral' }], now: NOW });
  t('DRY RUN by default: reports, writes nothing', out.dryRun && out.created.length === 1 && db.tables.marketer_prospect.length === 0);
}
{
  const db = makeFakeDb(tables());
  const out = await importProspects({ db, dryRun: false, now: NOW, batch: 'schools-1', rows: [
    { org: 'Greenfield School', contact_name: 'Mrs Ade', email: 'info@greenfield.sch.ng', sector: 'school', source: 'referral' },
    { org: 'Brookes College', email: 'admin@brookes.edu.ng', sector: 'school', source: 'hand-sent', sent_at: '2026-12-09', mailbox: 'enquiries@digitafusion.com', subject: 'Proposal for Brookes' },
  ] });
  const [a, b] = db.tables.marketer_prospect;
  t('no date → qualified prospect awaiting the normal first-touch draft', out.created.length === 2 && a.status === 'qualified' && a.sector === 'school' && a.source_url === 'referral' && a.import_batch === 'schools-1' && a.contact_name === 'Mrs Ade');
  t('dated row → logged as sent by hand, first touch = that date, mailbox kept', b.status === 'sent' && b.first_touch_source === 'manual' && b.first_touch_at.startsWith('2026-12-09') && b.sent_at === b.first_touch_at && b.first_touch_mailbox === 'enquiries@digitafusion.com' && b.sequence_status === 'active');
  t('persona assigned at import so every message to them is signed by the same person', SENDER_PERSONAS.includes(b.sender_persona) && SENDER_PERSONAS.includes(a.sender_persona));
  t('consent basis recorded', /operator_supplied/.test(a.consent_basis) && a.market === 'ng');
}
{
  const db = makeFakeDb(tables({
    marketer_prospect: [
      { id: 'e1', domain: 'greenfield.sch.ng', contact_email: 'info@greenfield.sch.ng', company_name: 'Greenfield', status: 'sent', sent_at: '2026-11-30T09:00:00Z' },
      { id: 'e2', domain: 'brookes.edu.ng', contact_email: 'admin@brookes.edu.ng', company_name: 'Brookes', status: 'qualified' },
      { id: 'e3', domain: 'oak.ng', contact_email: 'info@oak.ng', company_name: 'Oak', status: 'replied' },
    ],
    marketer_suppression: [{ value: 'optout.ng', kind: 'domain' }],
  }));
  const out = await importProspects({ db, dryRun: false, now: NOW, rows: [
    { org: 'Greenfield School', email: 'principal@greenfield.sch.ng' },                     // same domain, different address
    { org: 'Brookes College', email: 'admin@brookes.edu.ng', sent_at: '2026-12-10' },       // existing qualified + now a hand-sent proposal
    { org: 'Oak', email: 'info@oak.ng', sent_at: '2026-12-10' },                            // already replied: leave alone
    { org: 'Gone', email: 'x@optout.ng' },                                                  // suppressed
    { org: 'New', email: 'hello@new.ng' },
  ] });
  t('dedupes against existing prospects by domain and by email', out.skipped.filter((s) => /already a prospect/.test(s.reason)).length === 2 && db.tables.marketer_prospect.filter((p) => p.domain === 'greenfield.sch.ng').length === 1);
  t('an existing qualified prospect with a hand-sent date is linked and enters the sequence (no duplicate row)', out.linked.length === 1 && db.tables.marketer_prospect.filter((p) => p.domain === 'brookes.edu.ng').length === 1 && db.tables.marketer_prospect.find((p) => p.id === 'e2').status === 'sent' && db.tables.marketer_prospect.find((p) => p.id === 'e2').first_touch_source === 'manual');
  t('replied prospects are never re-enrolled; suppressed addresses are never imported', db.tables.marketer_prospect.find((p) => p.id === 'e3').status === 'replied' && out.skipped.some((s) => /suppression/.test(s.reason)) && !db.tables.marketer_prospect.some((p) => p.domain === 'optout.ng'));
  t('genuinely new rows are created', db.tables.marketer_prospect.some((p) => p.domain === 'new.ng'));
}
{
  const db = makeFakeDb(tables({ marketer_prospect: [{ id: 'd1', domain: 'zed.ng', contact_email: 'info@zed.ng', company_name: 'Zed', status: 'drafted', approval_task_id: 'task-9' }], tasks: [{ id: 'task-9', type: 'pending_approval', status: 'pending' }] }));
  await importProspects({ db, dryRun: false, now: NOW, rows: [{ org: 'Zed', email: 'info@zed.ng', sent_at: '2026-12-10' }] });
  t('logging a hand-sent proposal cancels the pending first-touch card (no double contact)', db.tables.tasks[0].status === 'cancelled' && db.tables.marketer_prospect[0].status === 'sent');
}
{
  const db = makeFakeDb(tables());
  const out = await importProspects({ db, dryRun: false, now: NOW, rows: [{ org: 'Gmail School', email: 'head@gmail.com' }, { org: 'Other School', email: 'other@gmail.com' }] });
  t('free-mail contacts are keyed by address, not by "gmail.com"', out.created.length === 2 && out.skipped.length === 0);
}
{
  const db = makeFakeDb(tables());
  db.from = ((orig) => (tbl) => { const q = orig(tbl); if (tbl === 'marketer_prospect') { const ins = q.insert; q.insert = (r) => { const x = ins(r); x.select = () => ({ single: async () => ({ data: null, error: { message: 'column "first_touch_at" does not exist' } }) }); return x; }; } return q; })(db.from);
  const out = await importProspects({ db, dryRun: false, now: NOW, rows: [{ org: 'A', email: 'a@a.ng', sent_at: '2026-12-10' }] });
  t('missing migration gives a clear hint', out.errors.length === 1 && /0053/.test(out.errors[0]));
}

console.log('— imported proposals enter the sequence from their date —');
{
  const db = makeFakeDb(tables());
  await importProspects({ db, dryRun: false, now: NOW, rows: [
    { org: 'Brookes College', email: 'admin@brookes.edu.ng', sector: 'school', sent_at: '2026-12-11' },   // 3 days ago → step 1
    { org: 'Hillcrest', email: 'info@hillcrest.ng', sector: 'school', sent_at: '2026-12-06' },           // 8 days ago → step 2 only
    { org: 'Fresh', email: 'info@fresh.ng', sector: 'school', sent_at: '2026-12-13' },                   // 1 day ago → not yet
  ] });
  const cards = [];
  const r = await planFollowups({ db, deps: { now: () => NOW, paused: async () => false, notifyOps: async () => {}, llm: async () => '{"body":"Hello team, a quick follow-up."}', createApproval: async (a) => { cards.push(a); return { approvalId: 'tk' + cards.length }; } } });
  const steps = (dom) => db.tables.marketer_followup.filter((f) => f.prospect_id === db.tables.marketer_prospect.find((p) => p.domain === dom).id && f.status === 'drafted').map((f) => f.step).join();
  t('3 days after the hand-sent date → follow-up 1; 8 days → follow-up 2; 1 day → none', steps('brookes.edu.ng') === '1' && steps('hillcrest.ng') === '2' && steps('fresh.ng') === '' && r.drafted === 2);
  t('the Slack card says the first touch was sent by hand', cards.every((c) => c.payload.firstTouchSource === 'manual') && /sent by hand/.test(cards[0].detail));
}

console.log('— Sent-folder extraction —');
{
  t('address list parsing (names, entities, plain)', JSON.stringify(parseAddressList('"Mrs Ade" &lt;info@greenfield.sch.ng&gt;, bursar@x.ng')) === JSON.stringify([{ name: 'Mrs Ade', email: 'info@greenfield.sch.ng' }, { name: null, email: 'bursar@x.ng' }]));
  const msgs = [
    { messageId: '111', subject: 'Proposal: Digital Fusion for Greenfield', toAddress: '"Mrs Ade" &lt;info@greenfield.sch.ng&gt;', sentDateInGMT: String(Date.parse('2026-12-02T09:30:00Z')) },
    { messageId: '112', subject: 'Internal note', toAddress: 'boroji.hopewell@digitafusion.com', sentDateInGMT: String(Date.parse('2026-12-02T10:00:00Z')) },
    { messageId: '113', subject: 'Lunch?', toAddress: 'friend@gmail.com', sentDateInGMT: String(Date.parse('2026-12-03T10:00:00Z')) },
  ];
  const all = proposalsFromSent(msgs, { mailbox: 'enquiries@digitafusion.com' });
  t('extracts external recipients with date, subject, mailbox; skips our own domain', all.length === 2 && all[0].email === 'info@greenfield.sch.ng' && all[0].contact_name === 'Mrs Ade' && all[0].org === 'Greenfield' && all[0].sent_at === '2026-12-02T09:30:00.000Z' && all[0].mailbox === 'enquiries@digitafusion.com' && all[0].message_id === '111');
  const kw = proposalsFromSent(msgs, { keyword: 'proposal' });
  t('keyword filter narrows to proposals', kw.length === 1 && /Proposal/.test(kw[0].subject));
  t('the extraction output is itself valid import input (a gmail contact with no name is rejected for review, not guessed)', prepareRows(all, { requireSentAt: true, now: NOW }).rows.length === 1 && prepareRows(all, { requireSentAt: true, now: NOW }).rejected.length === 1);
}

console.log('— Zoho Sent-folder reader (read-only) —');
{
  const zoho = await import('./zohoMail.js');
  Object.assign(process.env, { ZOHO_CLIENT_ID: 'id', ZOHO_CLIENT_SECRET: 'secret', ZOHO_REFRESH_TOKEN: 'rt', ZOHO_ACCOUNT_ID: '123', ZOHO_FROM: 'enquiries@digitafusion.com' });
  zoho._resetZohoToken();
  const calls = [];
  const mkFetch = (foldersOk) => async (u, o = {}) => {
    calls.push({ u, method: o.method || 'GET' });
    if (u.includes('/oauth/')) return { ok: true, status: 200, json: async () => ({ access_token: 'AT', expires_in: 3600 }) };
    if (u.endsWith('/folders')) return foldersOk
      ? { ok: true, status: 200, json: async () => ({ data: [{ folderId: '1', folderType: 'Inbox', folderName: 'Inbox' }, { folderId: '7', folderType: 'Sent', folderName: 'Sent' }] }) }
      : { ok: false, status: 403, json: async () => ({ data: { errorCode: 'INVALID_OAUTHSCOPE' } }) };
    if (u.includes('/messages/view')) return { ok: true, status: 200, json: async () => ({ data: [{ messageId: '9', subject: 'Proposal', toAddress: 'a@school.ng', sentDateInGMT: '1764579000000' }] }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const ok = await zoho.readZohoSent({ fetchImpl: mkFetch(true) });
  t('finds the Sent folder from the folder list and lists it with GET only', ok.ok && ok.folderId === '7' && ok.messages.length === 1 && calls.some((c) => c.u.includes('folderId=7')) && calls.filter((c) => !c.u.includes('/oauth/')).every((c) => c.method === 'GET'));
  zoho._resetZohoToken();
  const noScope = await zoho.readZohoSent({ fetchImpl: mkFetch(false) });
  t('missing ZohoMail.folders.READ scope → clear hint to set ZOHO_SENT_FOLDER_ID', !noScope.ok && /ZOHO_SENT_FOLDER_ID/.test(noScope.hint || ''));
  const direct = await zoho.readZohoSent({ folderId: '55', fetchImpl: mkFetch(false) });
  t('an explicit folder id skips the folder lookup', direct.ok && direct.folderId === '55');
  for (const k of ['ZOHO_CLIENT_ID', 'ZOHO_CLIENT_SECRET', 'ZOHO_REFRESH_TOKEN', 'ZOHO_ACCOUNT_ID', 'ZOHO_FROM']) delete process.env[k];
  zoho._resetZohoToken();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
