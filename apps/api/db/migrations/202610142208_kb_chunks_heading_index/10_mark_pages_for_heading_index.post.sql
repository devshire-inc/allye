-- 202610142208_kb_chunks_heading_index / 10_mark_pages_for_heading_index.post.sql: phase post (after the new
-- build answers /health; own transaction).
-- allye:lock-timeout=5s
-- ALY-54.16 (D-04): chunks written before kb_chunks.heading_index existed (and by the old build while it
-- drained) have a NULL index, so their search hits answer heading_index null. This file marks every LIVE
-- page that has such a chunk for re-index, set-based in one statement, exactly like the core marking
-- (index_dirty_at = the UTC database clock, index_attempts = 0). The new build's sweeper then re-chunks
-- the page: every row keeps its content hash (the hash does not include the heading path or index), so
-- the kept rows only get heading_path and heading_index rewritten, keep their id and their embedding, and
-- nothing is re-embedded.
-- Only CLEAN pages are marked (index_dirty_at IS NULL): a page that is already dirty will be re-indexed
-- anyway and keeps its mark and attempts (an exhausted page is not given new attempts; it gets the index
-- with its next edit). Trashed pages are hidden from search and left alone. Idempotent: a re-run marks only
-- what still has a NULL index; it raises one NOTICE with the count.
-- Never waits on a page row: the candidates are locked FOR NO KEY UPDATE SKIP LOCKED (the lock the UPDATE
-- itself takes, so chunk inserts that only KEY SHARE the page are not blocked either). A page whose row is
-- held at that instant (a save or a re-index in flight) is skipped: a straggler that answers null until its
-- next re-index (allowed by the contract; the save or re-index holding it usually writes the index anyway).
-- Safe to arrive late (post rule): until it runs, hits of old chunks answer heading_index null.
-- SIZING GUARD: sized for PROD 2026-10-14 (933 pages, largest tenant 294); re-check the sizing (window and
-- single-statement lock time) before reusing this pattern on a larger KB. The backfill window is about
-- max(largest_tenant_pages / 5, total_pages / 20) minutes (sweeper caps: 5 per tenant, 20 per tick, one
-- tick per minute), about 60 minutes for that sizing; this statement holds its row locks well under 2 s.

DO $$
DECLARE
  marked integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'kb_chunks'
                    AND column_name = 'heading_index') THEN
    RAISE EXCEPTION 'kb_chunks_heading_index precondition failed: kb_chunks.heading_index is missing (pre phase not applied)';
  END IF;

  WITH candidates AS (
    SELECT cp."tenant_id", cp."id"
      FROM public."kb_pages" cp
     WHERE cp."index_dirty_at" IS NULL
       AND cp."deleted_at" IS NULL
       AND EXISTS (SELECT 1 FROM public."kb_chunks" c
                    WHERE c."tenant_id" = cp."tenant_id" AND c."page_id" = cp."id" AND c."heading_index" IS NULL)
       FOR NO KEY UPDATE OF cp SKIP LOCKED
  ), marked_pages AS (
    UPDATE public."kb_pages" p
       SET "index_dirty_at" = (clock_timestamp() AT TIME ZONE 'UTC'),
           "index_attempts" = 0
      FROM candidates k
     WHERE p."tenant_id" = k."tenant_id" AND p."id" = k."id"
    RETURNING p."id"
  )
  SELECT count(*)::int INTO marked FROM marked_pages;

  RAISE NOTICE 'kb_chunks_heading_index: % live page(s) with chunks lacking heading_index marked for re-index', marked;
END
$$;
