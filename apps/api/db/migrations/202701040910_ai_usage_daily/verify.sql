-- 202701040910_ai_usage_daily: runs after the folder's pre file, inside a rolled-back transaction.
-- Must RAISE on failure. Catalog reads only.
DO $$
DECLARE
  found text := (SELECT string_agg(column_name || ' ' || data_type || ' ' || is_nullable, ', ' ORDER BY ordinal_position)
                   FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'ai_usage_daily');
BEGIN
  IF found IS DISTINCT FROM 'day date NO, scope text NO, tokens bigint NO' THEN
    RAISE EXCEPTION 'ai_usage_daily verify: the table is missing or has another shape: %', coalesce(found, 'missing');
  END IF;
  IF (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = 'public.ai_usage_daily'::regclass AND contype = 'p')
     IS DISTINCT FROM 'PRIMARY KEY (day, scope)' THEN
    RAISE EXCEPTION 'ai_usage_daily verify: the primary key is not (day, scope)';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.ai_usage_daily'::regclass)
     OR EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ai_usage_daily') THEN
    RAISE EXCEPTION 'ai_usage_daily verify: the table must have row level security and no policy';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles r
              WHERE r.rolname IN ('anon', 'authenticated')
                AND has_table_privilege(r.oid, 'public.ai_usage_daily', 'SELECT, INSERT, UPDATE, DELETE')) THEN
    RAISE EXCEPTION 'ai_usage_daily verify: the table is reachable by a PostgREST role';
  END IF;
END
$$;
