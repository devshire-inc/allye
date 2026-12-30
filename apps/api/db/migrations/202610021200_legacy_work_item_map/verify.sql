-- 202610021200_legacy_work_item_map: runs after the pre phase inside a rolled-back transaction.
DO $$
DECLARE
  missing text;
BEGIN
  SELECT string_agg(t, ', ') INTO missing
    FROM unnest(ARRAY['legacy_work_item_map', 'legacy_migration_runs']) AS t
   WHERE to_regclass('allye_ops.' || t) IS NULL;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'legacy_work_item_map verify: missing tables: %', missing;
  END IF;

  SELECT string_agg(c, ', ') INTO missing
    FROM unnest(ARRAY['work_item_id','legacy_key','tenant_id','team_id','target_type','target_id','target_key',
                      'skip_reason','run_id','migrated_at','content_hash','snapshot']) AS c
   WHERE NOT EXISTS (
     SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'allye_ops' AND table_name = 'legacy_work_item_map' AND column_name = c);
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'legacy_work_item_map verify: missing columns: %', missing;
  END IF;

  IF to_regclass('allye_ops.legacy_work_item_map_tenant_key_idx') IS NULL THEN
    RAISE EXCEPTION 'legacy_work_item_map verify: missing index legacy_work_item_map_tenant_key_idx';
  END IF;
END
$$;
