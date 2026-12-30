-- 202610142208_kb_chunks_heading_index / verify.sql: runs after the pre phase and after the post phase of this
-- folder (inside a rolled-back transaction); must RAISE on failure.
-- Checks the column only. It does not require that no page with NULL-index chunks is left unmarked: after
-- the pre phase (before the post file) such pages are expected, and an old instance still draining may
-- write NULL-index chunks for a short while; the post file and the sweeper take care of them.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'kb_chunks'
                    AND column_name = 'heading_index' AND data_type = 'integer'
                    AND is_nullable = 'YES' AND column_default IS NULL) THEN
    RAISE EXCEPTION 'kb_chunks_heading_index verify failed: kb_chunks.heading_index must be a nullable integer without default';
  END IF;
END
$$;
