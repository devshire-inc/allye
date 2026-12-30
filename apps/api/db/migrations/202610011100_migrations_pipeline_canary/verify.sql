DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM allye_ops.schema_migrations
     WHERE migration_id = '202610011100_migrations_pipeline_canary' AND file_name = '00_noop.sql'
  ) THEN
    RAISE EXCEPTION 'canary 00_noop.sql is not recorded in allye_ops.schema_migrations';
  END IF;
END
$$;
