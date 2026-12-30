-- 202612260723_end_open_sessions: runs after the folder's pre file, inside a rolled-back transaction.
-- Must RAISE on failure. Catalog reads only.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'sessions_valid_from'
                    AND data_type = 'timestamp without time zone' AND is_nullable = 'YES') THEN
    RAISE EXCEPTION 'end_open_sessions verify: users.sessions_valid_from is missing or has another shape';
  END IF;
  IF to_regclass('public.ended_sessions') IS NULL THEN
    RAISE EXCEPTION 'end_open_sessions verify: public.ended_sessions is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.ended_sessions'::regclass AND contype = 'p') THEN
    RAISE EXCEPTION 'end_open_sessions verify: ended_sessions has no primary key';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.ended_sessions'::regclass)
     OR EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ended_sessions') THEN
    RAISE EXCEPTION 'end_open_sessions verify: ended_sessions must have row level security and no policy';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles r
              WHERE r.rolname IN ('anon', 'authenticated')
                AND has_table_privilege(r.oid, 'public.ended_sessions', 'SELECT, INSERT, UPDATE, DELETE')) THEN
    RAISE EXCEPTION 'end_open_sessions verify: ended_sessions is reachable by a PostgREST role';
  END IF;
END
$$;
