-- 202610141300_drop_legacy_documentation: phase post (after the new build answers /health).
-- allye:statement-timeout=15min
--
-- Step 2/2 (ALY-62, D-13, D-23, BR-03): drop public.documentation_items (its HNSW indexes
-- idx_documentation_items_embedding_hnsw and idx_documentation_items_embedding_v2_hnsw go with it)
-- and the enums DocumentationType and DocumentationStatus.
-- Fails closed, under an ACCESS EXCLUSIVE lock on the source table:
--   - refuses while the archive is missing or any source row is not in it (rows written after
--     00_archive.post.sql ran);
--   - refuses while any row of the source table or of the archive matches the credentialed-URL
--     detector of D-23 (same predicate P as 00_archive.post.sql, raw and joiner-stripped, over every
--     text, varchar and text[] column). Messages carry counts, column names and ids, never values.
-- Fix: rerun the WHOLE body of 00_archive.post.sql by hand (it is already in the ledger; its detector
-- refuses on credentialed rows, then it copies the missing ids), redact any credentialed row it or
-- this file reports (docs/legacy-docs-redaction-runbook.md), then re-run the post phase.
-- Kept: kb_migration_items and kb_migration_folders (which KB page each legacy document became,
-- BR-04), the ClientModule label documentation_items and the ActivityEntityType label document.
-- Idempotent: every step is guarded by to_regclass / IF EXISTS; a re-run, or a database without
-- the source table, finds nothing to check or drop.

DO $$
DECLARE
  -- D-23 SQL predicate P, verbatim, identical in 00_archive.post.sql. The integration spec reads it from both files.
  p constant text := $re$[A-Za-z+.]://[^\x01-\x20)>\]"'<\x60/?#@:]*:(?![0-9]+/)(?:(?![A-Za-z+.]://)[^\x01-\x20)>\]"'<\x60?#@])+@$re$;
  joiners constant text := E'[\\u200C\\u200D]';
  rel text;
  col record;
  expr text;
  cond text;
  hit_cols text[];
  hits bigint;
  total bigint;
  hit_ids text;
  missing bigint;
BEGIN
  IF to_regclass('public.documentation_items') IS NULL THEN
    RAISE NOTICE 'drop_legacy_documentation drop: public.documentation_items does not exist, nothing to drop';
    RETURN;
  END IF;

  -- No reader or writer until the drop commits (SHD-02).
  LOCK TABLE public.documentation_items IN ACCESS EXCLUSIVE MODE;

  IF to_regclass('allye_ops.archived_documentation_items') IS NULL THEN
    RAISE EXCEPTION 'drop_legacy_documentation refused: allye_ops.archived_documentation_items is missing; rerun the whole body of 00_archive.post.sql first, then re-run';
  END IF;
  SELECT count(*) INTO missing
    FROM public.documentation_items s
   WHERE NOT EXISTS (SELECT 1 FROM allye_ops.archived_documentation_items a WHERE a.id = s.id);
  IF missing > 0 THEN
    RAISE EXCEPTION 'drop_legacy_documentation refused: % row(s) of public.documentation_items are not in allye_ops.archived_documentation_items (written after 00_archive.post.sql ran); rerun the whole body of 00_archive.post.sql (detector included), then re-run',
      missing;
  END IF;

  -- D-23 detector over the source and the archive (BR-03).
  FOREACH rel IN ARRAY ARRAY['public.documentation_items', 'allye_ops.archived_documentation_items'] LOOP
    cond := NULL;
    hit_cols := ARRAY[]::text[];
    total := 0;
    hit_ids := NULL;
    FOR col IN
      SELECT a.attname,
             CASE WHEN t.typcategory = 'A' THEN format('array_to_string(%I, E''\n'')', a.attname)
                  ELSE format('%I', a.attname) END AS e
        FROM pg_attribute a
        JOIN pg_type t ON t.oid = a.atttypid
        LEFT JOIN pg_type et ON et.oid = t.typelem AND t.typcategory = 'A'
       WHERE a.attrelid = rel::regclass
         AND a.attnum > 0
         AND NOT a.attisdropped
         AND (t.oid IN ('text'::regtype, 'varchar'::regtype, 'bpchar'::regtype)
              OR et.oid IN ('text'::regtype, 'varchar'::regtype, 'bpchar'::regtype))
       ORDER BY a.attnum
    LOOP
      expr := format('(%1$s ~ $1 OR regexp_replace(%1$s, $2, '''', ''g'') ~ $1)', col.e);
      EXECUTE format('SELECT count(*) FROM %s WHERE %s', rel, expr) INTO hits USING p, joiners;
      IF hits > 0 THEN
        hit_cols := hit_cols || format('%s (%s row(s))', col.attname, hits);
      END IF;
      cond := coalesce(cond || ' OR ', '') || expr;
    END LOOP;

    IF cond IS NOT NULL THEN
      EXECUTE format('SELECT count(*), string_agg(id, '', '' ORDER BY id) FILTER (WHERE rn <= 20)
                        FROM (SELECT id, row_number() OVER (ORDER BY id) AS rn FROM %s WHERE %s) m', rel, cond)
        INTO total, hit_ids USING p, joiners;
    END IF;
    IF total > 0 THEN
      RAISE EXCEPTION 'drop_legacy_documentation refused: % row(s) of % match the credentialed-URL detector (D-23) in: %; first ids: %. Nothing was dropped. Redact them (docs/legacy-docs-redaction-runbook.md; in the archive, by hand), then re-run',
        total, rel, array_to_string(hit_cols, ', '), hit_ids;
    END IF;
  END LOOP;
END
$$;

-- No table outside documentation_items references it (its foreign keys point to users / teams /
-- tenants and to itself), so RESTRICT is enough and aborts on any surprise. Its indexes, including
-- both HNSW indexes, and its RLS go with it.
DROP TABLE IF EXISTS public.documentation_items RESTRICT;

-- Leftovers only (normally already gone with the table).
DROP INDEX IF EXISTS public.idx_documentation_items_embedding_hnsw, public.idx_documentation_items_embedding_v2_hnsw RESTRICT;

DROP TYPE IF EXISTS public."DocumentationType", public."DocumentationStatus" RESTRICT;
