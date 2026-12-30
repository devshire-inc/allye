-- 202610211200_archive_drop_core_documents: phase post (after the new build answers /health).
-- allye:lock-timeout=10s
-- allye:statement-timeout=5min
--
-- Step 1/2 of the Core Documents retirement (ALY-173, epic ALY-168; BR-02, AC-01, AC-05, D-05): copy
-- every row of public.core_documents and public.user_core_documents (all columns, metadata included)
-- into allye_ops.archived_core_documents and allye_ops.archived_user_core_documents before
-- 10_drop.post.sql drops the two tables. Follows 202610141300_drop_legacy_documentation.
--
-- Archive structure: CREATE TABLE ... (LIKE source, PRIMARY KEY (id)): same column names and types,
-- NOT NULL kept, no defaults, no foreign keys, no other index. The copy lists the columns explicitly.
-- Writers wait (SHARE ROW EXCLUSIVE) until this file commits, so no row escapes the copy.
--
-- Access: the archive holds personal free text, so only the owner and superusers may touch it.
-- REVOKE ALL from PUBLIC and, when they exist, anon / authenticated / service_role; then every other
-- non-owner, non-superuser grantee found in the table ACL, the column ACLs and the schema ACL is
-- revoked; default privileges of allye_ops are revoked; row level security is enabled with no policies
-- (defence in depth: the owner and superusers bypass it, nobody else is allowed through).
--
-- Credential-like content inside the archived free text is archived verbatim, restricted, on purpose
-- (D-05); the file only prints a report-only COUNT of rows that look like credentials (never a value).
--
-- Idempotent: the archive is created if missing and filled with the ids it does not hold yet. A
-- database without a source table (built from the new prisma/schema.prisma) skips that table.
-- Rows whose id is already archived are not rewritten: 10_drop.post.sql compares every column and
-- refuses to drop when a source row differs from its archived copy.

DO $$
DECLARE
  -- Report-only detector (D-05): credentialed URL (same predicate P as 202610141300_drop_legacy_documentation),
  -- key=value secrets, private key blocks and well-known token prefixes. A count, never a value.
  p constant text := $re$[A-Za-z+.]://[^\x01-\x20)>\]"'<\x60/?#@:]*:(?![0-9]+/)(?:(?![A-Za-z+.]://)[^\x01-\x20)>\]"'<\x60?#@])+@$re$;
  kv constant text := $re$(api[_-]?key|secret|token|passw(or)?d)[[:space:]]*[:=][[:space:]]*[^[:space:]]{8,}$re$;
  pk constant text := $re$-----BEGIN [A-Z ]*PRIVATE KEY-----|(sk|pk|ghp|gho|ghs|xox[abp])[-_][A-Za-z0-9_-]{16,}$re$;
  src_name text;
  arch_name text;
  src_oid regclass;
  arch_oid regclass;
  existing text[] := ARRAY[]::text[];
  col_list text;
  src_n bigint;
  copied bigint;
  arch_n bigint;
  suspects bigint;
  role_name text;
  grant_row record;
