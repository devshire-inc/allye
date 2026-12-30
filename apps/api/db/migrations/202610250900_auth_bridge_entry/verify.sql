-- 202610250900_auth_bridge_entry: runs after the folder's pre file, inside a rolled-back transaction.
-- Must RAISE on failure. Catalog reads only (NFR-03): table, columns, CHECKs by name, indexes, RLS on with no
-- policy, and no privilege for anon/authenticated (when the role exists).
DO $$
DECLARE
  tbl oid;
  leftover text;
  is_rls boolean;
BEGIN
  tbl := to_regclass('public.auth_bridge_entry');
  IF tbl IS NULL THEN
    RAISE EXCEPTION 'auth_bridge_entry verify: public.auth_bridge_entry is missing';
  END IF;

  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES
            ('id', 'text', true),
            ('kind', 'text', true),
            ('user_id', 'uuid', false),
            ('payload', 'bytea', false),
            ('attempts', 'integer', true),
            ('expires_at', 'timestamp without time zone', true),
            ('created_at', 'timestamp without time zone', true)) AS expected(name, typ, required)
   WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c
                      WHERE c.table_schema = 'public' AND c.table_name = 'auth_bridge_entry'
                        AND c.column_name = expected.name AND c.data_type = expected.typ
                        AND (c.is_nullable = 'NO') = expected.required);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'auth_bridge_entry verify: missing or mistyped columns: %', leftover;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = tbl AND c.contype = 'p') THEN
    RAISE EXCEPTION 'auth_bridge_entry verify: primary key is missing';
  END IF;

  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES ('auth_bridge_entry_kind_check'), ('auth_bridge_entry_attempts_check')) AS expected(name)
   WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c
                      WHERE c.conrelid = tbl AND c.conname = expected.name AND c.contype = 'c' AND c.convalidated);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'auth_bridge_entry verify: missing or not validated CHECK constraints: %', leftover;
  END IF;

  -- a CHECK that exists by name but was emptied or weakened must still hold every kind and the bound
  SELECT string_agg(expected.frag, ', ') INTO leftover
    FROM (VALUES ('auth_bridge_entry_kind_check', 'link_invite'), ('auth_bridge_entry_kind_check', 'link_signup'),
                 ('auth_bridge_entry_kind_check', 'link_recovery'), ('auth_bridge_entry_kind_check', 'mfa_ticket'),
                 ('auth_bridge_entry_kind_check', 'oauth_state'), ('auth_bridge_entry_kind_check', 'oauth_code'),
                 ('auth_bridge_entry_kind_check', 'mail_cap'), ('auth_bridge_entry_kind_check', 'mfa_lock'),
                 ('auth_bridge_entry_attempts_check', '>= 0')) AS expected(name, frag)
   WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c
                      WHERE c.conrelid = tbl AND c.conname = expected.name
                        AND position(expected.frag IN pg_get_constraintdef(c.oid)) > 0);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'auth_bridge_entry verify: a CHECK constraint lost an expected value: %', leftover;
  END IF;

  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES ('auth_bridge_entry_expires_at_idx'), ('auth_bridge_entry_user_id_kind_idx')) AS expected(name)
   WHERE NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
                      WHERE i.indrelid = tbl AND ic.relname = expected.name AND i.indisvalid);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'auth_bridge_entry verify: missing or invalid indexes: %', leftover;
  END IF;

  SELECT c.relrowsecurity INTO is_rls FROM pg_class c WHERE c.oid = tbl;
  IF NOT coalesce(is_rls, false) THEN
    RAISE EXCEPTION 'auth_bridge_entry verify: RLS is off';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = tbl) THEN
    RAISE EXCEPTION 'auth_bridge_entry verify: a policy exists; it must have none';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles r
              WHERE r.rolname IN ('anon', 'authenticated')
                AND (has_table_privilege(r.oid, tbl, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
                     OR has_any_column_privilege(r.oid, tbl, 'SELECT, INSERT, UPDATE, REFERENCES'))) THEN
    RAISE EXCEPTION 'auth_bridge_entry verify: anon or authenticated holds a privilege';
  END IF;
END
$$;
