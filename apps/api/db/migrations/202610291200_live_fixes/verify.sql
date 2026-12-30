-- 202610291200_live_fixes: runs after the folder's pre file, inside a rolled-back transaction.
-- Must RAISE on failure. Catalog reads only: the new columns with type, nullability and default, the widened unique index
-- (the old one gone once the post file ran), and every new CHECK by name, validated and with the fragments of its definition.
DO $$
DECLARE
  migration constant text := '202610291200_live_fixes';
  leftover text;
  dropped boolean;
  old_key boolean;
BEGIN
  SELECT string_agg(expected.tbl || '.' || expected.col, ', ') INTO leftover
    FROM (VALUES
                 ('agent_subagents', 'segment', 'integer', 'NO'),
                 ('agent_subagents', 'activity', 'jsonb', 'YES'),
                 ('agent_subagents', 'phase', 'text', 'YES'),
                 ('agent_runs', 'activity', 'jsonb', 'YES'),
                 ('agent_runs', 'label', 'text', 'YES'),
                 ('agent_runs', 'label_source', 'text', 'YES'),
                 ('agent_runs', 'cwd_base', 'text', 'YES'),
                 ('agent_runs', 'state_flips', 'integer', 'NO'),
                 ('agent_runs', 'pr_number', 'integer', 'YES')) AS expected(tbl, col, typ, nullable)
   WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c
                      WHERE c.table_schema = 'public' AND c.table_name = expected.tbl AND c.column_name = expected.col
                        AND c.data_type = expected.typ AND c.is_nullable = expected.nullable);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'live_fixes verify: missing or mistyped columns: %', leftover;
  END IF;

  SELECT string_agg(expected.tbl || '.' || expected.col, ', ') INTO leftover
    FROM (VALUES ('agent_subagents', 'segment'), ('agent_runs', 'state_flips')) AS expected(tbl, col)
   WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c
                      WHERE c.table_schema = 'public' AND c.table_name = expected.tbl AND c.column_name = expected.col
                        AND c.column_default = '0');
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'live_fixes verify: columns that must default to 0: %', leftover;
  END IF;

  -- unique indexes: the widened key always exists and is valid. The old (run_id, client_agent_id) key is expected while only the
  -- pre file ran and gone once 10_drop_old_subagent_key.post.sql was applied (the ledger row tells the two states apart; a
  -- database built by prisma db push has no ledger and no old key, so it is not asserted there).
  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES ('agent_subagents_run_id_client_agent_id_segment_key')) AS expected(name)
   WHERE NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
                      WHERE i.indrelid = 'public.agent_subagents'::regclass AND ic.relname = expected.name
                        AND i.indisvalid AND i.indisunique);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'live_fixes verify: missing or invalid unique indexes: %', leftover;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes
                  WHERE schemaname = 'public' AND tablename = 'agent_subagents'
                    AND indexname = 'agent_subagents_run_id_client_agent_id_segment_key'
                    AND strpos(indexdef, '(run_id, client_agent_id, segment)') > 0) THEN
    RAISE EXCEPTION 'live_fixes verify: the segment key must cover (run_id, client_agent_id, segment)';
  END IF;
  IF to_regclass('allye_ops.schema_migrations') IS NOT NULL THEN
    dropped := EXISTS (SELECT 1 FROM allye_ops.schema_migrations
                        WHERE migration_id = migration AND file_name = '10_drop_old_subagent_key.post.sql');
    old_key := to_regclass('public.agent_subagents_run_id_client_agent_id_key') IS NOT NULL;
    IF dropped AND old_key THEN
      RAISE EXCEPTION 'live_fixes verify: the old unique index agent_subagents_run_id_client_agent_id_key must be gone after the post file';
    END IF;
  END IF;

  -- named CHECKs, validated, on their table
  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES
                 ('agent_subagents', 'agent_subagents_segment_check'),
                 ('agent_subagents', 'agent_subagents_phase_check'),
                 ('agent_runs', 'agent_runs_label_check'),
                 ('agent_runs', 'agent_runs_label_source_check'),
                 ('agent_runs', 'agent_runs_cwd_base_check'),
                 ('agent_runs', 'agent_runs_state_flips_check'),
                 ('agent_runs', 'agent_runs_pr_number_check')) AS expected(tbl, name)
   WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c
                      WHERE c.conrelid = format('public.%I', expected.tbl)::regclass
                        AND c.conname = expected.name AND c.contype = 'c' AND c.convalidated);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'live_fixes verify: missing or not validated CHECK constraints: %', leftover;
  END IF;

  -- a CHECK that exists by name but was emptied or weakened: its definition must still hold every expected fragment
  SELECT string_agg(DISTINCT expected.name, ', ') INTO leftover
    FROM (VALUES
                 ('agent_subagents', 'agent_subagents_segment_check', 'segment'),
                 ('agent_subagents', 'agent_subagents_segment_check', '7'),
                 ('agent_subagents', 'agent_subagents_phase_check', 'stage'),
                 ('agent_subagents', 'agent_subagents_phase_check', 'publish'),
                 ('agent_runs', 'agent_runs_label_check', 'char_length'),
                 ('agent_runs', 'agent_runs_label_check', '60'),
                 ('agent_runs', 'agent_runs_label_source_check', 'explicit'),
                 ('agent_runs', 'agent_runs_label_source_check', 'ai'),
                 ('agent_runs', 'agent_runs_cwd_base_check', 'char_length'),
                 ('agent_runs', 'agent_runs_cwd_base_check', '100'),
                 ('agent_runs', 'agent_runs_state_flips_check', 'state_flips'),
                 ('agent_runs', 'agent_runs_state_flips_check', '0'),
                 ('agent_runs', 'agent_runs_pr_number_check', '9999999')) AS expected(tbl, name, fragment)
   WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c
                      WHERE c.conrelid = format('public.%I', expected.tbl)::regclass
                        AND c.conname = expected.name AND c.contype = 'c'
                        AND strpos(pg_get_constraintdef(c.oid), expected.fragment) > 0);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'live_fixes verify: CHECK constraints emptied or weakened: %', leftover;
  END IF;
END
$$;
