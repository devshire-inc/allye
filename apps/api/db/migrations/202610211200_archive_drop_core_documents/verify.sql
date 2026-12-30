-- 202610211200_archive_drop_core_documents: runs after the folder's files, inside a rolled-back
-- transaction (the runner), and by hand after down.sql. Must RAISE on failure. ALY-173 AC-06.
--
-- Two states, told apart by the ledger row of 10_drop.post.sql (the runner records it before this file
-- runs; rollback deletes it):
--   applied   : public.core_documents and public.user_core_documents are gone;
--   rolled back (down.sql ran, no 10_drop ledger row): the restored tables must have row level
--               security on and nothing granted to PUBLIC, anon, authenticated or service_role.
-- In both states, every archive that exists must be restricted: row level security on with no
-- policies, a primary key on id, zero grantees beyond the owner and superusers on the table, its
-- columns and (once) the allye_ops schema. The counts observed at apply time are printed by
-- 10_drop.post.sql (RAISE NOTICE); here the archive is compared with the row count recorded in its
-- comment (rows_at_archive) and both numbers are printed.
-- A database that never had the source tables (built from the new prisma/schema.prisma) has no archive:
-- that is reported, not a failure.
DO $$
DECLARE
  migration constant text := '202610211200_archive_drop_core_documents';
  src_name text;
  arch_name text;
  arch regclass;
  src regclass;
  dropped boolean := false;
  have_archive boolean := false;
  leftover text;
  n bigint;
  recorded bigint;
  comment_text text;
