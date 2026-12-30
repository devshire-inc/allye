DO $$
DECLARE
  missing text;
BEGIN
  SELECT string_agg(c.relname, ', ' ORDER BY c.relname) INTO missing
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public'
     AND c.relkind IN ('r', 'p')
     AND c.relname IN ('memories_backfill_backup_20260702','oauth_grants','oauth_provider_artifacts','skill_distributions','skill_maintainer_grant_audits','skill_maintainer_grants','skill_revision_artifact_files','skill_revision_artifacts','skill_revision_integrities','skill_revision_risk_findings','skill_revisions','skill_submissions')
     AND NOT c.relrowsecurity;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'RLS not enabled on: %', missing;
  END IF;
END
$$;
