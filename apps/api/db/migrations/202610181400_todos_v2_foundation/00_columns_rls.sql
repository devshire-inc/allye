-- 202610181400_todos_v2_foundation / 00_columns_rls.sql: phase pre (own transaction, before the deploy).
-- ALY-144.2 (BR-03, BR-04, BR-08, D-03, D-05, D-06, D-07): three nullable columns on todo_items and
-- the PostgREST lock-down. Additive only: the build being replaced never reads the new columns.
--   scheduled_for DATE          the single planning date (no time, no timezone)
--   closed_at     TIMESTAMP(3)  when the todo became completed or cancelled (UTC, like completed_at)
--   position      INTEGER       manual order, lower first, NULL last, gaps of 65536 (filled by the post file)
-- Column types mirror `prisma migrate diff` for the model (drift gate). RLS is enabled with NO policy and
-- anon/authenticated lose every privilege, whatever the current state is (D-07, idempotent, Q-01): the API
-- connects as the table owner and is unaffected, so this only closes the PostgREST door.

DO $$
BEGIN
  IF to_regclass('public.todo_items') IS NULL OR to_regclass('public.users') IS NULL THEN
    RAISE EXCEPTION 'todos_v2_foundation precondition failed: public.todo_items or public.users is missing';
  END IF;
END
$$;

ALTER TABLE public."todo_items"
  ADD COLUMN IF NOT EXISTS "scheduled_for" DATE,
  ADD COLUMN IF NOT EXISTS "closed_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "position" INTEGER;

ALTER TABLE public."todo_items" ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.todo_items FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;
