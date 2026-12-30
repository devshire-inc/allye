-- 202610141300_drop_legacy_documentation: runs after the post phase of this folder, inside a
-- rolled-back transaction. Must RAISE on failure.
DO $$
DECLARE
  leftover text;
BEGIN
  IF to_regclass('public.documentation_items') IS NOT NULL THEN
    RAISE EXCEPTION 'drop_legacy_documentation verify: public.documentation_items still exists';
  END IF;

  SELECT string_agg(t, ', ') INTO leftover
    FROM unnest(ARRAY['DocumentationType', 'DocumentationStatus']) AS t
   WHERE to_regtype(format('public.%I', t)) IS NOT NULL;
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'drop_legacy_documentation verify: legacy enums still exist: %', leftover;
  END IF;

  SELECT string_agg(t, ', ') INTO leftover
    FROM unnest(ARRAY['idx_documentation_items_embedding_hnsw', 'idx_documentation_items_embedding_v2_hnsw']) AS t
   WHERE to_regclass(format('public.%I', t)) IS NOT NULL;
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'drop_legacy_documentation verify: legacy HNSW indexes still exist: %', leftover;
  END IF;

  -- BR-04: the ledger of which KB page each legacy document became stays.
  SELECT string_agg(t, ', ') INTO leftover
    FROM unnest(ARRAY['kb_migration_items', 'kb_migration_folders']) AS t
   WHERE to_regclass(format('public.%I', t)) IS NULL;
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'drop_legacy_documentation verify: ledger tables must be kept: % missing', leftover;
  END IF;

  IF to_regclass('allye_ops.archived_documentation_items') IS NULL THEN
    -- 00_archive.post.sql creates the archive whenever the source table exists. A missing archive is
    -- only acceptable on a database that never had public.documentation_items. Evidence that it had
    -- the table (deterministic, never written by tests or by a new-schema database):
    --   - the ledger records 202610111200_embedding_v2_expand/01_embedding_v2_columns.sql, which
    --     ALTERs public.documentation_items unconditionally and cannot succeed without it;
    --   - allye_ops.archived_documentation_related_work_items exists (202610031200 creates it only
    --     when documentation_items.related_work_items existed).
    -- This folder's own 00_archive.post.sql ledger row is NOT evidence: the runner records it (as a
    -- no-op) before verify.sql runs, also on a database without the table.
    -- Separate IF: PL/pgSQL plans the whole condition, so the ledger table is referenced only once it exists.
    IF to_regclass('allye_ops.schema_migrations') IS NOT NULL THEN
      IF EXISTS (
           SELECT 1 FROM allye_ops.schema_migrations
            WHERE migration_id = '202610111200_embedding_v2_expand' AND file_name = '01_embedding_v2_columns.sql') THEN
        RAISE EXCEPTION 'drop_legacy_documentation verify: allye_ops.archived_documentation_items is missing although the ledger shows public.documentation_items existed (202610111200_embedding_v2_expand applied)';
      END IF;
    END IF;
    IF to_regclass('allye_ops.archived_documentation_related_work_items') IS NOT NULL THEN
      RAISE EXCEPTION 'drop_legacy_documentation verify: allye_ops.archived_documentation_items is missing although allye_ops.archived_documentation_related_work_items shows public.documentation_items existed';
    END IF;
    RAISE NOTICE 'drop_legacy_documentation verify: no archive (database without public.documentation_items)';
    RETURN;
  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'allye_ops' AND table_name = 'archived_documentation_items'
                AND column_name IN ('embedding', 'embedding_v2')) THEN
    RAISE EXCEPTION 'drop_legacy_documentation verify: the archive must not hold the vector columns';
  END IF;

  -- D-18: only the owner and superusers hold privileges on the archive. PUBLIC (grantee 0) and any
  -- other role granted explicitly are failures; anon / authenticated / service_role are also checked
  -- through has_table_privilege (membership and PUBLIC included).
  SELECT string_agg(DISTINCT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE r.rolname END || ' ' || x.privilege_type, ', ')
    INTO leftover
    FROM pg_class c
    CROSS JOIN LATERAL aclexplode(c.relacl) x
    LEFT JOIN pg_roles r ON r.oid = x.grantee
   WHERE c.oid = 'allye_ops.archived_documentation_items'::regclass
     AND x.grantee <> c.relowner
     AND NOT coalesce(r.rolsuper, false);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'drop_legacy_documentation verify: privileges on allye_ops.archived_documentation_items beyond the owner: %', leftover;
  END IF;

  SELECT string_agg(r.rolname, ', ') INTO leftover
    FROM pg_roles r
   WHERE r.rolname IN ('anon', 'authenticated', 'service_role')
     AND NOT r.rolsuper
     AND has_table_privilege(r.oid, 'allye_ops.archived_documentation_items'::regclass,
                             'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER');
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'drop_legacy_documentation verify: archive reachable by PostgREST roles: %', leftover;
  END IF;

  -- SHD-05: no column-level grant either (attacl) beyond the owner and superusers, and no column
  -- reachable by PUBLIC or the PostgREST roles.
  SELECT string_agg(DISTINCT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE r.rolname END || ' ' || x.privilege_type || '(' || a.attname || ')', ', ')
    INTO leftover
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    CROSS JOIN LATERAL aclexplode(a.attacl) x
    LEFT JOIN pg_roles r ON r.oid = x.grantee
   WHERE a.attrelid = 'allye_ops.archived_documentation_items'::regclass
     AND a.attnum > 0
     AND NOT a.attisdropped
     AND x.grantee <> c.relowner
     AND NOT coalesce(r.rolsuper, false);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'drop_legacy_documentation verify: column privileges on allye_ops.archived_documentation_items beyond the owner: %', leftover;
  END IF;

  SELECT string_agg(r.rolname, ', ') INTO leftover
    FROM pg_roles r
   WHERE r.rolname IN ('anon', 'authenticated', 'service_role')
     AND NOT r.rolsuper
     AND has_any_column_privilege(r.oid, 'allye_ops.archived_documentation_items'::regclass,
                                  'SELECT, INSERT, UPDATE, REFERENCES');
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'drop_legacy_documentation verify: archive columns reachable by PostgREST roles: %', leftover;
  END IF;
END
$$;
