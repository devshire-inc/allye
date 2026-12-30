-- 202610141300_drop_legacy_documentation: phase post (after the new build answers /health).
-- allye:statement-timeout=15min
--
-- Step 1/2 of the legacy documentation removal (ALY-62, D-13, D-18, D-23, BR-03): copy every
-- public.documentation_items row into allye_ops.archived_documentation_items before
-- 10_drop.post.sql drops the table. One archive row per source row, same column names, every column
-- except the vector columns embedding and embedding_v2 (derived data); enum columns are stored as
-- text (text[] for enum arrays) so the archive does not depend on the enum types dropped next.
--
-- Fails closed BEFORE copying anything: while any row matches the credentialed-URL detector of D-23
-- in any text, varchar or text[] column, the file raises (row count, column names and legacy ids
-- only; never a value) and the archive is not written. The predicate P below is a deliberate
-- superset of the guard's TS rule (see README.md): a false refusal is possible, a missed credential
-- is not. Fix: redact the rows (docs/legacy-docs-redaction-runbook.md), then re-run. The table is
-- locked against writes (SHARE ROW EXCLUSIVE) for the scan and the copy.
--
-- Idempotent: the archive is created empty if missing and filled with the rows whose id is not
-- archived yet. A database without public.documentation_items (created from the new schema) skips
-- every step. allye_ops is not exposed by PostgREST; the archive gets REVOKE ALL from PUBLIC, anon,
-- authenticated and service_role (each role only when it exists), then from every other non-owner,
-- non-superuser grantee found in its table or column ACLs, and no RLS.

DO $$
DECLARE
  -- D-23 SQL predicate P, verbatim, identical in 10_drop.post.sql. The integration spec reads it from both files.
  p constant text := $re$[A-Za-z+.]://[^\x01-\x20)>\]"'<\x60/?#@:]*:(?![0-9]+/)(?:(?![A-Za-z+.]://)[^\x01-\x20)>\]"'<\x60?#@])+@$re$;
  joiners constant text := E'[\\u200C\\u200D]';
  col record;
  expr text;
  cond text;
  hit_cols text[] := ARRAY[]::text[];
  hits bigint;
  total bigint := 0;
  hit_ids text;
  col_list text;
  role_name text;
  copied bigint;
  grant_row record;
