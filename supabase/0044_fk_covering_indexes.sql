-- 0044_fk_covering_indexes.sql
--
-- Supabase performance advisor: unindexed_foreign_keys. Covering indexes for the nine
-- foreign keys on tables owned by this repo (digifusion 0038 does the other six).
-- Tables are tiny, so a plain CREATE INDEX is instant. Idempotent.
-- Rollback: drop index if exists public.<name>;

create index if not exists idx_agents_current_task_id                     on public.agents (current_task_id);
create index if not exists idx_client_timeline_engagement_id              on public.client_timeline (engagement_id);
create index if not exists idx_content_attribution_events_lead_id         on public.content_attribution_events (lead_id);
create index if not exists idx_engagement_deliverables_milestone_id       on public.engagement_deliverables (milestone_id);
create index if not exists idx_engagements_lead_id                        on public.engagements (lead_id);
create index if not exists idx_lead_magnet_captures_lead_id               on public.lead_magnet_captures (lead_id);
create index if not exists idx_nps_surveys_account_id                     on public.nps_surveys (account_id);
create index if not exists idx_nurture_enrollments_capture_id             on public.nurture_enrollments (capture_id);
create index if not exists idx_nurture_sequences_lead_magnet_id           on public.nurture_sequences (lead_magnet_id);
