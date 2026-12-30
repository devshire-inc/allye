-- allye:no-transaction
-- allye:lock-timeout=5s
-- 202612291200_plans_and_usage_limits / 05_memories_index.sql: phase pre, statement by statement (CONCURRENTLY), so
-- saving memories is not blocked. ALY-342 NFR-01: the count of an organization's current memories. It holds every column
-- that count reads, so the count does not read the table (17 ms instead of about 60 ms for 100,000 memories). An interrupted
-- build leaves an INVALID index that IF NOT EXISTS would skip, so it is dropped first.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_index i
              WHERE i.indexrelid = to_regclass('public.memories_current_per_tenant_idx') AND NOT i.indisvalid) THEN
    DROP INDEX public."memories_current_per_tenant_idx";
  END IF;
END
$$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS "memories_current_per_tenant_idx"
  ON public."memories"("tenant_id", "archived_at", "invalidated_at", "scope", "team_id", "user_id");