BEGIN
  IF to_regclass('public.documentation_items') IS NULL THEN
    RAISE NOTICE 'drop_legacy_documentation archive: public.documentation_items does not exist, nothing to archive';
    RETURN;
  END IF;

  -- Writers wait until this file commits, so no row escapes the scan and the copy (SHD-02).
  LOCK TABLE public.documentation_items IN SHARE ROW EXCLUSIVE MODE;

  -- 1. Detector refusal (D-23): every text, varchar and text[]/varchar[] column, raw and joiner-stripped.
  cond := NULL;
  FOR col IN
    SELECT a.attname,
           CASE WHEN t.typcategory = 'A' THEN format('array_to_string(%I, E''\n'')', a.attname)
                ELSE format('%I', a.attname) END AS e
      FROM pg_attribute a
      JOIN pg_type t ON t.oid = a.atttypid
      LEFT JOIN pg_type et ON et.oid = t.typelem AND t.typcategory = 'A'
     WHERE a.attrelid = 'public.documentation_items'::regclass
       AND a.attnum > 0
       AND NOT a.attisdropped
       AND (t.oid IN ('text'::regtype, 'varchar'::regtype, 'bpchar'::regtype)
            OR et.oid IN ('text'::regtype, 'varchar'::regtype, 'bpchar'::regtype))
     ORDER BY a.attnum
  LOOP
    expr := format('(%1$s ~ $1 OR regexp_replace(%1$s, $2, '''', ''g'') ~ $1)', col.e);
    EXECUTE format('SELECT count(*) FROM public.documentation_items WHERE %s', expr) INTO hits USING p, joiners;
    IF hits > 0 THEN
      hit_cols := hit_cols || format('%s (%s row(s))', col.attname, hits);
    END IF;
    cond := coalesce(cond || ' OR ', '') || expr;
  END LOOP;

  IF cond IS NOT NULL THEN
    EXECUTE format('SELECT count(*), string_agg(id, '', '' ORDER BY id) FILTER (WHERE rn <= 20)
                      FROM (SELECT id, row_number() OVER (ORDER BY id) AS rn
                              FROM public.documentation_items WHERE %s) m', cond)
      INTO total, hit_ids USING p, joiners;
  END IF;
  IF total > 0 THEN
    RAISE EXCEPTION 'drop_legacy_documentation refused: % documentation_items row(s) match the credentialed-URL detector (D-23) in: %; first ids: %. Nothing was archived. Redact them (docs/legacy-docs-redaction-runbook.md), then re-run',
      total, array_to_string(hit_cols, ', '), hit_ids;
  END IF;

  -- 2. Archive structure: every column except the vectors, enums as text (D-18).
  SELECT string_agg(
           CASE
             WHEN t.typtype = 'e' THEN format('%I::text AS %I', a.attname, a.attname)
             WHEN et.typtype = 'e' THEN format('%I::text[] AS %I', a.attname, a.attname)
             ELSE format('%I', a.attname)
           END, ', ' ORDER BY a.attnum)
    INTO col_list
    FROM pg_attribute a
    JOIN pg_type t ON t.oid = a.atttypid
    LEFT JOIN pg_type et ON et.oid = t.typelem AND t.typcategory = 'A'
   WHERE a.attrelid = 'public.documentation_items'::regclass
     AND a.attnum > 0
     AND NOT a.attisdropped
     AND a.attname NOT IN ('embedding', 'embedding_v2');

  IF col_list IS NULL OR col_list NOT LIKE 'id%' THEN
    RAISE EXCEPTION 'drop_legacy_documentation archive: public.documentation_items has no leading id column (columns: %)', col_list;
  END IF;

  CREATE SCHEMA IF NOT EXISTS allye_ops;
  REVOKE ALL ON SCHEMA allye_ops FROM PUBLIC;

  EXECUTE format('CREATE TABLE IF NOT EXISTS allye_ops.archived_documentation_items AS SELECT %s FROM public.documentation_items WITH NO DATA',
                 col_list);

  -- 3. Missing ids only.
  EXECUTE format(
    'INSERT INTO allye_ops.archived_documentation_items SELECT %s FROM public.documentation_items s '
    'WHERE NOT EXISTS (SELECT 1 FROM allye_ops.archived_documentation_items a WHERE a.id = s.id)',
    col_list);
  GET DIAGNOSTICS copied = ROW_COUNT;
  RAISE NOTICE 'drop_legacy_documentation archive: % row(s) copied from public.documentation_items to allye_ops.archived_documentation_items',
    copied;

  COMMENT ON TABLE allye_ops.archived_documentation_items IS
    'Archive of public.documentation_items (all rows, without embedding / embedding_v2, enums as text), written by db/migrations/202610141300_drop_legacy_documentation before the drop.';

  -- 4. No grants (D-18).
  REVOKE ALL ON TABLE allye_ops.archived_documentation_items FROM PUBLIC;
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE allye_ops.archived_documentation_items FROM %I', role_name);
    END IF;
  END LOOP;
  -- Any other grantee (e.g. from global default ACLs such as Supabase's), table and column level,
  -- except the owner and superusers. PUBLIC (grantee 0) is covered by the REVOKE above for the table.
  FOR grant_row IN
    SELECT DISTINCT r.rolname
      FROM pg_class c
      CROSS JOIN LATERAL aclexplode(c.relacl) x
      JOIN pg_roles r ON r.oid = x.grantee
     WHERE c.oid = 'allye_ops.archived_documentation_items'::regclass
       AND x.grantee <> c.relowner
       AND NOT r.rolsuper
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE allye_ops.archived_documentation_items FROM %I', grant_row.rolname);
  END LOOP;
  FOR grant_row IN
    SELECT DISTINCT a.attname, x.grantee, r.rolname
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      CROSS JOIN LATERAL aclexplode(a.attacl) x
      LEFT JOIN pg_roles r ON r.oid = x.grantee
     WHERE a.attrelid = 'allye_ops.archived_documentation_items'::regclass
       AND a.attnum > 0
       AND NOT a.attisdropped
       AND x.grantee <> c.relowner
       AND NOT coalesce(r.rolsuper, false)
  LOOP
    EXECUTE format('REVOKE ALL (%I) ON TABLE allye_ops.archived_documentation_items FROM %s', grant_row.attname,
                   CASE WHEN grant_row.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(grant_row.rolname) END);
  END LOOP;
END
$$;
