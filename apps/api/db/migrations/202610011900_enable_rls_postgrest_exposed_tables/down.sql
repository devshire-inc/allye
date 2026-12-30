-- Manual rollback only (never run by CI): re-exposes these tables to anon/authenticated via PostgREST.
ALTER TABLE IF EXISTS public.memories_backfill_backup_20260702 DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.oauth_grants DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.oauth_provider_artifacts DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.skill_distributions DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.skill_maintainer_grant_audits DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.skill_maintainer_grants DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.skill_revision_artifact_files DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.skill_revision_artifacts DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.skill_revision_integrities DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.skill_revision_risk_findings DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.skill_revisions DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.skill_submissions DISABLE ROW LEVEL SECURITY;
