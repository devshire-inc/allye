-- 202610211210_drop_default_team_backfill_fn: phase post (after the new build answers /health).
-- allye:lock-timeout=5s
-- allye:statement-timeout=1min
--
-- ALY-173 (BR-04, D-04, AC-04, AC-05): drop public.backfill_default_team_from_core_doc(), the one-off
-- function of 202610041200_team_follows_project/10_default_team_backfill_fn.sql that copied the core doc
-- allye_mcp_active_team into user_tenant_settings. It reads public.user_core_documents, which
-- 202610211200_archive_drop_core_documents drops, so it is dead code. Its own migration (D-04) so it can be
-- reverted independently (down.sql).
--
-- Kept: public.try_jsonb(text) (a generic helper, other objects may use it) and the
-- user_tenant_settings.source CHECK ('user', 'core_doc'), which is unchanged (BR-04).
--
-- Before the drop the file refuses, naming the dependent, when
--   - a pg_cron job calls the function (cron.job, only when pg_cron is installed),
--   - another function or procedure mentions it in its source (pg_proc), or
--   - any object depends on it in pg_depend (a view, trigger, default, ...).
-- The drop itself has no CASCADE and an explicit signature. Idempotent: DROP FUNCTION IF EXISTS.

DO $$
DECLARE
  fn regprocedure := to_regprocedure('public.backfill_default_team_from_core_doc()');
  jobs bigint := 0;
  callers text;
  dependants text;
BEGIN
  IF fn IS NULL THEN
    RAISE NOTICE 'drop_default_team_backfill_fn: public.backfill_default_team_from_core_doc() does not exist, nothing to drop';
    RETURN;
  END IF;

  -- Separate IF: the cron schema is referenced only when it exists.
  IF to_regclass('cron.job') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM cron.job WHERE command ILIKE ''%backfill_default_team_from_core_doc%'''
      INTO jobs;
    IF jobs > 0 THEN
      RAISE EXCEPTION 'drop_default_team_backfill_fn refused: % pg_cron job(s) call backfill_default_team_from_core_doc(); unschedule them first', jobs;
    END IF;
  END IF;

  SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY p.oid::regprocedure::text) INTO callers
    FROM pg_proc p
   WHERE p.oid <> fn::oid
     AND p.prosrc ILIKE '%backfill_default_team_from_core_doc%';
  IF callers IS NOT NULL THEN
    RAISE EXCEPTION 'drop_default_team_backfill_fn refused: other function(s) mention backfill_default_team_from_core_doc(): %', callers;
  END IF;

  SELECT string_agg(DISTINCT pg_describe_object(d.classid, d.objid, d.objsubid), ', ') INTO dependants
    FROM pg_depend d
   WHERE d.refclassid = 'pg_proc'::regclass
     AND d.refobjid = fn::oid
     AND d.deptype = 'n';
  IF dependants IS NOT NULL THEN
    RAISE EXCEPTION 'drop_default_team_backfill_fn refused: objects depend on backfill_default_team_from_core_doc(): %', dependants;
  END IF;
END
$$;

DROP FUNCTION IF EXISTS public.backfill_default_team_from_core_doc();
