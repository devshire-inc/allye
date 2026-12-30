-- 202610181400_todos_v2_foundation: read-only. Run on HML (then PROD) BEFORE applying, to record the real
-- state the migration was written against (Q-01 / D-07: RLS and the user FK delete rule were unverified).
-- Never run by CI. Prints counts and settings only, no todo content.
SELECT c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS rls_forced
  FROM pg_class c WHERE c.oid = 'public.todo_items'::regclass;

SELECT policyname, cmd, roles FROM pg_policies WHERE schemaname = 'public' AND tablename = 'todo_items';

SELECT grantee, privilege_type
  FROM information_schema.role_table_grants
 WHERE table_schema = 'public' AND table_name = 'todo_items'
   AND grantee IN ('anon', 'authenticated', 'PUBLIC')
 ORDER BY grantee, privilege_type;

SELECT c.conname, c.confdeltype AS delete_rule_code, -- a=no action r=restrict c=cascade n=set null d=set default
       c.convalidated, pg_get_constraintdef(c.oid) AS definition
  FROM pg_constraint c
 WHERE c.conrelid = 'public.todo_items'::regclass AND c.contype = 'f';

SELECT column_name, data_type, is_nullable
  FROM information_schema.columns
 WHERE table_schema = 'public' AND table_name = 'todo_items'
 ORDER BY ordinal_position;

SELECT count(*) AS todo_rows, count(DISTINCT user_id) AS users_with_todos FROM public.todo_items;

SELECT max(n) AS largest_user FROM (SELECT count(*) AS n FROM public.todo_items GROUP BY user_id) per_user;

-- Ids the new UUID check on :id would make unreachable (todo_items.id is TEXT): expected 0.
SELECT count(*) AS non_uuid_ids FROM public.todo_items WHERE id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

-- The API role must own the table or bypass RLS, or enabling RLS would hide every todo from it.
SELECT current_user AS connected_as, r.rolsuper, r.rolbypassrls, t.tableowner
  FROM pg_roles r, pg_tables t
 WHERE r.rolname = current_user AND t.schemaname = 'public' AND t.tablename = 'todo_items';