BEGIN
  FOREACH src_name IN ARRAY ARRAY['core_documents', 'user_core_documents'] LOOP
    IF to_regclass(format('public.%I', src_name)) IS NOT NULL THEN
      existing := existing || src_name;
    ELSE
      RAISE NOTICE 'archive_drop_core_documents archive: public.% does not exist, nothing to archive', src_name;
    END IF;
  END LOOP;
  IF array_length(existing, 1) IS NULL THEN
    RETURN;
  END IF;

  -- Writers wait until this file commits, so no row escapes the copy (both sources, one statement).
  EXECUTE format('LOCK TABLE %s IN SHARE ROW EXCLUSIVE MODE',
                 (SELECT string_agg(format('public.%I', n), ', ' ORDER BY n DESC) FROM unnest(existing) AS n));

  CREATE SCHEMA IF NOT EXISTS allye_ops;
  REVOKE ALL ON SCHEMA allye_ops FROM PUBLIC;
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA allye_ops FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA allye_ops REVOKE ALL ON TABLES FROM %I', role_name);
    END IF;
  END LOOP;
  ALTER DEFAULT PRIVILEGES IN SCHEMA allye_ops REVOKE ALL ON TABLES FROM PUBLIC;
  -- Any other schema grantee except the owner and superusers.
  FOR grant_row IN
    SELECT DISTINCT r.rolname
      FROM pg_namespace n
      CROSS JOIN LATERAL aclexplode(n.nspacl) x
      JOIN pg_roles r ON r.oid = x.grantee
     WHERE n.nspname = 'allye_ops'
       AND x.grantee <> n.nspowner
       AND NOT r.rolsuper
  LOOP
    RAISE NOTICE 'archive_drop_core_documents archive: revoking schema allye_ops privileges from %', grant_row.rolname;
    EXECUTE format('REVOKE ALL ON SCHEMA allye_ops FROM %I', grant_row.rolname);
  END LOOP;

  FOREACH src_name IN ARRAY existing LOOP
    arch_name := 'archived_' || src_name;
    src_oid := format('public.%I', src_name)::regclass;

    -- 1. Structure: same columns and types, no FKs and no indexes, but a primary key on id.
    EXECUTE format('CREATE TABLE IF NOT EXISTS allye_ops.%I (LIKE public.%I, PRIMARY KEY (id))', arch_name, src_name);
    arch_oid := format('allye_ops.%I', arch_name)::regclass;

    -- 2. Copy the ids the archive does not hold yet, every column listed by name.
    SELECT string_agg(format('%I', a.attname), ', ' ORDER BY a.attnum)
      INTO col_list
      FROM pg_attribute a
     WHERE a.attrelid = src_oid AND a.attnum > 0 AND NOT a.attisdropped;
    EXECUTE format(
      'INSERT INTO allye_ops.%1$I (%2$s) SELECT %2$s FROM public.%3$I s '
      'WHERE NOT EXISTS (SELECT 1 FROM allye_ops.%1$I a WHERE a.id = s.id)',
      arch_name, col_list, src_name);
    GET DIAGNOSTICS copied = ROW_COUNT;
    EXECUTE format('SELECT count(*) FROM public.%I', src_name) INTO src_n;
    EXECUTE format('SELECT count(*) FROM allye_ops.%I', arch_name) INTO arch_n;
    RAISE NOTICE 'archive_drop_core_documents archive: public.% rows=% archived_now=% archive_rows=%',
      src_name, src_n, copied, arch_n;
    EXECUTE format('COMMENT ON TABLE allye_ops.%I IS %L', arch_name,
      format('Archive of public.%s (all columns, metadata included) written by db/migrations/202610211200_archive_drop_core_documents before the drop. rows_at_archive=%s. Personal free text: owner only, kept 30 days after the PROD drop (docs/runbooks/core-documents-archive.md).',
             src_name, arch_n));

    -- 3. Report-only credential-like count (D-05): rows, never values.
    BEGIN
      EXECUTE format(
        'SELECT count(*) FROM allye_ops.%I WHERE (coalesce(content, '''') || E''\n'' || coalesce(metadata, '''')) ~ $1 '
        'OR (coalesce(content, '''') || E''\n'' || coalesce(metadata, '''')) ~* $2 '
        'OR (coalesce(content, '''') || E''\n'' || coalesce(metadata, '''')) ~ $3', arch_name)
        INTO suspects USING p, kv, pk;
      RAISE NOTICE 'archive_drop_core_documents archive: allye_ops.% holds % row(s) with credential-like text (report only, archived verbatim and restricted, D-05)',
        arch_name, suspects;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'archive_drop_core_documents archive: credential-like report skipped for allye_ops.% (%)', arch_name, SQLERRM;
    END;

    -- 4. No access for anyone but the owner and superusers (BR-02).
    EXECUTE format('REVOKE ALL ON TABLE allye_ops.%I FROM PUBLIC', arch_name);
    FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
        EXECUTE format('REVOKE ALL ON TABLE allye_ops.%I FROM %I', arch_name, role_name);
      END IF;
    END LOOP;
    -- Any other grantee (e.g. from global default ACLs), table and column level, except the owner
    -- and superusers. PUBLIC (grantee 0) is covered by the REVOKE above for the table.
    FOR grant_row IN
      SELECT DISTINCT r.rolname
        FROM pg_class c
        CROSS JOIN LATERAL aclexplode(c.relacl) x
        JOIN pg_roles r ON r.oid = x.grantee
       WHERE c.oid = arch_oid
         AND x.grantee <> c.relowner
         AND NOT r.rolsuper
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE allye_ops.%I FROM %I', arch_name, grant_row.rolname);
    END LOOP;
    FOR grant_row IN
      SELECT DISTINCT a.attname, x.grantee, r.rolname
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        CROSS JOIN LATERAL aclexplode(a.attacl) x
        LEFT JOIN pg_roles r ON r.oid = x.grantee
       WHERE a.attrelid = arch_oid
         AND a.attnum > 0
         AND NOT a.attisdropped
         AND x.grantee <> c.relowner
         AND NOT coalesce(r.rolsuper, false)
    LOOP
      EXECUTE format('REVOKE ALL (%I) ON TABLE allye_ops.%I FROM %s', grant_row.attname, arch_name,
                     CASE WHEN grant_row.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(grant_row.rolname) END);
    END LOOP;

    -- 5. Defence in depth: RLS on, no policies.
    EXECUTE format('ALTER TABLE allye_ops.%I ENABLE ROW LEVEL SECURITY', arch_name);
  END LOOP;
END
$$;
