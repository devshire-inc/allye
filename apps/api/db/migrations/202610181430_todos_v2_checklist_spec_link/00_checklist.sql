-- 202610181430_todos_v2_checklist_spec_link / 00_checklist.sql: phase pre (own transaction, before the deploy).
-- ALY-145.2 (AC-09, BR-04, D-06): checklist items of a todo. New table only, so the build being replaced
-- never sees it. Strictly per user: user_id is part of the composite foreign key, so a checklist row can only
-- point at a todo of the same user (the unique (id, user_id) comes from 202610181400_todos_v2_foundation).
-- Column types mirror `prisma migrate diff` for the model (drift gate); names are the Prisma ones.
-- RLS is enabled with NO policy and anon/authenticated lose every privilege (idempotent): the API connects as
-- the table owner and is unaffected, this only closes the PostgREST door.

DO $$
BEGIN
  IF to_regclass('public.todo_items') IS NULL OR to_regclass('public.users') IS NULL THEN
    RAISE EXCEPTION 'todos_v2_checklist precondition failed: public.todo_items or public.users is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_index i
                  WHERE i.indrelid = 'public.todo_items'::regclass AND i.indisunique AND i.indisvalid
                    AND i.indpred IS NULL AND i.indnatts = 2
                    -- int2vector -> text is "1 2"; an int2[] cast keeps lower bound 0 and never equals a 1-based ARRAY[]
                    AND i.indkey::text = (
                      (SELECT attnum FROM pg_attribute WHERE attrelid = 'public.todo_items'::regclass AND attname = 'id')::text
                      || ' ' ||
                      (SELECT attnum FROM pg_attribute WHERE attrelid = 'public.todo_items'::regclass AND attname = 'user_id')::text)) THEN
    RAISE EXCEPTION 'todos_v2_checklist precondition failed: unique (id, user_id) on todo_items is missing (202610181400_todos_v2_foundation)';
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS public."todo_checklist_items" (
    "id" TEXT NOT NULL,
    "todo_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "text" VARCHAR(200) NOT NULL,
    "done" BOOLEAN NOT NULL DEFAULT false,
    "done_at" TIMESTAMP(3),
    "position" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "todo_checklist_items_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "todo_checklist_items_todo_id_position_id_idx" ON public."todo_checklist_items"("todo_id", "position", "id");

CREATE INDEX IF NOT EXISTS "todo_checklist_items_user_id_idx" ON public."todo_checklist_items"("user_id");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.todo_checklist_items'::regclass AND conname = 'todo_checklist_items_todo_id_user_id_fkey') THEN
    ALTER TABLE public."todo_checklist_items"
      ADD CONSTRAINT "todo_checklist_items_todo_id_user_id_fkey"
      FOREIGN KEY ("todo_id", "user_id") REFERENCES public."todo_items"("id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.todo_checklist_items'::regclass AND conname = 'todo_checklist_items_user_id_fkey') THEN
    ALTER TABLE public."todo_checklist_items"
      ADD CONSTRAINT "todo_checklist_items_user_id_fkey"
      FOREIGN KEY ("user_id") REFERENCES public."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END
$$;

ALTER TABLE public."todo_checklist_items" ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.todo_checklist_items FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;
