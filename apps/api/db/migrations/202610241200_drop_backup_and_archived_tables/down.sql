-- 202610241200_drop_backup_and_archived_tables: manual rollback only, never run by CI (ALY-218 D-04).
-- The dropped tables held copies of data that lives elsewhere (memory v2 backups of 2026-07-02, the
-- ALY-173 / ALY-62 archives); their contents cannot be restored from SQL. Restore from a Supabase PITR
-- or a pre_deploy_backup dump if ever needed. This file only records that fact.
DO $$
BEGIN
  RAISE NOTICE 'drop_backup_and_archived_tables down: nothing to restore; the dropped tables cannot be recreated from SQL (use PITR or a backup dump)';
END
$$;
