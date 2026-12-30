-- 202610121200_kb_chunks_tenant_tsv / 00_kb_chunks_tenant_tsv.sql: phase pre, no transaction.
-- allye:no-transaction
-- allye:lock-timeout=30s
-- allye:statement-timeout=30min
-- ALY-43.3 (SHD-07): composite GIN (tenant_id, tsv) so the planner can start a search from the postings
-- of ONE tenant instead of the global posting list of kb_chunks_tsv_idx (which has no tenant column).
-- PARTIAL on purpose, with a trivially true predicate (tenant_id is NOT NULL, and `tenant_id = $1` implies
-- it, so the planner can use the index): `prisma migrate diff` filters partial indexes out of its
-- introspection (indpred IS NOT NULL), exactly as for 202610112000_kb_perf_indexes, and Prisma cannot declare
-- a Gin index on a text column (P1012), so the drift gate stays clean with prisma/schema.prisma untouched.
-- Additive: the old index stays, the old build ignores the new one. btree_gin supplies the GIN operator
-- class for the text column tenant_id. CONCURRENTLY does not block writes; kb_chunks is empty in PROD today.
-- Every statement is idempotent: the runner executes a no-transaction file statement by statement and a
-- re-run starts the file again.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'btree_gin')
     AND NOT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'btree_gin') THEN
    RAISE EXCEPTION 'kb_chunks_tenant_tsv precondition failed: the btree_gin extension is neither installed nor available on this database';
  END IF;
END
$$;

CREATE EXTENSION IF NOT EXISTS btree_gin;

-- Self-healing: a failed or cancelled CREATE INDEX CONCURRENTLY leaves an INVALID index that IF NOT
-- EXISTS would skip. Drop only such a leftover of this table (an invalid index is never used) so the CREATE rebuilds it.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
               JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public' AND c.relname = 'kb_chunks_tenant_tsv_idx'
                AND i.indrelid = 'public.kb_chunks'::regclass
                AND NOT i.indisvalid) THEN
    DROP INDEX public."kb_chunks_tenant_tsv_idx";
  END IF;
END
$$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS "kb_chunks_tenant_tsv_idx" ON public."kb_chunks" USING gin ("tenant_id", "tsv") WHERE "tenant_id" IS NOT NULL;
