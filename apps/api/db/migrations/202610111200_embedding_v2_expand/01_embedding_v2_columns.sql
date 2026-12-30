-- 202610111200_embedding_v2_expand / 01_embedding_v2_columns.sql: phase pre (own transaction).
-- allye:lock-timeout=5s
-- ALY-38.2 (AC-02, AC-06, BR-02, D-58): v2 embedding columns next to the v1 ones, no backfill here.
-- Mirrors `prisma migrate diff` for the v2 fields of Memory, DocumentationItem and ApiEndpointEmbedding.
-- Additive and catalog-only: nullable columns without default, the old build never reads them.
-- The v1 embedding column is untouched; only the stale model default is replaced (new inserts only).

ALTER TABLE public."memories"
  ADD COLUMN IF NOT EXISTS "embedding_v2" vector(768),
  ADD COLUMN IF NOT EXISTS "embedding_model_v2" VARCHAR(50),
  ADD COLUMN IF NOT EXISTS "embedded_at_v2" TIMESTAMP(3);

ALTER TABLE public."documentation_items"
  ADD COLUMN IF NOT EXISTS "embedding_v2" vector(768),
  ADD COLUMN IF NOT EXISTS "embedding_model_v2" VARCHAR(50),
  ADD COLUMN IF NOT EXISTS "embedded_at_v2" TIMESTAMP(3);

ALTER TABLE public."api_endpoint_embeddings"
  ADD COLUMN IF NOT EXISTS "embedding_v2" vector(768),
  ADD COLUMN IF NOT EXISTS "embedding_model_v2" VARCHAR(50),
  ADD COLUMN IF NOT EXISTS "embedded_at_v2" TIMESTAMP(3);

ALTER TABLE public."documentation_items"
  ALTER COLUMN "embedding_model" SET DEFAULT 'gemini-embedding-001';

ALTER TABLE public."api_endpoint_embeddings"
  ALTER COLUMN "embedding_model" SET DEFAULT 'gemini-embedding-001';
