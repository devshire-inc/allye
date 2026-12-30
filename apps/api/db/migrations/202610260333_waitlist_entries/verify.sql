-- 202610260333_waitlist_entries: runs after the folder's pre file, inside a rolled-back transaction.
-- Must RAISE on failure. Catalog reads only: table, columns, CHECKs by name, unique key, index, RLS on with no
-- policy, and no privilege for anon/authenticated (when the role exists).
DO $$
DECLARE
  tbl oid;
  leftover text;
  is_rls boolean;
BEGIN
  tbl := to_regclass('public.waitlist_entries');
  IF tbl IS NULL THEN
    RAISE EXCEPTION 'waitlist_entries verify: public.waitlist_entries is missing';
  END IF;

  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES
            ('id', 'uuid', true),
            ('email', 'text', true),
            ('identity_key', 'text', true),
            ('status', 'text', true),
            ('source', 'text', true),
            ('waitlist_mail_sent_at', 'timestamp without time zone', false),
            ('waitlist_mail_count', 'smallint', true),
            ('created_at', 'timestamp without time zone', true),
            ('updated_at', 'timestamp without time zone', true)) AS expected(name, typ, required)
   WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c
                      WHERE c.table_schema = 'public' AND c.table_name = 'waitlist_entries'
                        AND c.column_name = expected.name AND c.data_type = expected.typ
                        AND (c.is_nullable = 'NO') = expected.required);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'waitlist_entries verify: missing or mistyped columns: %', leftover;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = tbl AND c.contype = 'p') THEN
    RAISE EXCEPTION 'waitlist_entries verify: primary key is missing';
  END IF;

  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES ('waitlist_entries_status_check'), ('waitlist_entries_source_check')) AS expected(name)
   WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c
                      WHERE c.conrelid = tbl AND c.conname = expected.name AND c.contype = 'c' AND c.convalidated);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'waitlist_entries verify: missing or not validated CHECK constraints: %', leftover;
  END IF;

  -- a CHECK that exists by name but was emptied or weakened must still hold every label
  SELECT string_agg(expected.frag, ', ') INTO leftover
    FROM (VALUES ('waitlist_entries_status_check', 'pending'), ('waitlist_entries_status_check', 'approved'),
                 ('waitlist_entries_status_check', 'redeeming'), ('waitlist_entries_status_check', 'rejected'),
                 ('waitlist_entries_status_check', 'redeemed'),
                 ('waitlist_entries_source_check', 'waitlist'), ('waitlist_entries_source_check', 'social'),
                 ('waitlist_entries_source_check', 'invite')) AS expected(name, frag)
   WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c
                      WHERE c.conrelid = tbl AND c.conname = expected.name
                        AND position(expected.frag IN pg_get_constraintdef(c.oid)) > 0);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'waitlist_entries verify: a CHECK constraint lost an expected value: %', leftover;
  END IF;

  -- unique(identity_key)
  IF NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
                  WHERE i.indrelid = tbl AND ic.relname = 'waitlist_entries_identity_key_key'
                    AND i.indisunique AND i.indisvalid) THEN
    RAISE EXCEPTION 'waitlist_entries verify: unique index on identity_key is missing or invalid';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
                  WHERE i.indrelid = tbl AND ic.relname = 'waitlist_entries_status_created_at_idx' AND i.indisvalid) THEN
    RAISE EXCEPTION 'waitlist_entries verify: index (status, created_at) is missing or invalid';
  END IF;

  SELECT c.relrowsecurity INTO is_rls FROM pg_class c WHERE c.oid = tbl;
  IF NOT coalesce(is_rls, false) THEN
    RAISE EXCEPTION 'waitlist_entries verify: RLS is off';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = tbl) THEN
    RAISE EXCEPTION 'waitlist_entries verify: a policy exists; it must have none';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles r
              WHERE r.rolname IN ('anon', 'authenticated')
                AND (has_table_privilege(r.oid, tbl, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
                     OR has_any_column_privilege(r.oid, tbl, 'SELECT, INSERT, UPDATE, REFERENCES'))) THEN
    RAISE EXCEPTION 'waitlist_entries verify: anon or authenticated holds a privilege';
  END IF;
END
$$;
