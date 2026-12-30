-- 202610082139_skill_distribution_runtime_version / verify.sql: must RAISE on failure.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'skill_distributions'
                    AND column_name = 'runtime_version' AND data_type = 'character varying'
                    AND character_maximum_length = 20 AND is_nullable = 'YES'
                    AND column_default IS NULL) THEN
    RAISE EXCEPTION 'skill_distribution_runtime_version verify failed: skill_distributions.runtime_version must be nullable varchar(20) without default';
  END IF;
END
$$;
