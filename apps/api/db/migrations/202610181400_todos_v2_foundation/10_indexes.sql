-- allye:no-transaction
-- allye:lock-timeout=5s
-- 202610181400_todos_v2_foundation / 10_indexes.sql: phase pre, statement by statement (CONCURRENTLY).
-- ALY-144.2 (D-03, NFR-01, NFR-02): indexes for the bucket-style filters and the manual order, plus the
-- UNIQUE (id, user_id) that later child tables use for composite foreign keys (checklist rows).
-- Idempotent: an interrupted CONCURRENTLY build leaves an INVALID index that `IF NOT EXISTS` would skip,
-- so the first statement drops invalid leftovers of exactly these names. Names of the two non-partial
-- indexes mirror `prisma migrate diff`; the two partial ones are skipped by Prisma introspection (as for
-- the kb partial indexes of 202610112000), so they are not in prisma/schema.prisma.

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT c.relname
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND NOT i.indisvalid
       AND c.relname IN ('todo_items_id_user_id_key',
                         'todo_items_user_id_position_id_idx',
                         'todo_items_user_id_scheduled_for_open_idx',
                         'todo_items_user_id_closed_at_closed_idx')
  LOOP
    EXECUTE format('DROP INDEX public.%I', r.relname);
  END LOOP;
END
$$;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "todo_items_id_user_id_key" ON public."todo_items"("id", "user_id");

CREATE INDEX CONCURRENTLY IF NOT EXISTS "todo_items_user_id_position_id_idx" ON public."todo_items"("user_id", "position", "id");

CREATE INDEX CONCURRENTLY IF NOT EXISTS "todo_items_user_id_scheduled_for_open_idx"
  ON public."todo_items"("user_id", "scheduled_for") WHERE "status" IN ('pending', 'in_progress');

CREATE INDEX CONCURRENTLY IF NOT EXISTS "todo_items_user_id_closed_at_closed_idx"
  ON public."todo_items"("user_id", "closed_at" DESC, "id" DESC) WHERE "status" IN ('completed', 'cancelled');
