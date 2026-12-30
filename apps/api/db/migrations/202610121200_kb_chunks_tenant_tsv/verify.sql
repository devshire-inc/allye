-- 202610121200_kb_chunks_tenant_tsv: runs after the pre phase of this folder. Must RAISE on failure.
-- Structural catalog checks only (no pg_get_indexdef text). indisvalid/indisready catch a half-built
-- CREATE INDEX CONCURRENTLY.
DO $$
DECLARE
  idx oid := to_regclass('public.kb_chunks_tenant_tsv_idx');
  r record;
  cols text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'btree_gin') THEN
    RAISE EXCEPTION 'kb_chunks_tenant_tsv verify: extension btree_gin is not installed';
  END IF;
  IF idx IS NULL THEN
    RAISE EXCEPTION 'kb_chunks_tenant_tsv verify: kb_chunks_tenant_tsv_idx is missing';
  END IF;
  SELECT i.indisvalid, i.indisready, i.indisunique, i.indpred IS NOT NULL AS partial,
         i.indrelid = to_regclass('public.kb_chunks') AS on_chunks, am.amname
    INTO r
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_am am ON am.oid = c.relam
   WHERE i.indexrelid = idx;
  IF NOT r.on_chunks THEN
    RAISE EXCEPTION 'kb_chunks_tenant_tsv verify: index is not on kb_chunks';
  END IF;
  IF r.amname <> 'gin' THEN
    RAISE EXCEPTION 'kb_chunks_tenant_tsv verify: access method is %, expected gin', r.amname;
  END IF;
  IF NOT r.indisvalid OR NOT r.indisready THEN
    RAISE EXCEPTION 'kb_chunks_tenant_tsv verify: index is not valid/ready (half-built CONCURRENTLY build)';
  END IF;
  IF r.indisunique OR NOT r.partial THEN
    RAISE EXCEPTION 'kb_chunks_tenant_tsv verify: index must be non-unique and partial (invisible to the drift gate)';
  END IF;
  SELECT string_agg(a.attname, ',' ORDER BY k.ord) INTO cols
    FROM pg_index i
    JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord) ON true
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
   WHERE i.indexrelid = idx;
  IF cols IS DISTINCT FROM 'tenant_id,tsv' THEN
    RAISE EXCEPTION 'kb_chunks_tenant_tsv verify: unexpected columns: %', cols;
  END IF;
END
$$;
