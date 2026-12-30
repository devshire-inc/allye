-- 202610222341_hook_credentials: runs after the folder's pre file, inside a rolled-back transaction.
-- Must RAISE on failure. Catalog reads only (NFR-03): every CHECK by name, RLS on with no policy, no
-- privilege for anon/authenticated (when the role exists), columns, indexes and foreign keys.
DO $$
DECLARE
  leftover text;
BEGIN
  IF to_regclass('public.hook_pairings') IS NULL OR to_regclass('public.hook_credentials') IS NULL THEN
    RAISE EXCEPTION 'hook_credentials verify: public.hook_pairings or public.hook_credentials is missing';
  END IF;

  -- named CHECKs, validated, on their table (D-02, D-11, BR-08)
  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES ('hook_pairings', 'hook_pairings_client_kind_check'),
                 ('hook_credentials', 'hook_credentials_scopes_check'),
                 ('hook_credentials', 'hook_credentials_expiry_order_check'),
                 ('hook_credentials', 'hook_credentials_revoke_reason_check'),
                 ('hook_credentials', 'hook_credentials_client_kind_check')) AS expected(tbl, name)
   WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c
                      WHERE c.conrelid = format('public.%I', expected.tbl)::regclass
                        AND c.conname = expected.name AND c.contype = 'c' AND c.convalidated);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'hook_credentials verify: missing or not validated CHECK constraints: %', leftover;
  END IF;

  -- RLS enabled and no policy on both tables (D-25)
  SELECT string_agg(t.name, ', ') INTO leftover
    FROM (VALUES ('hook_pairings'), ('hook_credentials')) AS t(name)
   WHERE NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = format('public.%I', t.name)::regclass AND relrowsecurity);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'hook_credentials verify: row level security is not enabled on: %', leftover;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('hook_pairings', 'hook_credentials')) THEN
    RAISE EXCEPTION 'hook_credentials verify: hook_pairings and hook_credentials must have no policy';
  END IF;

  -- no table or column privilege for the PostgREST roles (D-25)
  SELECT string_agg(r.rolname || ' on ' || t.name, ', ') INTO leftover
    FROM pg_roles r CROSS JOIN (VALUES ('hook_pairings'), ('hook_credentials')) AS t(name)
   WHERE r.rolname IN ('anon', 'authenticated')
     AND (has_any_column_privilege(r.oid, format('public.%I', t.name)::regclass, 'SELECT, INSERT, UPDATE, REFERENCES')
          OR has_table_privilege(r.oid, format('public.%I', t.name)::regclass,
                                 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'));
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'hook_credentials verify: PostgREST roles still hold privileges: %', leftover;
  END IF;

  -- columns, types and nullability (drift gate shape)
  SELECT string_agg(expected.tbl || '.' || expected.col, ', ') INTO leftover
    FROM (VALUES ('hook_pairings', 'id', 'text', 'NO'), ('hook_pairings', 'code_hash', 'character', 'NO'),
                 ('hook_pairings', 'challenge', 'character', 'NO'), ('hook_pairings', 'user_id', 'text', 'NO'),
                 ('hook_pairings', 'tenant_id', 'text', 'NO'), ('hook_pairings', 'mcp_grant_id', 'text', 'NO'),
                 ('hook_pairings', 'oauth_client_id', 'text', 'NO'),
                 ('hook_pairings', 'oauth_client_name', 'character varying', 'NO'),
                 ('hook_pairings', 'device_name', 'character varying', 'NO'),
                 ('hook_pairings', 'client_kind', 'character varying', 'NO'),
                 ('hook_pairings', 'created_at', 'timestamp without time zone', 'NO'),
                 ('hook_pairings', 'expires_at', 'timestamp without time zone', 'NO'),
                 ('hook_pairings', 'consumed_at', 'timestamp without time zone', 'YES'),
                 ('hook_credentials', 'id', 'text', 'NO'), ('hook_credentials', 'user_id', 'text', 'NO'),
                 ('hook_credentials', 'tenant_id', 'text', 'NO'), ('hook_credentials', 'mcp_grant_id', 'text', 'NO'),
                 ('hook_credentials', 'pairing_id', 'text', 'NO'), ('hook_credentials', 'oauth_client_id', 'text', 'NO'),
                 ('hook_credentials', 'oauth_client_name', 'character varying', 'NO'),
                 ('hook_credentials', 'device_name', 'character varying', 'NO'),
                 ('hook_credentials', 'client_kind', 'character varying', 'NO'),
                 ('hook_credentials', 'scopes', 'ARRAY', 'YES'),
                 ('hook_credentials', 'token_hash', 'character', 'NO'),
                 ('hook_credentials', 'created_at', 'timestamp without time zone', 'NO'),
                 ('hook_credentials', 'expires_at', 'timestamp without time zone', 'NO'),
                 ('hook_credentials', 'absolute_expires_at', 'timestamp without time zone', 'NO'),
                 ('hook_credentials', 'last_used_at', 'timestamp without time zone', 'YES'),
                 ('hook_credentials', 'revoked_at', 'timestamp without time zone', 'YES'),
                 ('hook_credentials', 'revoked_by', 'text', 'YES'),
                 ('hook_credentials', 'revoke_reason', 'character varying', 'YES')) AS expected(tbl, col, typ, nullable)
   WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c
                      WHERE c.table_schema = 'public' AND c.table_name = expected.tbl
                        AND c.column_name = expected.col AND c.data_type = expected.typ
                        AND c.is_nullable = expected.nullable);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'hook_credentials verify: missing or mistyped columns: %', leftover;
  END IF;

  -- indexes exist and are valid (unique where Prisma declares @unique)
  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES ('hook_pairings', 'hook_pairings_code_hash_key', true),
                 ('hook_credentials', 'hook_credentials_pairing_id_key', true),
                 ('hook_credentials', 'hook_credentials_token_hash_key', true),
                 ('hook_credentials', 'hook_credentials_user_id_tenant_id_idx', false),
                 ('hook_credentials', 'hook_credentials_mcp_grant_id_idx', false)) AS expected(tbl, name, uniq)
   WHERE NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
                      WHERE c.relname = expected.name AND i.indrelid = format('public.%I', expected.tbl)::regclass
                        AND i.indisvalid AND i.indisunique = expected.uniq);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'hook_credentials verify: missing or invalid indexes: %', leftover;
  END IF;

  -- foreign keys: validated, ON DELETE RESTRICT, to the expected table; none on mcp_grant_id (D-17)
  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES ('hook_pairings', 'hook_pairings_user_id_fkey', 'users'),
                 ('hook_pairings', 'hook_pairings_tenant_id_fkey', 'tenants'),
                 ('hook_credentials', 'hook_credentials_user_id_fkey', 'users'),
                 ('hook_credentials', 'hook_credentials_tenant_id_fkey', 'tenants'),
                 ('hook_credentials', 'hook_credentials_pairing_id_fkey', 'hook_pairings'),
                 ('hook_credentials', 'hook_credentials_revoked_by_fkey', 'users')) AS expected(tbl, name, target)
   WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c
                      WHERE c.conrelid = format('public.%I', expected.tbl)::regclass AND c.conname = expected.name
                        AND c.contype = 'f' AND c.confrelid = format('public.%I', expected.target)::regclass
                        AND c.confdeltype = 'r' AND c.convalidated);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'hook_credentials verify: foreign keys missing or not validated ON DELETE RESTRICT: %', leftover;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
              WHERE c.contype = 'f' AND a.attname = 'mcp_grant_id'
                AND c.conrelid IN ('public.hook_pairings'::regclass, 'public.hook_credentials'::regclass)) THEN
    RAISE EXCEPTION 'hook_credentials verify: mcp_grant_id must have no foreign key (D-17)';
  END IF;
END
$$;