BEGIN
  -- Separate IF: PL/pgSQL plans the whole condition, so the ledger table is referenced only once it exists.
  IF to_regclass('allye_ops.schema_migrations') IS NOT NULL THEN
    SELECT EXISTS (SELECT 1 FROM allye_ops.schema_migrations
                    WHERE migration_id = migration AND file_name = '10_drop.post.sql')
      INTO dropped;
  END IF;

  FOREACH src_name IN ARRAY ARRAY['core_documents', 'user_core_documents'] LOOP
    src := to_regclass(format('public.%I', src_name));
    IF dropped THEN
      IF src IS NOT NULL THEN
        RAISE EXCEPTION 'archive_drop_core_documents verify: public.% still exists after 10_drop.post.sql', src_name;
      END IF;
    ELSIF src IS NOT NULL THEN
      -- Restored by down.sql (or not dropped yet): same posture as the other public tables, RLS on and
      -- nothing for PostgREST roles (the API connects as the table owner).
      IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = src) THEN
        RAISE EXCEPTION 'archive_drop_core_documents verify: public.% has row level security disabled', src_name;
      END IF;
      SELECT string_agg(r.rolname, ', ') INTO leftover
        FROM pg_roles r
       WHERE r.rolname IN ('anon', 'authenticated', 'service_role')
         AND (has_table_privilege(r.oid, src, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
              OR has_any_column_privilege(r.oid, src, 'SELECT, INSERT, UPDATE, REFERENCES'));
      IF leftover IS NOT NULL THEN
        RAISE EXCEPTION 'archive_drop_core_documents verify: public.% is reachable by PostgREST roles: %', src_name, leftover;
      END IF;
      IF EXISTS (SELECT 1 FROM aclexplode((SELECT c.relacl FROM pg_class c WHERE c.oid = src)) x WHERE x.grantee = 0) THEN
        RAISE EXCEPTION 'archive_drop_core_documents verify: public.% is granted to PUBLIC', src_name;
      END IF;
    END IF;
  END LOOP;

  FOREACH arch_name IN ARRAY ARRAY['archived_core_documents', 'archived_user_core_documents'] LOOP
    arch := to_regclass(format('allye_ops.%I', arch_name));
    IF arch IS NULL THEN
      RAISE NOTICE 'archive_drop_core_documents verify: allye_ops.% does not exist (database without the source table)', arch_name;
      CONTINUE;
    END IF;
    have_archive := true;

    IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = arch) THEN
      RAISE EXCEPTION 'archive_drop_core_documents verify: allye_ops.% has row level security disabled', arch_name;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = arch) THEN
      RAISE EXCEPTION 'archive_drop_core_documents verify: allye_ops.% has policies; it must have none', arch_name;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = arch AND k.contype = 'p'
                      AND k.conkey = ARRAY[(SELECT a.attnum FROM pg_attribute a WHERE a.attrelid = arch AND a.attname = 'id')]) THEN
      RAISE EXCEPTION 'archive_drop_core_documents verify: allye_ops.% has no primary key on id', arch_name;
    END IF;

    -- Table ACL: only the owner and superusers.
    SELECT string_agg(DISTINCT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE r.rolname END || ' ' || x.privilege_type, ', ')
      INTO leftover
      FROM pg_class c
      CROSS JOIN LATERAL aclexplode(c.relacl) x
      LEFT JOIN pg_roles r ON r.oid = x.grantee
     WHERE c.oid = arch
       AND x.grantee <> c.relowner
       AND NOT coalesce(r.rolsuper, false);
    IF leftover IS NOT NULL THEN
      RAISE EXCEPTION 'archive_drop_core_documents verify: privileges on allye_ops.% beyond the owner: %', arch_name, leftover;
    END IF;

    -- Column ACLs: same rule.
    SELECT string_agg(DISTINCT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE r.rolname END || ' ' || x.privilege_type || '(' || a.attname || ')', ', ')
      INTO leftover
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      CROSS JOIN LATERAL aclexplode(a.attacl) x
      LEFT JOIN pg_roles r ON r.oid = x.grantee
     WHERE a.attrelid = arch
       AND a.attnum > 0
       AND NOT a.attisdropped
       AND x.grantee <> c.relowner
       AND NOT coalesce(r.rolsuper, false);
    IF leftover IS NOT NULL THEN
      RAISE EXCEPTION 'archive_drop_core_documents verify: column privileges on allye_ops.% beyond the owner: %', arch_name, leftover;
    END IF;

    -- PostgREST roles cannot reach the table or any column, through membership or PUBLIC either.
    SELECT string_agg(r.rolname, ', ') INTO leftover
      FROM pg_roles r
     WHERE r.rolname IN ('anon', 'authenticated', 'service_role')
       AND NOT r.rolsuper
       AND (has_table_privilege(r.oid, arch, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
            OR has_any_column_privilege(r.oid, arch, 'SELECT, INSERT, UPDATE, REFERENCES'));
    IF leftover IS NOT NULL THEN
      RAISE EXCEPTION 'archive_drop_core_documents verify: allye_ops.% reachable by PostgREST roles: %', arch_name, leftover;
    END IF;

    -- Counts: the archive must still hold the rows recorded when it was written.
    EXECUTE format('SELECT count(*) FROM allye_ops.%I', arch_name) INTO n;
    comment_text := obj_description(arch, 'pg_class');
    recorded := substring(comment_text FROM 'rows_at_archive=([0-9]+)')::bigint;
    RAISE NOTICE 'archive_drop_core_documents verify: allye_ops.% rows=% rows_at_archive=%', arch_name, n, coalesce(recorded::text, 'unknown');
    IF recorded IS NOT NULL AND n < recorded THEN
      RAISE EXCEPTION 'archive_drop_core_documents verify: allye_ops.% holds % row(s), fewer than the % recorded when it was written', arch_name, n, recorded;
    END IF;
  END LOOP;

  -- Schema ACL (once): only the owner and superusers.
  IF have_archive THEN
    SELECT string_agg(DISTINCT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE r.rolname END || ' ' || x.privilege_type, ', ')
      INTO leftover
      FROM pg_namespace s
      CROSS JOIN LATERAL aclexplode(s.nspacl) x
      LEFT JOIN pg_roles r ON r.oid = x.grantee
     WHERE s.nspname = 'allye_ops'
       AND x.grantee <> s.nspowner
       AND NOT coalesce(r.rolsuper, false);
    IF leftover IS NOT NULL THEN
      RAISE EXCEPTION 'archive_drop_core_documents verify: privileges on schema allye_ops beyond the owner: %', leftover;
    END IF;
    SELECT string_agg(r.rolname, ', ') INTO leftover
      FROM pg_roles r
     WHERE r.rolname IN ('anon', 'authenticated', 'service_role')
       AND NOT r.rolsuper
       AND has_schema_privilege(r.oid, 'allye_ops', 'USAGE, CREATE');
    IF leftover IS NOT NULL THEN
      RAISE EXCEPTION 'archive_drop_core_documents verify: schema allye_ops reachable by PostgREST roles: %', leftover;
    END IF;
  END IF;
END
$$;
