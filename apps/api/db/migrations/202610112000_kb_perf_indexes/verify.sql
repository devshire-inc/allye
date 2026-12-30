-- 202610112000_kb_perf_indexes: runs after the pre phase of this folder, inside a rolled-back
-- transaction. Must RAISE on failure. Structural checks only (catalog columns, partial, non-unique):
-- no matching of pg_get_indexdef text, whose rendering of predicates and casts is version dependent.
DO $$
DECLARE
  r record;
  cols text;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('kb_pages_trashed_deleted_at_idx',     'kb_pages',       'deleted_at,id'),
      ('kb_attachments_ready_created_at_idx', 'kb_attachments', 'created_at,id'),
      ('kb_attachments_pending_id_idx',       'kb_attachments', 'id')
    ) AS t(idx, tbl, cols)
  LOOP
    SELECT string_agg(a.attname, ',' ORDER BY k.ord) INTO cols
      FROM pg_index i
      JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord) ON true
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
     WHERE i.indexrelid = to_regclass('public.' || quote_ident(r.idx))
       AND i.indrelid = to_regclass('public.' || quote_ident(r.tbl))
       AND NOT i.indisunique AND i.indpred IS NOT NULL;
    IF cols IS NULL THEN
      RAISE EXCEPTION 'kb_perf_indexes verify: % missing, not on %, unique or not partial', r.idx, r.tbl;
    END IF;
    IF cols <> r.cols THEN
      RAISE EXCEPTION 'kb_perf_indexes verify: % has unexpected columns: %', r.idx, cols;
    END IF;
  END LOOP;
END
$$;
