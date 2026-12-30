-- TEMA-2217 rollback is intentionally non-destructive and fail-closed.
-- Integrity/revocation/risk evidence is audit-relevant and must be removed only by a separately reviewed,
-- explicitly authorized retention migration; never run this as part of HML/PROD rollout recovery.
BEGIN;
DO $$
BEGIN
  RAISE EXCEPTION 'TEMA-2217 rollback requires an explicit retention migration';
END;
$$;
COMMIT;
