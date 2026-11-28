-- 0043_function_search_path.sql
--
-- Supabase security advisor: function_search_path_mutable (WARN).
-- Pin an empty search_path on six functions owned by this repo. Bodies only use
-- NEW/now() (pg_catalog) or fully-qualified public.inbound_message, so they resolve
-- identically. (digifusion 0039 covers touch_updated_at and set_published_at.)
--
-- claim_outbound_drafts() is also server-only (backend/skills/inboundEmail.js calls it
-- with the service-role client), so EXECUTE is revoked from PUBLIC/anon/authenticated
-- so it is no longer callable via /rest/v1/rpc with the public key. Idempotent.
-- Rollback:
--   alter function public.<fn>() reset search_path;
--   grant execute on function public.claim_outbound_drafts() to public, anon, authenticated;

alter function public.update_updated_at()           set search_path = '';
alter function public.update_bookings_updated_at()  set search_path = '';
alter function public.update_campaigns_updated_at() set search_path = '';
alter function public.update_ink_updated_at()       set search_path = '';
alter function public.update_charter_updated_at()   set search_path = '';
alter function public.claim_outbound_drafts()       set search_path = '';

revoke execute on function public.claim_outbound_drafts() from public, anon, authenticated;
grant  execute on function public.claim_outbound_drafts() to service_role;
