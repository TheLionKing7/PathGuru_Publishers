/**
 * Outreach sender personas (Tosin, 2026-11-28).
 * Each prospect gets ONE persona, assigned once (balanced round-robin) and
 * persisted on marketer_prospect.sender_persona. Every message to that prospect
 * (first touch, booking follow-up, reply drafts) is signed by the same persona.
 *
 * Zoho's send API has no per-message display name (fromAddress must be the
 * mailbox address; the display name is an account-level setting), so the
 * persona appears in the signature only. From stays enquiries@digitafusion.com.
 */

import { REPLY_SIGNATURE, stripInternalNames } from '../emailReplyDraft.js';

export const SENDER_PERSONAS = Object.freeze(['Fola Haastrup', 'Laural Peterside', 'Femi Philips']);
export const DEFAULT_CC = 'boroji.hopewell@digitafusion.com';

export function isPersona(name) {
  return SENDER_PERSONAS.includes(name);
}

export function personaSignature(persona) {
  return `${persona}, Digital Fusion Labs`;
}

/** Least-used persona so far; ties go in list order (balanced and deterministic). */
export async function pickBalancedPersona(db) {
  const counts = Object.fromEntries(SENDER_PERSONAS.map((p) => [p, 0]));
  if (db) {
    const { data, error } = await db.from('marketer_prospect').select('sender_persona').not('sender_persona', 'is', null);
    if (error) throw new Error(`persona count failed: ${error.message}`);
    for (const r of data || []) if (r.sender_persona in counts) counts[r.sender_persona]++;
  }
  return SENDER_PERSONAS.reduce((best, p) => (counts[p] < counts[best] ? p : best), SENDER_PERSONAS[0]);
}

/**
 * Return the prospect's persona, assigning one if it has none. Guarded update
 * (only while still null) so concurrent workers can't give one prospect two.
 */
export async function ensurePersona(db, prospect) {
  if (isPersona(prospect?.sender_persona)) return prospect.sender_persona;
  const persona = await pickBalancedPersona(db);
  if (!db || !prospect?.id) return persona;
  const { data } = await db.from('marketer_prospect').update({ sender_persona: persona })
    .eq('id', prospect.id).is('sender_persona', null).select('sender_persona');
  if (data?.[0]?.sender_persona) return data[0].sender_persona;
  const { data: row } = await db.from('marketer_prospect').select('sender_persona').eq('id', prospect.id).maybeSingle();
  return isPersona(row?.sender_persona) ? row.sender_persona : persona;
}

/**
 * Sign a body as the persona: strip internal names, remove any existing
 * signature (the house REPLY_SIGNATURE or a persona sign-off), append one.
 * Idempotent, so it is safe on drafts written before personas existed.
 */
export function signAsPersona(body, persona) {
  let text = stripInternalNames(String(body || '')).replace(/\s+$/, '');
  const sigs = [REPLY_SIGNATURE, ...SENDER_PERSONAS.map(personaSignature)];
  let changed = true;
  while (changed) {
    changed = false;
    for (const s of sigs) {
      if (text.endsWith(s)) { text = text.slice(0, -s.length).replace(/\s+$/, ''); changed = true; }
    }
    // a bare persona name on the last line
    const m = text.match(/\n\s*(Fola Haastrup|Laural Peterside|Femi Philips)\s*$/);
    if (m) { text = text.slice(0, m.index).replace(/\s+$/, ''); changed = true; }
  }
  if (!text) return null;
  return `${text}\n\n${personaSignature(persona)}`;
}

/** CC on every outreach send. MARKETER_CC overrides; "none" or "" disables. */
export function outreachCc() {
  const raw = process.env.MARKETER_CC;
  if (raw == null) return DEFAULT_CC;
  const v = String(raw).trim();
  if (!v || v.toLowerCase() === 'none') return null;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v.toLowerCase() : DEFAULT_CC;
}
