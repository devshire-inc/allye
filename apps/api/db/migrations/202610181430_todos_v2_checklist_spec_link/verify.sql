-- 202610181430_todos_v2_checklist_spec_link: runs after the folder's files of the pre phase, inside a
-- rolled-back transaction. Must RAISE on failure. Structure only.
DO $$
DECLARE
  leftover text;
BEGIN
  -- checklist columns and types (AC-09)
  SELECT string_agg(expected.col, ', ') INTO leftover
    FROM (VALUES ('id', 'text', 'NO'), ('todo_id', 'text', 'NO'), ('user_id', 'text', 'NO'),
                 ('text', 'character varying', 'NO'), ('done', 'boolean', 'NO'),
                 ('done_at', 'timestamp without time zone', 'YES'), ('position', 'integer', 'NO'),
                 ('created_at', 'timestamp without time zone', 'NO'),
                 ('updated_at', 'timestamp without time zone', 'NO')) AS expected(col, typ, nullable)
   WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c
                      WHERE c.table_schema = 'public' AND c.table_name = 'todo_checklist_items'
                        AND c.column_name = expected.col AND c.data_type = expected.typ
                        AND c.is_nullable = expected.nullable);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'todos_v2_checklist verify: missing or mistyped columns on todo_checklist_items: %', leftover;
  END IF;

  -- composite FK (todo_id, user_id) -> todo_items(id, user_id), cascading, validated (AC-09, BR-04)
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c
                  WHERE c.conrelid = 'public.todo_checklist_items'::regclass
                    AND c.conname = 'todo_checklist_items_todo_id_user_id_fkey'
                    AND c.contype = 'f' AND c.confrelid = 'public.todo_items'::regclass
                    AND c.confdeltype = 'c' AND c.convalidated
                    AND c.conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = 'public.todo_checklist_items'::regclass AND attname = 'todo_id'),
                                         (SELECT attnum FROM pg_attribute WHERE attrelid = 'public.todo_checklist_items'::regclass AND attname = 'user_id')]
                    AND c.confkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = 'public.todo_items'::regclass AND attname = 'id'),
                                          (SELECT attnum FROM pg_attribute WHERE attrelid = 'public.todo_items'::regclass AND attname = 'user_id')]) THEN
    RAISE EXCEPTION 'todos_v2_checklist verify: todo_checklist_items_todo_id_user_id_fkey is not a validated ON DELETE CASCADE composite foreign key to todo_items(id, user_id)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c
                  WHERE c.conrelid = 'public.todo_checklist_items'::regclass
                    AND c.conname = 'todo_checklist_items_user_id_fkey'
                    AND c.contype = 'f' AND c.confrelid = 'public.users'::regclass
                    AND c.confdeltype = 'c' AND c.convalidated) THEN
    RAISE EXCEPTION 'todos_v2_checklist verify: todo_checklist_items_user_id_fkey is not a validated ON DELETE CASCADE foreign key to users';
  END IF;

  -- RLS enabled, no policy (D-06)
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.todo_checklist_items'::regclass AND relrowsecurity) THEN
    RAISE EXCEPTION 'todos_v2_checklist verify: row level security is not enabled on todo_checklist_items';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'todo_checklist_items') THEN
    RAISE EXCEPTION 'todos_v2_checklist verify: todo_checklist_items must have no policy';
  END IF;

  -- no table privilege for the PostgREST roles (D-06)
  SELECT string_agg(r.rolname, ', ') INTO leftover
    FROM pg_roles r
   WHERE r.rolname IN ('anon', 'authenticated')
     AND (has_any_column_privilege(r.oid, 'public.todo_checklist_items'::regclass, 'SELECT, INSERT, UPDATE, REFERENCES')
          OR has_table_privilege(r.oid, 'public.todo_checklist_items'::regclass,
                                 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'));
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'todos_v2_checklist verify: PostgREST roles still hold privileges on todo_checklist_items: %', leftover;
  END IF;

  -- checklist indexes exist and are valid
  SELECT string_agg(expected.name, ', ') INTO leftover
    FROM (VALUES ('todo_checklist_items_todo_id_position_id_idx'), ('todo_checklist_items_user_id_idx')) AS expected(name)
   WHERE NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
                      WHERE c.relname = expected.name AND i.indrelid = 'public.todo_checklist_items'::regclass AND i.indisvalid);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'todos_v2_checklist verify: missing or invalid indexes on todo_checklist_items: %', leftover;
  END IF;

  -- spec link column, FK and partial index (AC-10)
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns c
                  WHERE c.table_schema = 'public' AND c.table_name = 'todo_items'
                    AND c.column_name = 'spec_id' AND c.data_type = 'text' AND c.is_nullable = 'YES') THEN
    RAISE EXCEPTION 'todos_v2_checklist verify: todo_items.spec_id is missing or not a nullable text';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c
                  WHERE c.conrelid = 'public.todo_items'::regclass AND c.conname = 'todo_items_spec_id_fkey'
                    AND c.contype = 'f' AND c.confrelid = 'public.specs'::regclass
                    AND c.confdeltype = 'n' AND c.convalidated) THEN
    RAISE EXCEPTION 'todos_v2_checklist verify: todo_items_spec_id_fkey is not a validated ON DELETE SET NULL foreign key to specs';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
                  WHERE c.relname = 'todo_items_user_id_spec_id_linked_idx'
                    AND i.indrelid = 'public.todo_items'::regclass AND i.indisvalid AND i.indpred IS NOT NULL) THEN
    RAISE EXCEPTION 'todos_v2_checklist verify: todo_items_user_id_spec_id_linked_idx is missing, invalid or not partial';
  END IF;
END
$$;
