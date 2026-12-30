-- 202610301200_live_requests: runs after the folder's pre file, inside a rolled-back transaction.
-- Must RAISE on failure. Catalog reads for the shape (tables, columns, indexes, CHECKs, RLS, trigger and function posture),
-- then a behaviour probe of the audit protection inside this rolled-back transaction (no row survives).
DO $$
DECLARE
  leftover text;
  def text;
  probe_run constant text := 'live-requests-verify-run';
BEGIN
  SELECT string_agg(expected.tbl || '.' || expected.col, ', ') INTO leftover
    FROM (VALUES
                 ('live_requests', 'id', 'text', 'NO'),
                 ('live_requests', 'tenant_id', 'text', 'NO'),
                 ('live_requests', 'run_id', 'text', 'NO'),
                 ('live_requests', 'user_id', 'text', 'NO'),
                 ('live_requests', 'credential_id', 'text', 'NO'),
                 ('live_requests', 'kind', 'character varying', 'NO'),
                 ('live_requests', 'tu', 'character varying', 'YES'),
                 ('live_requests', 'h', 'character', 'YES'),
                 ('live_requests', 'hash', 'character', 'NO'),
                 ('live_requests', 'risk', 'character varying', 'NO'),
                 ('live_requests', 'tool', 'character varying', 'NO'),
                 ('live_requests', 'phrase', 'text', 'YES'),
                 ('live_requests', 'questions', 'jsonb', 'YES'),
                 ('live_requests', 'state', 'character varying', 'NO'),
                 ('live_requests', 'answerable', 'boolean', 'NO'),
                 ('live_requests', 'decision', 'jsonb', 'YES'),
                 ('live_requests', 'nonce_failures', 'integer', 'NO'),
                 ('live_requests', 'expires_at', 'timestamp without time zone', 'NO'),
                 ('live_requests', 'created_at', 'timestamp without time zone', 'NO'),
                 ('live_requests', 'resolved_at', 'timestamp without time zone', 'YES'),
                 ('live_requests', 'delivered_at', 'timestamp without time zone', 'YES'),
                 ('live_requests', 'pushed_at', 'timestamp without time zone', 'YES'),
                 ('live_request_audit', 'id', 'text', 'NO'),
                 ('live_request_audit', 'tenant_id', 'text', 'NO'),
                 ('live_request_audit', 'request_id', 'text', 'NO'),
                 ('live_request_audit', 'run_id', 'text', 'NO'),
                 ('live_request_audit', 'seq', 'integer', 'NO'),
                 ('live_request_audit', 'event', 'character varying', 'NO'),
                 ('live_request_audit', 'actor_kind', 'character varying', 'NO'),
                 ('live_request_audit', 'actor_user_id', 'text', 'YES'),
                 ('live_request_audit', 'client_kind', 'character varying', 'YES'),
                 ('live_request_audit', 'device', 'character varying', 'YES'),
                 ('live_request_audit', 'latency_ms', 'integer', 'YES'),
                 ('live_request_audit', 'tool', 'character varying', 'NO'),
                 ('live_request_audit', 'risk', 'character varying', 'NO'),
                 ('live_request_audit', 'input_hash', 'character', 'NO'),
                 ('live_request_audit', 'phrase_hash', 'character', 'YES'),
                 ('live_request_audit', 'decision_summary', 'character varying', 'YES'),
                 ('live_request_audit', 'credential_id', 'text', 'YES'),
                 ('live_request_audit', 'at', 'timestamp without time zone', 'NO'),
                 ('live_push_subscriptions', 'id', 'text', 'NO'),
                 ('live_push_subscriptions', 'user_id', 'text', 'NO'),
                 ('live_push_subscriptions', 'endpoint', 'text', 'NO'),
                 ('live_push_subscriptions', 'keys', 'jsonb', 'NO'),
                 ('live_push_subscriptions', 'created_at', 'timestamp without time zone', 'NO'),
                 ('live_push_subscriptions', 'last_ok_at', 'timestamp without time zone', 'YES')) AS expected(tbl, col, typ, nullable)
   WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c
                      WHERE c.table_schema = 'public' AND c.table_name = expected.tbl AND c.column_name = expected.col
                        AND c.data_type = expected.typ AND c.is_nullable = expected.nullable);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'live_requests verify: missing or mistyped columns: %', leftover;
  END IF;

  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES
                 ('live_requests', 'live_requests_run_id_state_idx', false),
                 ('live_requests', 'live_requests_expires_at_idx', false),
                 ('live_requests', 'live_requests_stale_text_idx', false),
                 ('live_request_audit', 'live_request_audit_run_id_seq_key', true),
                 ('live_push_subscriptions', 'live_push_subscriptions_user_id_endpoint_key', true)) AS expected(tbl, name, uniq)
   WHERE NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
                      WHERE i.indrelid = format('public.%I', expected.tbl)::regclass AND ic.relname = expected.name
                        AND i.indisvalid AND i.indisunique = expected.uniq);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'live_requests verify: missing or invalid indexes: %', leftover;
  END IF;

  -- named CHECKs: present, validated, each with the fragments of its definition (an emptied CHECK fails)
  SELECT string_agg(DISTINCT expected.name, ', ') INTO leftover
    FROM (VALUES
                 ('live_requests', 'live_requests_kind_check', 'question'),
                 ('live_requests', 'live_requests_kind_check', 'permission'),
                 ('live_requests', 'live_requests_risk_check', 'high'),
                 ('live_requests', 'live_requests_state_check', 'pending'),
                 ('live_requests', 'live_requests_state_check', 'answered'),
                 ('live_requests', 'live_requests_state_check', 'delivered'),
                 ('live_requests', 'live_requests_state_check', 'undelivered'),
                 ('live_requests', 'live_requests_state_check', 'terminal'),
                 ('live_requests', 'live_requests_state_check', 'expired'),
                 ('live_requests', 'live_requests_hash_check', '64'),
                 ('live_requests', 'live_requests_h_check', '64'),
                 ('live_requests', 'live_requests_tool_check', '64'),
                 ('live_requests', 'live_requests_phrase_check', '2000'),
                 ('live_requests', 'live_requests_questions_check', 'array'),
                 ('live_requests', 'live_requests_decision_check', 'object'),
                 ('live_requests', 'live_requests_nonce_failures_check', '0'),
                 ('live_request_audit', 'live_request_audit_seq_check', '1'),
                 ('live_request_audit', 'live_request_audit_event_check', 'opened'),
                 ('live_request_audit', 'live_request_audit_event_check', 'answered'),
                 ('live_request_audit', 'live_request_audit_event_check', 'delivered'),
                 ('live_request_audit', 'live_request_audit_event_check', 'undelivered'),
                 ('live_request_audit', 'live_request_audit_event_check', 'terminal'),
                 ('live_request_audit', 'live_request_audit_event_check', 'expired'),
                 ('live_request_audit', 'live_request_audit_risk_check', 'high'),
                 ('live_request_audit', 'live_request_audit_latency_ms_check', '0'),
                 ('live_request_audit', 'live_request_audit_input_hash_check', '64'),
                 ('live_request_audit', 'live_request_audit_phrase_hash_check', '64'),
                 ('live_push_subscriptions', 'live_push_subscriptions_endpoint_check', '2048'),
                 ('live_push_subscriptions', 'live_push_subscriptions_keys_check', 'object')) AS expected(tbl, name, fragment)
   WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c
                      WHERE c.conrelid = format('public.%I', expected.tbl)::regclass
                        AND c.conname = expected.name AND c.contype = 'c' AND c.convalidated
                        AND strpos(pg_get_constraintdef(c.oid), expected.fragment) > 0);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'live_requests verify: CHECK constraints missing, not validated or weakened: %', leftover;
  END IF;

  -- the run foreign key cascades; the audit table has no foreign key at all
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c
                  WHERE c.conname = 'live_requests_run_id_fkey' AND c.contype = 'f'
                    AND c.conrelid = 'public.live_requests'::regclass AND c.confdeltype = 'c') THEN
    RAISE EXCEPTION 'live_requests verify: live_requests_run_id_fkey must exist with ON DELETE CASCADE';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'public.live_request_audit'::regclass AND c.contype = 'f') THEN
    RAISE EXCEPTION 'live_requests verify: live_request_audit must have no foreign key';
  END IF;

  -- RLS on, and no privilege left for the PostgREST roles that exist
  SELECT string_agg(c.relname, ', ') INTO leftover
    FROM pg_class c
   WHERE c.oid IN ('public.live_requests'::regclass, 'public.live_request_audit'::regclass, 'public.live_push_subscriptions'::regclass)
     AND NOT c.relrowsecurity;
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'live_requests verify: RLS is off on: %', leftover;
  END IF;
  SELECT string_agg(r.rolname || ' on ' || t.name, ', ') INTO leftover
    FROM pg_roles r CROSS JOIN (VALUES ('live_requests'), ('live_request_audit'), ('live_push_subscriptions')) AS t(name)
   WHERE r.rolname IN ('anon', 'authenticated')
     AND (has_table_privilege(r.oid, format('public.%I', t.name), 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          OR has_any_column_privilege(r.oid, format('public.%I', t.name), 'SELECT, INSERT, UPDATE, REFERENCES'));
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'live_requests verify: PostgREST roles still hold privileges: %', leftover;
  END IF;
  SELECT string_agg(r.rolname, ', ') INTO leftover
    FROM pg_roles r
   WHERE r.rolname IN ('anon', 'authenticated', 'service_role')
     AND (has_table_privilege(r.oid, 'public.live_request_audit', 'DELETE, TRUNCATE')
          OR has_function_privilege(r.oid, 'public.live_requests_retention_delete_run(text)', 'EXECUTE'));
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'live_requests verify: roles that can delete audit rows or run the retention function: %', leftover;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.role_table_grants g
              WHERE g.table_schema = 'public' AND g.table_name = 'live_request_audit' AND g.grantee = 'PUBLIC'
                AND g.privilege_type IN ('DELETE', 'TRUNCATE', 'UPDATE')) THEN
    RAISE EXCEPTION 'live_requests verify: PUBLIC holds DELETE, TRUNCATE or UPDATE on live_request_audit';
  END IF;

  -- the retention function: SECURITY DEFINER, search_path pinned, no EXECUTE for PUBLIC
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
                  WHERE p.oid = 'public.live_requests_retention_delete_run(text)'::regprocedure
                    AND p.prosecdef AND p.proconfig IS NOT NULL
                    AND EXISTS (SELECT 1 FROM unnest(p.proconfig) cfg WHERE cfg LIKE 'search_path=%')) THEN
    RAISE EXCEPTION 'live_requests verify: live_requests_retention_delete_run must be SECURITY DEFINER with a pinned search_path';
  END IF;
  IF has_function_privilege('public', 'public.live_requests_retention_delete_run(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'live_requests verify: PUBLIC must not execute live_requests_retention_delete_run';
  END IF;
  SELECT pg_get_functiondef('public.live_requests_retention_delete_run(text)'::regprocedure) INTO def;
  IF strpos(def, 'allye.live_requests_retention') = 0 OR strpos(def, 'live_request_audit') = 0 THEN
    RAISE EXCEPTION 'live_requests verify: the retention function lost its audit delete or its setting';
  END IF;

  -- the audit triggers: UPDATE, DELETE (row level) and TRUNCATE (statement level), all BEFORE and enabled
  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES ('live_request_audit_no_update', 16, 1), ('live_request_audit_delete_guard', 8, 1), ('live_request_audit_no_truncate', 32, 1)) AS expected(name, event, before_flag)
   WHERE NOT EXISTS (SELECT 1 FROM pg_trigger t
                      WHERE t.tgrelid = 'public.live_request_audit'::regclass AND t.tgname = expected.name
                        AND t.tgenabled = 'O' AND (t.tgtype & expected.event) = expected.event AND (t.tgtype & 2) = 2);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'live_requests verify: audit triggers missing, disabled or of the wrong kind: %', leftover;
  END IF;

  -- behaviour probe (rolled back with the verify transaction): UPDATE and a direct DELETE are rejected, the retention
  -- function deletes, and the setting is off again afterwards.
  INSERT INTO public.live_request_audit (id, tenant_id, request_id, run_id, seq, event, actor_kind, tool, risk, input_hash)
  VALUES ('lra-verify-1', 't', 'r', probe_run, 1, 'opened', 'plugin', 'Bash', 'high', repeat('a', 64));
  BEGIN
    UPDATE public.live_request_audit SET event = 'expired' WHERE id = 'lra-verify-1';
    RAISE EXCEPTION 'live_requests verify: UPDATE on live_request_audit was not rejected';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  BEGIN
    DELETE FROM public.live_request_audit WHERE id = 'lra-verify-1';
    RAISE EXCEPTION 'live_requests verify: direct DELETE on live_request_audit was not rejected';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  IF public.live_requests_retention_delete_run(probe_run) <> 1 THEN
    RAISE EXCEPTION 'live_requests verify: the retention function did not delete the probe audit row';
  END IF;
  IF EXISTS (SELECT 1 FROM public.live_request_audit WHERE run_id = probe_run) THEN
    RAISE EXCEPTION 'live_requests verify: the probe audit row survived the retention function';
  END IF;
  IF coalesce(current_setting('allye.live_requests_retention', true), '') = 'on' THEN
    RAISE EXCEPTION 'live_requests verify: the retention setting stayed on after the function returned';
  END IF;
END
$$;
