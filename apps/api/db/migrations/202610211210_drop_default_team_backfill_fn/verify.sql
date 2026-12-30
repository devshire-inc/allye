-- 202610211210_drop_default_team_backfill_fn: runs after the folder's file, inside a rolled-back
-- transaction. Must RAISE on failure. ALY-173 AC-04, AC-06.
-- After the drop: backfill_default_team_from_core_doc() is gone (explicit signature, any schema), no
-- pg_cron job names it and no function mentions it (the user_tenant_settings.source CHECK is not
-- touched by this folder and not asserted here: a database built by prisma db push does not have it).
-- After down.sql the function must exist again; the
-- ledger row of 00_drop_fn.post.sql (recorded by the runner before this file runs, deleted by rollback)
-- tells the two states apart.
DO $$
DECLARE
  migration constant text := '202610211210_drop_default_team_backfill_fn';
  dropped boolean := false;
  leftover text;
  jobs bigint := 0;
BEGIN
  IF to_regclass('allye_ops.schema_migrations') IS NOT NULL THEN
    SELECT EXISTS (SELECT 1 FROM allye_ops.schema_migrations
                    WHERE migration_id = migration AND file_name = '00_drop_fn.post.sql')
      INTO dropped;
  END IF;

  IF dropped THEN
    SELECT string_agg(p.oid::regprocedure::text, ', ') INTO leftover
      FROM pg_proc p
     WHERE p.proname = 'backfill_default_team_from_core_doc';
    IF leftover IS NOT NULL THEN
      RAISE EXCEPTION 'drop_default_team_backfill_fn verify: function still exists: %', leftover;
    END IF;

    SELECT string_agg(p.oid::regprocedure::text, ', ') INTO leftover
      FROM pg_proc p
     WHERE p.prosrc ILIKE '%backfill_default_team_from_core_doc%';
    IF leftover IS NOT NULL THEN
      RAISE EXCEPTION 'drop_default_team_backfill_fn verify: function(s) still mention the dropped function: %', leftover;
    END IF;

    IF to_regclass('cron.job') IS NOT NULL THEN
      EXECUTE 'SELECT count(*) FROM cron.job WHERE command ILIKE ''%backfill_default_team_from_core_doc%'''
        INTO jobs;
      IF jobs > 0 THEN
        RAISE EXCEPTION 'drop_default_team_backfill_fn verify: % pg_cron job(s) still call the dropped function', jobs;
      END IF;
    END IF;
  ELSIF to_regprocedure('public.backfill_default_team_from_core_doc()') IS NULL THEN
    RAISE NOTICE 'drop_default_team_backfill_fn verify: not applied and the function does not exist (database built from the new schema)';
  END IF;
END
$$;
