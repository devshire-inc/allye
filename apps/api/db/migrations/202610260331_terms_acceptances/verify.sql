-- 202610260331_terms_acceptances: runs after the folder's pre file, inside a rolled-back transaction.
-- Must RAISE on failure. Catalog reads only: table, columns, CHECK, unique constraint/index, user FK with
-- ON DELETE CASCADE, RLS on with no policy, and no privilege for anon/authenticated (when the role exists).
DO $$
DECLARE
  tbl oid;
  leftover text;
  is_rls boolean;
BEGIN
  tbl := to_regclass('public.terms_acceptances');
  IF tbl IS NULL THEN
    RAISE EXCEPTION 'terms_acceptances verify: public.terms_acceptances is missing';
  END IF;

  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES
            ('id', 'text', true),
            ('user_id', 'text', true),
            ('tenant_id', 'text', false),
            ('document_type', 'text', true),
            ('terms_version', 'text', true),
            ('accepted_at', 'timestamp with time zone', true),
            ('ip_address', 'text', false),
            ('user_agent', 'text', false)) AS expected(name, typ, required)
   WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c
                      WHERE c.table_schema = 'public' AND c.table_name = 'terms_acceptances'
                        AND c.column_name = expected.name AND c.data_type = expected.typ
                        AND (c.is_nullable = 'NO') = expected.required);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'terms_acceptances verify: missing or mistyped columns: %', leftover;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = tbl AND c.contype = 'p') THEN
    RAISE EXCEPTION 'terms_acceptances verify: primary key is missing';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
                  WHERE d.adrelid = tbl AND a.attname = 'accepted_at') THEN
    RAISE EXCEPTION 'terms_acceptances verify: accepted_at has no default';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint c
                  WHERE c.conrelid = tbl AND c.conname = 'terms_acceptances_document_type_check'
                    AND c.contype = 'c' AND c.convalidated
                    AND position('terms' IN pg_get_constraintdef(c.oid)) > 0
                    AND position('privacy' IN pg_get_constraintdef(c.oid)) > 0) THEN
    RAISE EXCEPTION 'terms_acceptances verify: document_type CHECK is missing, not validated or lost a value';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint c
                  WHERE c.conrelid = tbl AND c.contype = 'f' AND c.confrelid = to_regclass('public.users')
                    AND c.confdeltype = 'c' AND c.convalidated
                    AND (SELECT array_agg(a.attname::text) FROM pg_attribute a
                          WHERE a.attrelid = tbl AND a.attnum = ANY (c.conkey)) = ARRAY['user_id']) THEN
    RAISE EXCEPTION 'terms_acceptances verify: user_id foreign key to users with ON DELETE CASCADE is missing';
  END IF;

  -- unique (user_id, document_type, terms_version), in that column order
  IF NOT EXISTS (SELECT 1 FROM pg_index i
                  WHERE i.indrelid = tbl AND i.indisunique AND i.indisvalid AND NOT i.indisprimary
                    AND i.indnatts = 3
                    AND (SELECT array_agg(a.attname::text ORDER BY k.ord)
                           FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
                           JOIN pg_attribute a ON a.attrelid = tbl AND a.attnum = k.attnum)
                        = ARRAY['user_id', 'document_type', 'terms_version']) THEN
    RAISE EXCEPTION 'terms_acceptances verify: unique (user_id, document_type, terms_version) is missing';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
                  WHERE i.indrelid = tbl AND ic.relname = 'terms_acceptances_user_id_idx' AND i.indisvalid) THEN
    RAISE EXCEPTION 'terms_acceptances verify: index terms_acceptances_user_id_idx is missing or invalid';
  END IF;

  SELECT c.relrowsecurity INTO is_rls FROM pg_class c WHERE c.oid = tbl;
  IF NOT coalesce(is_rls, false) THEN
    RAISE EXCEPTION 'terms_acceptances verify: RLS is off';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = tbl) THEN
    RAISE EXCEPTION 'terms_acceptances verify: a policy exists; it must have none';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles r
              WHERE r.rolname IN ('anon', 'authenticated')
                AND (has_table_privilege(r.oid, tbl, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
                     OR has_any_column_privilege(r.oid, tbl, 'SELECT, INSERT, UPDATE, REFERENCES'))) THEN
    RAISE EXCEPTION 'terms_acceptances verify: anon or authenticated holds a privilege';
  END IF;
END
$$;
