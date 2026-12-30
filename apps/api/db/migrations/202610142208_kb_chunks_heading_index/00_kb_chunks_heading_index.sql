-- 202610142208_kb_chunks_heading_index / 00_kb_chunks_heading_index.sql: phase pre (own transaction).
-- allye:lock-timeout=5s
-- ALY-54.16 (AC-07, BR-03, D-04): the zero-based occurrence index of a chunk's heading path among the
-- identical outline paths of its page, stored per chunk so a search hit carries the index the section
-- routes accept. Mirrors `prisma migrate diff` for KbChunk.heading_index (Int?).
-- Additive only: a nullable integer column without default (a catalog-only change, no table rewrite),
-- no backfill here, no NOT NULL, no index. The build being replaced never reads it and keeps inserting
-- chunks without it (NULL); the post file of this folder marks the pages whose chunks have a NULL index
-- so the new build's sweeper writes it.

DO $$
BEGIN
  IF to_regclass('public.kb_chunks') IS NULL THEN
    RAISE EXCEPTION 'kb_chunks_heading_index precondition failed: kb_chunks is missing';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'kb_chunks'
                AND column_name = 'heading_index') THEN
    RAISE EXCEPTION 'kb_chunks_heading_index drift guard: column kb_chunks.heading_index already exists';
  END IF;
END
$$;

-- AlterTable
ALTER TABLE public."kb_chunks" ADD COLUMN "heading_index" INTEGER;
