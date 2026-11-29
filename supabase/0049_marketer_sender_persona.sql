-- 0049 — Marketer sender persona (additive). One persona per prospect, kept for
-- every message to that prospect. Values are validated in code
-- (skills/marketer/persona.js); the column is nullable for rows drafted before 0049.
-- Rollback: /workspace/db-backups/rollback-0045-0048.sql (section 0049).
alter table public.marketer_prospect add column if not exists sender_persona text;
