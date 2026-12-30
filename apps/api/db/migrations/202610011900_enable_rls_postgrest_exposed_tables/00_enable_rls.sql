-- 202610011900_enable_rls_postgrest_exposed_tables: phase pre.
-- Enables RLS (no policies) on 12 public tables that were left without it, so PostgREST
-- (anon/authenticated) can no longer read or write them. The API connects as postgres
-- (BYPASSRLS, table owner) and is unaffected. No FORCE, no grant changes. Idempotent:
-- IF EXISTS skips tables absent in a given environment.
ALTER TABLE IF EXISTS public.memories_backfill_backup_20260702 ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.oauth_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.oauth_provider_artifacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.skill_distributions ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.skill_maintainer_grant_audits ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.skill_maintainer_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.skill_revision_artifact_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.skill_revision_artifacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.skill_revision_integrities ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.skill_revision_risk_findings ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.skill_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.skill_submissions ENABLE ROW LEVEL SECURITY;
