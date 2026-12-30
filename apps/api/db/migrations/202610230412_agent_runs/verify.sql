-- 202610230412_agent_runs: runs after the folder's pre file, inside a rolled-back transaction.
-- Must RAISE on failure. Catalog reads only (NFR-03, AC-15): every CHECK by name, RLS on with no policy, no
-- privilege for anon/authenticated (when the role exists), columns, indexes and foreign keys with their actions.
DO $$
DECLARE
  leftover text;
BEGIN
  IF to_regclass('public.agent_runs') IS NULL OR to_regclass('public.agent_subagents') IS NULL
     OR to_regclass('public.agent_run_events') IS NULL THEN
    RAISE EXCEPTION 'agent_runs verify: public.agent_runs, agent_subagents or agent_run_events is missing';
  END IF;

  -- named CHECKs, validated, on their table (D-01)
  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES
                 ('agent_runs', 'agent_runs_agent_kind_check'),
                 ('agent_runs', 'agent_runs_client_session_hash_check'),
                 ('agent_runs', 'agent_runs_short_id_check'),
                 ('agent_runs', 'agent_runs_role_check'),
                 ('agent_runs', 'agent_runs_bridge_mode_check'),
                 ('agent_runs', 'agent_runs_state_check'),
                 ('agent_runs', 'agent_runs_end_reason_check'),
                 ('agent_runs', 'agent_runs_current_tool_check'),
                 ('agent_runs', 'agent_runs_note_code_check'),
                 ('agent_runs', 'agent_runs_binding_source_check'),
                 ('agent_runs', 'agent_runs_gates_check'),
                 ('agent_runs', 'agent_runs_project_id_check'),
                 ('agent_runs', 'agent_runs_team_id_check'),
                 ('agent_runs', 'agent_runs_last_seq_check'),
                 ('agent_runs', 'agent_runs_event_window_count_check'),
                 ('agent_subagents', 'agent_subagents_client_agent_id_check'),
                 ('agent_subagents', 'agent_subagents_agent_type_check'),
                 ('agent_subagents', 'agent_subagents_task_id_check'),
                 ('agent_subagents', 'agent_subagents_role_check'),
                 ('agent_subagents', 'agent_subagents_state_check'),
                 ('agent_subagents', 'agent_subagents_outcome_check'),
                 ('agent_subagents', 'agent_subagents_outcome_code_check'),
                 ('agent_subagents', 'agent_subagents_last_tool_check'),
                 ('agent_run_events', 'agent_run_events_kind_check'),
                 ('agent_run_events', 'agent_run_events_payload_check')) AS expected(tbl, name)
   WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c
                      WHERE c.conrelid = format('public.%I', expected.tbl)::regclass
                        AND c.conname = expected.name AND c.contype = 'c' AND c.convalidated);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'agent_runs verify: missing or not validated CHECK constraints: %', leftover;
  END IF;

  -- a CHECK that exists by name but was emptied or weakened: its definition must still hold every expected
  -- vocabulary value, pattern or bound (fragments of pg_get_constraintdef, so a dropped value is caught)
  SELECT string_agg(DISTINCT expected.name, ', ') INTO leftover
    FROM (VALUES
                 ('agent_runs', 'agent_runs_agent_kind_check', 'claude-code'),
                 ('agent_runs', 'agent_runs_agent_kind_check', 'codex'),
                 ('agent_runs', 'agent_runs_agent_kind_check', 'opencode'),
                 ('agent_runs', 'agent_runs_agent_kind_check', 'pi'),
                 ('agent_runs', 'agent_runs_agent_kind_check', 'omp'),
                 ('agent_runs', 'agent_runs_client_session_hash_check', '^[0-9a-f]{64}$'),
                 ('agent_runs', 'agent_runs_short_id_check', '^[0-9a-f]{4,8}$'),
                 ('agent_runs', 'agent_runs_role_check', 'bridge'),
                 ('agent_runs', 'agent_runs_role_check', 'session'),
                 ('agent_runs', 'agent_runs_bridge_mode_check', 'launch'),
                 ('agent_runs', 'agent_runs_bridge_mode_check', 'mission'),
                 ('agent_runs', 'agent_runs_bridge_mode_check', 'blueprint'),
                 ('agent_runs', 'agent_runs_bridge_mode_check', 'dispatch'),
                 ('agent_runs', 'agent_runs_bridge_mode_check', 'repair'),
                 ('agent_runs', 'agent_runs_bridge_mode_check', 'optimize'),
                 ('agent_runs', 'agent_runs_bridge_mode_check', 'shield'),
                 ('agent_runs', 'agent_runs_bridge_mode_check', 'inspect'),
                 ('agent_runs', 'agent_runs_bridge_mode_check', 'survey'),
                 ('agent_runs', 'agent_runs_state_check', 'started'),
                 ('agent_runs', 'agent_runs_state_check', 'working'),
                 ('agent_runs', 'agent_runs_state_check', 'waiting_input'),
                 ('agent_runs', 'agent_runs_state_check', 'idle'),
                 ('agent_runs', 'agent_runs_state_check', 'error'),
                 ('agent_runs', 'agent_runs_state_check', 'ended'),
                 ('agent_runs', 'agent_runs_end_reason_check', 'clear'),
                 ('agent_runs', 'agent_runs_end_reason_check', 'resume'),
                 ('agent_runs', 'agent_runs_end_reason_check', 'logout'),
                 ('agent_runs', 'agent_runs_end_reason_check', 'prompt_input_exit'),
                 ('agent_runs', 'agent_runs_end_reason_check', 'live_off'),
                 ('agent_runs', 'agent_runs_end_reason_check', 'other'),
                 ('agent_runs', 'agent_runs_end_reason_check', 'expired'),
                 ('agent_runs', 'agent_runs_end_reason_check', 'revoked'),
                 ('agent_runs', 'agent_runs_end_reason_check', 'superseded'),
                 ('agent_runs', 'agent_runs_current_tool_check', 'allye:[a-z_]{1,40}'),
                 ('agent_runs', 'agent_runs_current_tool_check', '[A-Za-z][A-Za-z0-9_]{0,31}'),
                 ('agent_runs', 'agent_runs_note_code_check', '[a-z][a-z_]{0,47}'),
                 ('agent_runs', 'agent_runs_binding_source_check', 'skill'),
                 ('agent_runs', 'agent_runs_binding_source_check', 'mcp'),
                 ('agent_runs', 'agent_runs_binding_source_check', 'env'),
                 ('agent_runs', 'agent_runs_binding_source_check', 'branch'),
                 ('agent_runs', 'agent_runs_gates_check', 'SHIELD_CLEAR'),
                 ('agent_runs', 'agent_runs_gates_check', 'WATCHER_APPROVED'),
                 ('agent_runs', 'agent_runs_gates_check', 'MISSION_COMPLETE'),
                 ('agent_runs', 'agent_runs_gates_check', 'CI_PENDING'),
                 ('agent_runs', 'agent_runs_gates_check', 'jsonb_typeof'),
                 ('agent_runs', 'agent_runs_project_id_check', '^[A-Za-z0-9_-]{1,64}$'),
                 ('agent_runs', 'agent_runs_team_id_check', '^[A-Za-z0-9_-]{1,64}$'),
                 ('agent_runs', 'agent_runs_last_seq_check', '>= 0'),
                 ('agent_runs', 'agent_runs_event_window_count_check', '>= 0'),
                 ('agent_subagents', 'agent_subagents_client_agent_id_check', '[A-Za-z0-9_-]{1,64}'),
                 ('agent_subagents', 'agent_subagents_agent_type_check', '[A-Za-z0-9:_-]{1,64}'),
                 ('agent_subagents', 'agent_subagents_task_id_check', '^[A-Za-z0-9_-]{1,64}$'),
                 ('agent_subagents', 'agent_subagents_role_check', 'mothership'),
                 ('agent_subagents', 'agent_subagents_role_check', 'armorer'),
                 ('agent_subagents', 'agent_subagents_role_check', 'recon'),
                 ('agent_subagents', 'agent_subagents_role_check', 'architect'),
                 ('agent_subagents', 'agent_subagents_role_check', 'strategist'),
                 ('agent_subagents', 'agent_subagents_role_check', 'pilot'),
                 ('agent_subagents', 'agent_subagents_role_check', 'copilot'),
                 ('agent_subagents', 'agent_subagents_role_check', 'medic'),
                 ('agent_subagents', 'agent_subagents_role_check', 'shield'),
                 ('agent_subagents', 'agent_subagents_role_check', 'optimizer'),
                 ('agent_subagents', 'agent_subagents_role_check', 'watcher'),
                 ('agent_subagents', 'agent_subagents_role_check', 'navigator'),
                 ('agent_subagents', 'agent_subagents_role_check', 'dispatcher'),
                 ('agent_subagents', 'agent_subagents_state_check', 'running'),
                 ('agent_subagents', 'agent_subagents_state_check', 'ended'),
                 ('agent_subagents', 'agent_subagents_state_check', 'lost'),
                 ('agent_subagents', 'agent_subagents_outcome_check', 'pass'),
                 ('agent_subagents', 'agent_subagents_outcome_check', 'fail'),
                 ('agent_subagents', 'agent_subagents_outcome_check', 'blocked'),
                 ('agent_subagents', 'agent_subagents_outcome_check', 'unknown'),
                 ('agent_subagents', 'agent_subagents_outcome_code_check', '[a-z][a-z_]{0,47}'),
                 ('agent_subagents', 'agent_subagents_last_tool_check', 'allye:[a-z_]{1,40}'),
                 ('agent_subagents', 'agent_subagents_last_tool_check', '[A-Za-z][A-Za-z0-9_]{0,31}'),
                 ('agent_run_events', 'agent_run_events_kind_check', 'state'),
                 ('agent_run_events', 'agent_run_events_kind_check', 'sub_start'),
                 ('agent_run_events', 'agent_run_events_kind_check', 'sub_stop'),
                 ('agent_run_events', 'agent_run_events_kind_check', 'bind'),
                 ('agent_run_events', 'agent_run_events_kind_check', 'gates'),
                 ('agent_run_events', 'agent_run_events_payload_check', '2048'),
                 ('agent_run_events', 'agent_run_events_payload_check', 'object'),
                 ('agent_run_events', 'agent_run_events_payload_check', 'array'),
                 ('agent_run_events', 'agent_run_events_payload_check', 'jsonb_path_exists'),
                 ('agent_run_events', 'agent_run_events_payload_check', 'like_regex'),
                 ('agent_run_events', 'agent_run_events_payload_check', '65,')) AS expected(tbl, name, fragment)
   WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c
                      WHERE c.conrelid = format('public.%I', expected.tbl)::regclass
                        AND c.conname = expected.name AND c.contype = 'c'
                        AND strpos(pg_get_constraintdef(c.oid), expected.fragment) > 0);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'agent_runs verify: CHECK constraints emptied or weakened: %', leftover;
  END IF;

  -- RLS enabled and no policy on the three tables
  SELECT string_agg(t.name, ', ') INTO leftover
    FROM (VALUES ('agent_runs'), ('agent_subagents'), ('agent_run_events')) AS t(name)
   WHERE NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = format('public.%I', t.name)::regclass AND relrowsecurity);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'agent_runs verify: row level security is not enabled on: %', leftover;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
              AND tablename IN ('agent_runs', 'agent_subagents', 'agent_run_events')) THEN
    RAISE EXCEPTION 'agent_runs verify: agent_runs, agent_subagents and agent_run_events must have no policy';
  END IF;

  -- no table or column privilege for the PostgREST roles
  SELECT string_agg(r.rolname || ' on ' || t.name, ', ') INTO leftover
    FROM pg_roles r CROSS JOIN (VALUES ('agent_runs'), ('agent_subagents'), ('agent_run_events')) AS t(name)
   WHERE r.rolname IN ('anon', 'authenticated')
     AND (has_any_column_privilege(r.oid, format('public.%I', t.name)::regclass, 'SELECT, INSERT, UPDATE, REFERENCES')
          OR has_table_privilege(r.oid, format('public.%I', t.name)::regclass,
                                 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'));
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'agent_runs verify: PostgREST roles still hold privileges: %', leftover;
  END IF;

  -- columns, types and nullability (drift gate shape)
  SELECT string_agg(expected.tbl || '.' || expected.col, ', ') INTO leftover
    FROM (VALUES
                 ('agent_runs', 'id', 'text', 'NO'),
                 ('agent_runs', 'tenant_id', 'text', 'NO'),
                 ('agent_runs', 'user_id', 'text', 'NO'),
                 ('agent_runs', 'hook_credential_id', 'text', 'NO'),
                 ('agent_runs', 'agent_kind', 'character varying', 'NO'),
                 ('agent_runs', 'client_session_hash', 'character', 'NO'),
                 ('agent_runs', 'short_id', 'character varying', 'NO'),
                 ('agent_runs', 'role', 'character varying', 'YES'),
                 ('agent_runs', 'bridge_mode', 'character varying', 'YES'),
                 ('agent_runs', 'state', 'character varying', 'NO'),
                 ('agent_runs', 'state_since', 'timestamp without time zone', 'NO'),
                 ('agent_runs', 'started_at', 'timestamp without time zone', 'NO'),
                 ('agent_runs', 'last_event_at', 'timestamp without time zone', 'NO'),
                 ('agent_runs', 'received_at', 'timestamp without time zone', 'NO'),
                 ('agent_runs', 'ended_at', 'timestamp without time zone', 'YES'),
                 ('agent_runs', 'end_reason', 'character varying', 'YES'),
                 ('agent_runs', 'current_tool', 'character varying', 'YES'),
                 ('agent_runs', 'note_code', 'character varying', 'YES'),
                 ('agent_runs', 'project_id', 'text', 'YES'),
                 ('agent_runs', 'spec_id', 'text', 'YES'),
                 ('agent_runs', 'task_id', 'text', 'YES'),
                 ('agent_runs', 'team_id', 'text', 'YES'),
                 ('agent_runs', 'binding_source', 'character varying', 'YES'),
                 ('agent_runs', 'gates', 'jsonb', 'NO'),
                 ('agent_runs', 'last_seq', 'bigint', 'NO'),
                 ('agent_runs', 'event_window_started_at', 'timestamp without time zone', 'NO'),
                 ('agent_runs', 'event_window_count', 'integer', 'NO'),
                 ('agent_runs', 'created_at', 'timestamp without time zone', 'NO'),
                 ('agent_subagents', 'id', 'text', 'NO'),
                 ('agent_subagents', 'run_id', 'text', 'NO'),
                 ('agent_subagents', 'tenant_id', 'text', 'NO'),
                 ('agent_subagents', 'client_agent_id', 'character varying', 'NO'),
                 ('agent_subagents', 'agent_type', 'character varying', 'NO'),
                 ('agent_subagents', 'role', 'character varying', 'YES'),
                 ('agent_subagents', 'task_id', 'text', 'YES'),
                 ('agent_subagents', 'state', 'character varying', 'NO'),
                 ('agent_subagents', 'outcome', 'character varying', 'YES'),
                 ('agent_subagents', 'outcome_code', 'character varying', 'YES'),
                 ('agent_subagents', 'started_at', 'timestamp without time zone', 'NO'),
                 ('agent_subagents', 'ended_at', 'timestamp without time zone', 'YES'),
                 ('agent_subagents', 'last_tool', 'character varying', 'YES'),
                 ('agent_subagents', 'last_event_at', 'timestamp without time zone', 'NO'),
                 ('agent_run_events', 'id', 'text', 'NO'),
                 ('agent_run_events', 'tenant_id', 'text', 'NO'),
                 ('agent_run_events', 'user_id', 'text', 'NO'),
                 ('agent_run_events', 'run_id', 'text', 'NO'),
                 ('agent_run_events', 'kind', 'character varying', 'NO'),
                 ('agent_run_events', 'payload', 'jsonb', 'NO'),
                 ('agent_run_events', 'occurred_at', 'timestamp without time zone', 'NO'),
                 ('agent_run_events', 'received_at', 'timestamp without time zone', 'NO')) AS expected(tbl, col, typ, nullable)
   WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c
                      WHERE c.table_schema = 'public' AND c.table_name = expected.tbl
                        AND c.column_name = expected.col AND c.data_type = expected.typ
                        AND c.is_nullable = expected.nullable);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'agent_runs verify: missing or mistyped columns: %', leftover;
  END IF;

  -- indexes exist and are valid (unique where Prisma declares @@unique)
  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES
                 ('agent_runs', 'agent_runs_tenant_id_user_id_ended_at_idx', false),
                 ('agent_runs', 'agent_runs_state_received_at_idx', false),
                 ('agent_runs', 'agent_runs_spec_id_idx', false),
                 ('agent_runs', 'agent_runs_tenant_id_user_id_agent_kind_client_session_hash_key', true),
                 ('agent_subagents', 'agent_subagents_run_id_client_agent_id_key', true),
                 ('agent_run_events', 'agent_run_events_user_id_received_at_idx', false),
                 ('agent_run_events', 'agent_run_events_tenant_id_user_id_received_at_idx', false),
                 ('agent_run_events', 'agent_run_events_run_id_received_at_idx', false)) AS expected(tbl, name, uniq)
   WHERE NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
                      WHERE c.relname = expected.name AND i.indrelid = format('public.%I', expected.tbl)::regclass
                        AND i.indisvalid AND i.indisunique = expected.uniq);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'agent_runs verify: missing or invalid indexes: %', leftover;
  END IF;

  -- foreign keys: validated, to the expected table, with the expected ON DELETE action (r restrict, n set null, c cascade)
  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES
                 ('agent_runs', 'agent_runs_user_id_fkey', 'users', 'r'),
                 ('agent_runs', 'agent_runs_tenant_id_fkey', 'tenants', 'r'),
                 ('agent_runs', 'agent_runs_hook_credential_id_fkey', 'hook_credentials', 'r'),
                 ('agent_runs', 'agent_runs_spec_id_fkey', 'specs', 'n'),
                 ('agent_runs', 'agent_runs_task_id_fkey', 'tasks', 'n'),
                 ('agent_subagents', 'agent_subagents_run_id_fkey', 'agent_runs', 'c'),
                 ('agent_run_events', 'agent_run_events_run_id_fkey', 'agent_runs', 'c')) AS expected(tbl, name, target, action)
   WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c
                      WHERE c.conrelid = format('public.%I', expected.tbl)::regclass AND c.conname = expected.name
                        AND c.contype = 'f' AND c.confrelid = format('public.%I', expected.target)::regclass
                        AND c.confdeltype = expected.action::"char" AND c.convalidated);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'agent_runs verify: foreign keys missing, not validated or with the wrong ON DELETE action: %', leftover;
  END IF;
END
$$;
