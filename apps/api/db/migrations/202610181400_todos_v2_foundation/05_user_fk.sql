-- 202610181400_todos_v2_foundation / 05_user_fk.sql: phase pre (own transaction, before the deploy).
-- ALY-144.2 (BR-11, AC-07, AC-16, F9): todo_items.user_id must reference users ON DELETE CASCADE, so
-- deleting a user deletes that user's todos. The current delete rule is unverified (inventory.sql records
-- it on HML before applying), so this file is idempotent and guarded:
--   1. a validated cascading FK on user_id -> users(id) already exists: keep it;
--   2. otherwise add one named todo_items_user_id_fkey_cascade NOT VALID, then VALIDATE it
--      (one transaction: the locks of the ADD are held during the validation scan, a short write pause on the
--      first apply, accepted while todo_items is small);
--   3. drop every other FK on todo_items(user_id) -> users and name the survivor
--      todo_items_user_id_fkey (the Prisma name, so the drift gate sees no difference).
-- Deleting the old constraint and renaming the new one happen in this single transaction.

DO $$
DECLARE
  user_id_attnum smallint;
  keep_name name;
  r record;
BEGIN
  IF to_regclass('public.todo_items') IS NULL OR to_regclass('public.users') IS NULL THEN
    RAISE EXCEPTION 'todos_v2_foundation precondition failed: public.todo_items or public.users is missing';
  END IF;

  SELECT attnum INTO user_id_attnum
    FROM pg_attribute
   WHERE attrelid = 'public.todo_items'::regclass AND attname = 'user_id' AND NOT attisdropped;
  IF user_id_attnum IS NULL THEN
    RAISE EXCEPTION 'todos_v2_foundation precondition failed: todo_items.user_id is missing';
  END IF;

  SELECT c.conname INTO keep_name
    FROM pg_constraint c
   WHERE c.conrelid = 'public.todo_items'::regclass
     AND c.contype = 'f'
     AND c.confrelid = 'public.users'::regclass
     AND c.conkey = ARRAY[user_id_attnum]
     AND c.confdeltype = 'c'
     AND c.convalidated
   ORDER BY (c.conname = 'todo_items_user_id_fkey') DESC, c.conname
   LIMIT 1;

  IF keep_name IS NULL THEN
    keep_name := 'todo_items_user_id_fkey_cascade';
    IF EXISTS (SELECT 1 FROM pg_constraint
                WHERE conrelid = 'public.todo_items'::regclass AND conname = keep_name) THEN
      -- left over from an interrupted run: drop it so the NOT VALID add below starts clean
      ALTER TABLE public."todo_items" DROP CONSTRAINT "todo_items_user_id_fkey_cascade";
    END IF;
    ALTER TABLE public."todo_items"
      ADD CONSTRAINT "todo_items_user_id_fkey_cascade"
      FOREIGN KEY ("user_id") REFERENCES public."users"("id") ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
    ALTER TABLE public."todo_items" VALIDATE CONSTRAINT "todo_items_user_id_fkey_cascade";
  END IF;

  FOR r IN
    SELECT c.conname
      FROM pg_constraint c
     WHERE c.conrelid = 'public.todo_items'::regclass
       AND c.contype = 'f'
       AND c.confrelid = 'public.users'::regclass
       AND c.conkey = ARRAY[user_id_attnum]
       AND c.conname <> keep_name
  LOOP
    EXECUTE format('ALTER TABLE public.todo_items DROP CONSTRAINT %I', r.conname);
  END LOOP;

  IF keep_name <> 'todo_items_user_id_fkey' THEN
    EXECUTE format('ALTER TABLE public.todo_items RENAME CONSTRAINT %I TO todo_items_user_id_fkey', keep_name);
  END IF;
END
$$;
