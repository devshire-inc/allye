-- 202610241210_revoke_api_role_grants_rls_skill_slug_aliases: manual rollback only, never run by CI (ALY-218 D-04).
-- Restores the Supabase default posture for anon and authenticated (ALL on public tables, sequences and
-- functions, and the matching default privileges). This re-exposes the tables to the Data API; use only to
-- recover from an outage, then fix forward. Row level security on public.skill_slug_aliases is left enabled.
DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('GRANT ALL ON ALL TABLES IN SCHEMA public TO %I', r);
      EXECUTE format('GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO %I', r);
      EXECUTE format('GRANT ALL ON ALL FUNCTIONS IN SCHEMA public TO %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO %I', r);
    END IF;
  END LOOP;
END
$$;
