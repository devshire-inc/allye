-- 202610181400_todos_v2_foundation: runs after the folder's files of a phase, inside a rolled-back
-- transaction. Must RAISE on failure. Phase-safe: only structure is checked (the backfill is idempotent
-- and an old-build instance may still write NULL rows while the post phase runs).
DO $$
DECLARE
  leftover text;
BEGIN
  -- columns and types (AC-07 columns; D-03)
  SELECT string_agg(expected.col, ', ') INTO leftover
    FROM (VALUES ('scheduled_for', 'date'),
                 ('closed_at', 'timestamp without time zone'),
                 ('position', 'integer')) AS expected(col, typ)
   WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c
                      WHERE c.table_schema = 'public' AND c.table_name = 'todo_items'
                        AND c.column_name = expected.col AND c.data_type = expected.typ
                        AND c.is_nullable = 'YES');
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'todos_v2_foundation verify: missing or mistyped nullable columns on todo_items: %', leftover;
  END IF;

  -- RLS enabled, no policy (AC-07, D-07)
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.todo_items'::regclass AND relrowsecurity) THEN
    RAISE EXCEPTION 'todos_v2_foundation verify: row level security is not enabled on todo_items';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'todo_items') THEN
    RAISE EXCEPTION 'todos_v2_foundation verify: todo_items must have no policy';
  END IF;

  -- no table privilege for the PostgREST roles (AC-07)
  SELECT string_agg(r.rolname, ', ') INTO leftover
    FROM pg_roles r
   WHERE r.rolname IN ('anon', 'authenticated')
     AND (has_any_column_privilege(r.oid, 'public.todo_items'::regclass, 'SELECT, INSERT, UPDATE, REFERENCES')
          OR has_table_privilege(r.oid, 'public.todo_items'::regclass,
                                 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'));
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'todos_v2_foundation verify: PostgREST roles still hold privileges on todo_items: %', leftover;
  END IF;

  -- user foreign key: exactly one, cascading, validated, Prisma name (AC-07, AC-16, BR-11)
  IF (SELECT count(*) FROM pg_constraint c
       WHERE c.conrelid = 'public.todo_items'::regclass AND c.contype = 'f'
         AND c.confrelid = 'public.users'::regclass
         AND c.conkey = ARRAY[(SELECT attnum FROM pg_attribute
                                WHERE attrelid = 'public.todo_items'::regclass AND attname = 'user_id')]) <> 1 THEN
    RAISE EXCEPTION 'todos_v2_foundation verify: todo_items.user_id must have exactly one foreign key to users';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c
                  WHERE c.conrelid = 'public.todo_items'::regclass AND c.conname = 'todo_items_user_id_fkey'
                    AND c.contype = 'f' AND c.confrelid = 'public.users'::regclass
                    AND c.confdeltype = 'c' AND c.convalidated) THEN
    RAISE EXCEPTION 'todos_v2_foundation verify: todo_items_user_id_fkey is not a validated ON DELETE CASCADE foreign key to users';
  END IF;

  -- indexes exist and are valid
  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES ('todo_items_id_user_id_key'),
                 ('todo_items_user_id_position_id_idx'),
                 ('todo_items_user_id_scheduled_for_open_idx'),
                 ('todo_items_user_id_closed_at_closed_idx')) AS expected(name)
   WHERE NOT EXISTS (SELECT 1 FROM pg_index i
                       JOIN pg_class c ON c.oid = i.indexrelid
                       JOIN pg_namespace n ON n.oid = c.relnamespace
                      WHERE n.nspname = 'public' AND c.relname = expected.name
                        AND i.indrelid = 'public.todo_items'::regclass AND i.indisvalid);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'todos_v2_foundation verify: missing or invalid indexes on todo_items: %', leftover;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'todo_items_id_user_id_key'
                    AND indexdef LIKE 'CREATE UNIQUE INDEX%') THEN
    RAISE EXCEPTION 'todos_v2_foundation verify: todo_items_id_user_id_key must be unique';
  END IF;
  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES ('todo_items_user_id_scheduled_for_open_idx'), ('todo_items_user_id_closed_at_closed_idx')) AS expected(name)
   WHERE NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
                      WHERE c.relname = expected.name AND i.indpred IS NOT NULL);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'todos_v2_foundation verify: indexes are not partial: %', leftover;
  END IF;
END
$$;
