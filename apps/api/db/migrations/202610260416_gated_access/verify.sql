-- 202610260416_gated_access: runs after the folder's pre files, inside a rolled-back transaction.
-- Must RAISE on failure. Catalog reads only: waitlist_entries columns / CHECK / FK / indexes, alpha_settings (columns,
-- CHECKs, RLS, no policy, no anon/authenticated privilege), every kind in auth_bridge_entry_kind_check, and the
-- operator surface (AC-15): the NOLOGIN role waitlist_operator (NOBYPASSRLS, NOCREATEROLE, not superuser) with
-- EXECUTE on waitlist_list, waitlist_decide and waitlist_counts only, no table privilege, and the three functions
-- SECURITY DEFINER, owned by the owner of waitlist_entries, with an empty search_path.
DO $$
DECLARE
  wl oid;
  al oid;
  ab oid;
  leftover text;
  is_rls boolean;
  fn record;
  op record;
  t text;
BEGIN
  wl := to_regclass('public.waitlist_entries');
  al := to_regclass('public.alpha_settings');
  ab := to_regclass('public.auth_bridge_entry');
  IF wl IS NULL OR al IS NULL OR ab IS NULL THEN
    RAISE EXCEPTION 'gated_access verify: waitlist_entries, alpha_settings or auth_bridge_entry is missing';
  END IF;

  -- waitlist_entries columns
  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES
            ('approval_mode', 'text', false),
            ('approved_at', 'timestamp without time zone', false),
            ('access_expires_at', 'timestamp without time zone', false),
            ('claimed_at', 'timestamp without time zone', false),
            ('access_mail_sent_at', 'timestamp without time zone', false),
            ('access_mail_count', 'smallint', true),
            ('decided_at', 'timestamp without time zone', false),
            ('decided_by', 'text', false),
            ('redeemed_at', 'timestamp without time zone', false),
            ('user_id', 'text', false),
            ('priority', 'boolean', true),
            ('ip_hash', 'text', false),
            ('domain_hash', 'text', false)) AS expected(name, typ, required)
   WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c
                      WHERE c.table_schema = 'public' AND c.table_name = 'waitlist_entries'
                        AND c.column_name = expected.name AND c.data_type = expected.typ
                        AND (c.is_nullable = 'NO') = expected.required);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'gated_access verify: waitlist_entries missing or mistyped columns: %', leftover;
  END IF;

  -- approval_mode CHECK: present, validated, still holds every label
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c
                  WHERE c.conrelid = wl AND c.conname = 'waitlist_entries_approval_mode_check'
                    AND c.contype = 'c' AND c.convalidated) THEN
    RAISE EXCEPTION 'gated_access verify: waitlist_entries_approval_mode_check is missing or not validated';
  END IF;
  SELECT string_agg(l, ', ') INTO leftover
    FROM unnest(ARRAY['auto', 'manual', 'invite']) AS l
   WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c
                      WHERE c.conrelid = wl AND c.conname = 'waitlist_entries_approval_mode_check'
                        AND position(l IN pg_get_constraintdef(c.oid)) > 0);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'gated_access verify: approval_mode CHECK lost a label: %', leftover;
  END IF;

  -- user_id FK to users(id), ON DELETE SET NULL
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c
                  WHERE c.conrelid = wl AND c.conname = 'waitlist_entries_user_id_fkey' AND c.contype = 'f'
                    AND c.confrelid = 'public.users'::regclass AND c.confdeltype = 'n' AND c.convalidated) THEN
    RAISE EXCEPTION 'gated_access verify: waitlist_entries.user_id foreign key (users, ON DELETE SET NULL) is missing';
  END IF;

  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES ('waitlist_entries_status_access_expires_at_idx'),
                 ('waitlist_entries_approval_mode_approved_at_idx'),
                 ('waitlist_entries_ip_hash_approved_at_idx'),
                 ('waitlist_entries_domain_hash_approved_at_idx'),
                 ('waitlist_entries_user_id_idx')) AS expected(name)
   WHERE NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
                      WHERE i.indrelid = wl AND ic.relname = expected.name AND i.indisvalid);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'gated_access verify: waitlist_entries missing or invalid indexes: %', leftover;
  END IF;

  -- alpha_settings
  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES ('singleton', 'boolean', true), ('wave_cap', 'integer', true), ('env_marker', 'text', true))
         AS expected(name, typ, required)
   WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c
                      WHERE c.table_schema = 'public' AND c.table_name = 'alpha_settings'
                        AND c.column_name = expected.name AND c.data_type = expected.typ
                        AND (c.is_nullable = 'NO') = expected.required);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'gated_access verify: alpha_settings missing or mistyped columns: %', leftover;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = al AND c.contype = 'p') THEN
    RAISE EXCEPTION 'gated_access verify: alpha_settings primary key is missing';
  END IF;
  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES ('alpha_settings_singleton_check'), ('alpha_settings_wave_cap_check')) AS expected(name)
   WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c
                      WHERE c.conrelid = al AND c.conname = expected.name AND c.contype = 'c' AND c.convalidated);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'gated_access verify: alpha_settings missing or not validated CHECKs: %', leftover;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c
                  WHERE c.conrelid = al AND c.conname = 'alpha_settings_wave_cap_check'
                    AND position('>= 0' IN pg_get_constraintdef(c.oid)) > 0) THEN
    RAISE EXCEPTION 'gated_access verify: alpha_settings_wave_cap_check lost its bound';
  END IF;
  SELECT c.relrowsecurity INTO is_rls FROM pg_class c WHERE c.oid = al;
  IF NOT coalesce(is_rls, false) THEN
    RAISE EXCEPTION 'gated_access verify: RLS is off on alpha_settings';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = al) THEN
    RAISE EXCEPTION 'gated_access verify: alpha_settings has a policy; it must have none';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles r
              WHERE r.rolname IN ('anon', 'authenticated')
                AND (has_table_privilege(r.oid, al, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
                     OR has_any_column_privilege(r.oid, al, 'SELECT, INSERT, UPDATE, REFERENCES'))) THEN
    RAISE EXCEPTION 'gated_access verify: anon or authenticated holds a privilege on alpha_settings';
  END IF;

  -- auth_bridge_entry.kind: all 10 kinds
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c
                  WHERE c.conrelid = ab AND c.conname = 'auth_bridge_entry_kind_check'
                    AND c.contype = 'c' AND c.convalidated) THEN
    RAISE EXCEPTION 'gated_access verify: auth_bridge_entry_kind_check is missing or not validated';
  END IF;
  SELECT string_agg(k, ', ') INTO leftover
    FROM unnest(ARRAY['link_invite', 'link_signup', 'link_recovery', 'link_access', 'mfa_ticket', 'oauth_state',
                      'oauth_code', 'mail_cap', 'mfa_lock', 'social_intent']) AS k
   WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c
                      WHERE c.conrelid = ab AND c.conname = 'auth_bridge_entry_kind_check'
                        AND position('''' || k || '''' IN pg_get_constraintdef(c.oid)) > 0);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'gated_access verify: auth_bridge_entry_kind_check lost a kind: %', leftover;
  END IF;

  -- operator role (AC-15)
  SELECT * INTO op FROM pg_roles WHERE rolname = 'waitlist_operator';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gated_access verify: role waitlist_operator is missing';
  END IF;
  IF op.rolcanlogin OR op.rolbypassrls OR op.rolcreaterole OR op.rolsuper OR op.rolcreatedb OR op.rolreplication THEN
    RAISE EXCEPTION 'gated_access verify: waitlist_operator must be NOLOGIN NOBYPASSRLS NOCREATEROLE NOSUPERUSER NOCREATEDB NOREPLICATION';
  END IF;
  FOREACH t IN ARRAY ARRAY['public.waitlist_entries', 'public.alpha_settings', 'public.users',
                            'public.auth_bridge_entry'] LOOP
    IF has_table_privilege('waitlist_operator', t::regclass, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
       OR has_any_column_privilege('waitlist_operator', t::regclass, 'SELECT, INSERT, UPDATE, REFERENCES') THEN
      RAISE EXCEPTION 'gated_access verify: waitlist_operator holds a table privilege on %', t;
    END IF;
  END LOOP;
  -- functions
  FOR fn IN
    SELECT expected.name, expected.args, p.oid AS oid, p.prosecdef, p.proconfig, p.proowner
      FROM (VALUES ('waitlist_list', 'integer'), ('waitlist_decide', 'uuid[],text'), ('waitlist_counts', ''))
           AS expected(name, args)
      LEFT JOIN pg_proc p ON p.oid = to_regprocedure('public.' || expected.name || '(' || expected.args || ')')::oid
  LOOP
    IF fn.oid IS NULL THEN
      RAISE EXCEPTION 'gated_access verify: function public.%(%) is missing', fn.name, fn.args;
    END IF;
    IF NOT fn.prosecdef THEN
      RAISE EXCEPTION 'gated_access verify: % is not SECURITY DEFINER', fn.name;
    END IF;
    IF fn.proconfig IS NULL OR NOT (fn.proconfig @> ARRAY['search_path=""']) THEN
      RAISE EXCEPTION 'gated_access verify: % must have an empty search_path (proconfig=%)', fn.name, fn.proconfig;
    END IF;
    IF fn.proowner IS DISTINCT FROM (SELECT relowner FROM pg_class WHERE oid = wl) THEN
      RAISE EXCEPTION 'gated_access verify: % is not owned by the owner of waitlist_entries', fn.name;
    END IF;
    IF NOT has_function_privilege('waitlist_operator', fn.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'gated_access verify: waitlist_operator cannot EXECUTE %', fn.name;
    END IF;
    -- the ACL must exist (NULL means the PUBLIC default) and name no grantee but the owner and waitlist_operator
    IF (SELECT proacl FROM pg_proc WHERE oid = fn.oid) IS NULL THEN
      RAISE EXCEPTION 'gated_access verify: % still has the default PUBLIC EXECUTE', fn.name;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
                WHERE p.oid = fn.oid AND a.privilege_type = 'EXECUTE'
                  AND a.grantee <> p.proowner
                  AND a.grantee IS DISTINCT FROM (SELECT oid FROM pg_roles WHERE rolname = 'waitlist_operator')) THEN
      RAISE EXCEPTION 'gated_access verify: % grants EXECUTE to a role other than waitlist_operator', fn.name;
    END IF;
  END LOOP;

  -- nobody but waitlist_operator (and the owner) may execute them: spot-check the Supabase client roles and PUBLIC
  IF EXISTS (SELECT 1 FROM pg_roles r, pg_proc p
              WHERE r.rolname IN ('anon', 'authenticated', 'service_role')
                AND p.pronamespace = 'public'::regnamespace
                AND p.proname IN ('waitlist_list', 'waitlist_decide', 'waitlist_counts')
                AND has_function_privilege(r.oid, p.oid, 'EXECUTE')) THEN
    RAISE EXCEPTION 'gated_access verify: anon, authenticated or service_role can EXECUTE an operator function';
  END IF;
END
$$;
