BEGIN;
-- Serialize against every live OAuth mutation before checking retained state.
SELECT pg_advisory_xact_lock(2292, 1);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM oauth_grants)
    OR EXISTS (SELECT 1 FROM audit_logs WHERE entity='oauth_grant')
    OR EXISTS (SELECT 1 FROM oauth_provider_artifacts WHERE expires_at IS NULL OR expires_at > clock_timestamp() AT TIME ZONE 'UTC') THEN
    RAISE EXCEPTION 'OAuth history or useful provider state prevents rollback';
  END IF;
END;
$$;
DROP TABLE oauth_provider_artifacts;
DROP TABLE oauth_grants;
COMMIT;
