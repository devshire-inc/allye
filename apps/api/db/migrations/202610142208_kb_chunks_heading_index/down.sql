-- 202610142208_kb_chunks_heading_index: manual rollback only, never run by CI. Must undo every pre/post file of this folder.
-- Roll the app back FIRST (railway rollback): the build of ALY-54.16 reads and writes kb_chunks.heading_index
-- in every chunk write and every search, so it fails on both once the column is gone.
-- The post file only marked pages for re-index (index_dirty_at / index_attempts); there is nothing to undo:
-- the sweeper of the previous build re-indexes them and clears the marks (rows unchanged, no re-embedding).
-- Dropping the column loses the stored indexes; re-applying the folder adds it back NULL and the post file
-- marks the pages again (one more backfill pass).
ALTER TABLE public."kb_chunks" DROP COLUMN IF EXISTS "heading_index";
