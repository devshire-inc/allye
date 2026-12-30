-- 202610241200_drop_backup_and_archived_tables: runs after the post phase of this folder, inside a
-- rolled-back transaction. Must RAISE on failure. ALY-218 AC-01, AC-02.
-- The ledger row of 00_drop.post.sql tells the applied state from the rolled-back one (down.sql only
-- prints a notice, it cannot restore the data).
DO $$
DECLARE
  migration constant text := '202610241200_drop_backup_and_archived_tables';
  dropped boolean := false;
  leftover text;
BEGIN
  IF to_regclass('allye_ops.schema_migrations') IS NOT NULL THEN
    SELECT EXISTS (SELECT 1 FROM allye_ops.schema_migrations
                    WHERE migration_id = migration AND file_name = '00_drop.post.sql')
      INTO dropped;
  END IF;
  IF NOT dropped THEN
    RETURN;
  END IF;

  SELECT string_agg(t, ', ') INTO leftover
    FROM unnest(ARRAY[
      'public.backup_memories_pre_memory_v2_20260702',
      'public.backup_memory_relations_pre_memory_v2_20260702',
      'public.memories_backfill_backup_20260702'
    ]) AS t
   WHERE to_regclass(t) IS NOT NULL;
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'drop_backup_and_archived_tables verify: backup tables still exist: %', leftover;
  END IF;

  SELECT string_agg(c.relname, ', ') INTO leftover
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'allye_ops' AND c.relkind IN ('r', 'p') AND c.relname LIKE 'archived\_%';
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'drop_backup_and_archived_tables verify: archived tables still exist: %', leftover;
  END IF;
END
$$;
