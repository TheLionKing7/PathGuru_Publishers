-- 0042_views_security_invoker.sql
--
-- Supabase security advisor: security_definer_view (ERROR) on four calibration /
-- charter views. They ran as their owner and anon + authenticated held full DML,
-- so the public anon key could read (and attempt to write through) them.
--
-- Fix: security_invoker = true (caller's RLS applies) and REVOKE ALL from anon and
-- authenticated. service_role has BYPASSRLS and keeps its grants.
--
-- Callers audited: none of these views is referenced by application code
-- (backend/, webapp/, pathguru-webhook/); the backend uses the service-role client
-- (backend/supabaseClient.js). The Cloudflare Worker uses the anon key only to
-- INSERT into webhook_queue, which is a table, not one of these views.
-- Idempotent.
-- Rollback (per view):
--   alter view public.<v> reset (security_invoker); grant all on public.<v> to anon, authenticated;
-- (the digifusion repo's 0036 covers the other 13 views)

alter view public.v_active_charters           set (security_invoker = true);
alter view public.v_calibration_dashboard     set (security_invoker = true);
alter view public.v_divergence_by_band        set (security_invoker = true);
alter view public.v_ink_reclassification_rate set (security_invoker = true);

revoke all on public.v_active_charters           from anon, authenticated;
revoke all on public.v_calibration_dashboard     from anon, authenticated;
revoke all on public.v_divergence_by_band        from anon, authenticated;
revoke all on public.v_ink_reclassification_rate from anon, authenticated;
