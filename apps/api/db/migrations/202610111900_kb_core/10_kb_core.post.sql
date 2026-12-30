-- 202610111900_kb_core / 10_kb_core.post.sql: phase post (after the new build answers /health).
-- allye:lock-timeout=5s
-- ALY-42.1 (D-10): HNSW index over kb_chunks.embedding (cosine, same parameters as the existing
-- embedding indexes in prisma/migrate-hnsw-index.ts). It is only used by the vector search spec
-- (release 2), so the app tolerates its absence. The table is new and empty here: a plain
-- transactional CREATE INDEX is enough. HNSW is invisible to the Prisma drift gate, like the other
-- vector indexes.
CREATE INDEX IF NOT EXISTS "kb_chunks_embedding_hnsw_idx" ON public."kb_chunks"
  USING hnsw ("embedding" vector_cosine_ops) WITH (m = 16, ef_construction = 64);
