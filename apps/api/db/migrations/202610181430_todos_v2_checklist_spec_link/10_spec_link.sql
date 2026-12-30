-- allye:no-transaction
-- allye:lock-timeout=5s
-- 202610181430_todos_v2_checklist_spec_link / 10_spec_link.sql: phase pre, statement by statement (CONCURRENTLY).
-- ALY-145.2 (AC-10, BR-04, D-06): optional link from a todo to a spec. Additive and nullable: the build being
-- replaced never reads the column. No backfill. text, like specs.id. A deleted spec detaches its todos
-- (ON DELETE SET NULL); specs are soft-deleted, so this only fires on a hard delete.
-- Idempotent (no transaction): column IF NOT EXISTS, FK guarded by name, and the first statement drops an
-- INVALID leftover of the index that an interrupted CONCURRENTLY build would leave behind.
-- The FK is Prisma's (todo_items_spec_id_fkey, drift gate); the partial index is skipped by Prisma
-- introspection (as for the partial indexes of 202610181400_todos_v2_foundation), so it is not in the schema.

DO $$
DECLARE
  r record;
BEGIN
  IF to_regclass('public.todo_items') IS NULL OR to_regclass('public.specs') IS NULL THEN
    RAISE EXCEPTION 'todos_v2_checklist_spec_link precondition failed: public.todo_items or public.specs is missing';
  END IF;
  FOR r IN
    SELECT c.relname
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND NOT i.indisvalid AND c.relname = 'todo_items_user_id_spec_id_linked_idx'
  LOOP
    EXECUTE format('DROP INDEX public.%I', r.relname);
  END LOOP;
END
$$;

ALTER TABLE public."todo_items" ADD COLUMN IF NOT EXISTS "spec_id" TEXT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.todo_items'::regclass AND conname = 'todo_items_spec_id_fkey') THEN
    ALTER TABLE public."todo_items"
      ADD CONSTRAINT "todo_items_spec_id_fkey"
      FOREIGN KEY ("spec_id") REFERENCES public."specs"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END
$$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS "todo_items_user_id_spec_id_linked_idx"
  ON public."todo_items"("user_id", "spec_id") WHERE "spec_id" IS NOT NULL;
