-- 202610111200_embedding_v2_expand / 02_embedding_v2_indexes.sql: phase pre, no transaction.
-- allye:no-transaction
-- allye:lock-timeout=60s
-- allye:statement-timeout=30min
-- ALY-38.2 (AC-02, D-58): HNSW cosine indexes on the v2 columns, built before any backfill so the
-- columns are all NULL and the build is cheap. CONCURRENTLY does not block writes.
-- Self-healing: a failed or cancelled CREATE INDEX CONCURRENTLY leaves an INVALID index that
-- IF NOT EXISTS would skip. Each DO block below drops only such an invalid leftover (an invalid
-- index is never used by queries) so the following CREATE rebuilds it. Valid indexes are untouched.
-- Dimension 768 is below the pgvector HNSW limit of 2000, so a plain vector index is valid.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
               JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public' AND c.relname = 'idx_memories_embedding_v2_hnsw'
                AND NOT i.indisvalid) THEN
    DROP INDEX public.idx_memories_embedding_v2_hnsw;
  END IF;
END
$$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_memories_embedding_v2_hnsw
  ON public."memories" USING hnsw ("embedding_v2" vector_cosine_ops);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
               JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public' AND c.relname = 'idx_documentation_items_embedding_v2_hnsw'
                AND NOT i.indisvalid) THEN
    DROP INDEX public.idx_documentation_items_embedding_v2_hnsw;
  END IF;
END
$$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documentation_items_embedding_v2_hnsw
  ON public."documentation_items" USING hnsw ("embedding_v2" vector_cosine_ops);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
               JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public' AND c.relname = 'idx_api_endpoint_embeddings_embedding_v2_hnsw'
                AND NOT i.indisvalid) THEN
    DROP INDEX public.idx_api_endpoint_embeddings_embedding_v2_hnsw;
  END IF;
END
$$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_api_endpoint_embeddings_embedding_v2_hnsw
  ON public."api_endpoint_embeddings" USING hnsw ("embedding_v2" vector_cosine_ops);
