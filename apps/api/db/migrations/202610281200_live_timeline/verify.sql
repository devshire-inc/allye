-- 202610281200_live_timeline: runs after the folder's pre file, inside a rolled-back transaction.
-- Must RAISE on failure. Catalog reads only (AC-13): new columns with type, nullability and default, the new table,
-- its key, index, foreign keys with their actions, RLS on with no policy, no privilege for anon/authenticated (when the
-- role exists), every new CHECK by name and validated, and the widened kind CHECK still holding every old value plus task.
DO $$
DECLARE
  leftover text;
BEGIN
  IF to_regclass('public.agent_run_specs') IS NULL THEN
    RAISE EXCEPTION 'live_timeline verify: public.agent_run_specs is missing';
  END IF;

  SELECT string_agg(expected.tbl || '.' || expected.col, ', ') INTO leftover
    FROM (VALUES
                 ('agent_subagents', 'description', 'character varying', 'YES'),
                 ('agent_subagents', 'summary', 'character varying', 'YES'),
                 ('agent_subagents', 'attempt', 'integer', 'YES'),
                 ('agent_subagents', 'next_step', 'character varying', 'YES'),
                 ('agent_subagents', 'checks_ok', 'integer', 'YES'),
                 ('agent_subagents', 'checks_run', 'integer', 'YES'),
                 ('agent_subagents', 'find_critical', 'integer', 'YES'),
                 ('agent_subagents', 'find_high', 'integer', 'YES'),
                 ('agent_subagents', 'find_medium', 'integer', 'YES'),
                 ('agent_subagents', 'find_low', 'integer', 'YES'),
                 ('agent_subagents', 'find_info', 'integer', 'YES'),
                 ('agent_subagents', 'gate', 'character varying', 'YES'),
                 ('user_settings', 'detailed_live', 'boolean', 'NO'),
                 ('agent_run_specs', 'run_id', 'text', 'NO'),
                 ('agent_run_specs', 'spec_id', 'text', 'NO'),
                 ('agent_run_specs', 'first_seen_at', 'timestamp without time zone', 'NO'),
                 ('agent_run_specs', 'last_seen_at', 'timestamp without time zone', 'NO')) AS expected(tbl, col, typ, nullable)
   WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c
                      WHERE c.table_schema = 'public' AND c.table_name = expected.tbl AND c.column_name = expected.col
                        AND c.data_type = expected.typ AND c.is_nullable = expected.nullable);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'live_timeline verify: missing or mistyped columns: %', leftover;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'user_settings' AND column_name = 'detailed_live'
                    AND column_default = 'true') THEN
    RAISE EXCEPTION 'live_timeline verify: user_settings.detailed_live must default to true';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'agent_subagents' AND column_name = 'summary'
                    AND character_maximum_length = 140)
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public' AND table_name = 'agent_subagents' AND column_name = 'description'
                       AND character_maximum_length = 140) THEN
    RAISE EXCEPTION 'live_timeline verify: description and summary must be VARCHAR(140)';
  END IF;

  -- named CHECKs, validated, on their table
  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES
                 ('agent_run_events', 'agent_run_events_kind_check'),
                 ('agent_subagents', 'agent_subagents_attempt_check'),
                 ('agent_subagents', 'agent_subagents_next_step_check'),
                 ('agent_subagents', 'agent_subagents_checks_check'),
                 ('agent_subagents', 'agent_subagents_findings_check'),
                 ('agent_subagents', 'agent_subagents_gate_check')) AS expected(tbl, name)
   WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c
                      WHERE c.conrelid = format('public.%I', expected.tbl)::regclass
                        AND c.conname = expected.name AND c.contype = 'c' AND c.convalidated);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'live_timeline verify: missing or not validated CHECK constraints: %', leftover;
  END IF;

  -- a CHECK that exists by name but was emptied or weakened: its definition must still hold every expected fragment
  SELECT string_agg(DISTINCT expected.name, ', ') INTO leftover
    FROM (VALUES
                 ('agent_run_events', 'agent_run_events_kind_check', 'state'),
                 ('agent_run_events', 'agent_run_events_kind_check', 'sub_start'),
                 ('agent_run_events', 'agent_run_events_kind_check', 'sub_stop'),
                 ('agent_run_events', 'agent_run_events_kind_check', 'bind'),
                 ('agent_run_events', 'agent_run_events_kind_check', 'gates'),
                 ('agent_run_events', 'agent_run_events_kind_check', 'task'),
                 ('agent_subagents', 'agent_subagents_attempt_check', 'attempt <= 2'),
                 ('agent_subagents', 'agent_subagents_next_step_check', 'reviewers'),
                 ('agent_subagents', 'agent_subagents_next_step_check', 'pilot_correction'),
                 ('agent_subagents', 'agent_subagents_next_step_check', 'mothership'),
                 ('agent_subagents', 'agent_subagents_next_step_check', 'watcher'),
                 ('agent_subagents', 'agent_subagents_next_step_check', 'done'),
                 ('agent_subagents', 'agent_subagents_checks_check', 'checks_ok'),
                 ('agent_subagents', 'agent_subagents_checks_check', 'checks_run'),
                 ('agent_subagents', 'agent_subagents_checks_check', '99'),
                 ('agent_subagents', 'agent_subagents_findings_check', 'find_critical'),
                 ('agent_subagents', 'agent_subagents_findings_check', 'find_high'),
                 ('agent_subagents', 'agent_subagents_findings_check', 'find_medium'),
                 ('agent_subagents', 'agent_subagents_findings_check', 'find_low'),
                 ('agent_subagents', 'agent_subagents_findings_check', 'find_info'),
                 ('agent_subagents', 'agent_subagents_findings_check', '99'),
                 ('agent_subagents', 'agent_subagents_gate_check', 'SHIELD_CLEAR'),
                 ('agent_subagents', 'agent_subagents_gate_check', 'WATCHER_APPROVED')) AS expected(tbl, name, fragment)
   WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c
                      WHERE c.conrelid = format('public.%I', expected.tbl)::regclass
                        AND c.conname = expected.name AND c.contype = 'c'
                        AND strpos(pg_get_constraintdef(c.oid), expected.fragment) > 0);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'live_timeline verify: CHECK constraints emptied or weakened: %', leftover;
  END IF;

  -- primary key and index of agent_run_specs
  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES ('agent_run_specs_pkey', true), ('agent_run_specs_spec_id_idx', false)) AS expected(name, is_unique)
   WHERE NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
                      WHERE i.indrelid = 'public.agent_run_specs'::regclass AND ic.relname = expected.name
                        AND i.indisvalid AND (i.indisunique OR NOT expected.is_unique));
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'live_timeline verify: missing or invalid indexes: %', leftover;
  END IF;

  -- foreign keys with their ON DELETE action (c = cascade)
  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES ('agent_run_specs_run_id_fkey', 'c'), ('agent_run_specs_spec_id_fkey', 'c')) AS expected(name, action)
   WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c
                      WHERE c.conrelid = 'public.agent_run_specs'::regclass AND c.conname = expected.name
                        AND c.contype = 'f' AND c.convalidated AND c.confdeltype = expected.action);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'live_timeline verify: foreign keys missing, not validated or with the wrong ON DELETE action: %', leftover;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.agent_run_specs'::regclass AND relrowsecurity) THEN
    RAISE EXCEPTION 'live_timeline verify: RLS is not enabled on agent_run_specs';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'agent_run_specs') THEN
    RAISE EXCEPTION 'live_timeline verify: agent_run_specs must have no policy';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles r
              WHERE r.rolname IN ('anon', 'authenticated')
                AND (has_table_privilege(r.oid, 'public.agent_run_specs', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
                     OR has_any_column_privilege(r.oid, 'public.agent_run_specs', 'SELECT, INSERT, UPDATE, REFERENCES'))) THEN
    RAISE EXCEPTION 'live_timeline verify: PostgREST roles still hold privileges on agent_run_specs';
  END IF;
END
$$;
