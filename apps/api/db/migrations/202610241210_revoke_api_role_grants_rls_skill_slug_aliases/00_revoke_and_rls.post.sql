-- 202610241210_revoke_api_role_grants_rls_skill_slug_aliases: phase post (after the new build answers /health).
-- allye:lock-timeout=5s
-- allye:statement-timeout=5min
--
-- ALY-218 (AC-03, AC-04, D-02, D-03, D-04): the API connects as the table owner and uses the Supabase
-- service role only for Storage, so nothing reads public tables as anon or authenticated.
--   1. REVOKE ALL on every table, view, sequence and routine of schema public owned by the migration role,
--      from anon and authenticated (column privileges go with the table revoke). Each role only when it
--      exists (the CI Postgres has none).
--   2. ALTER DEFAULT PRIVILEGES for the migration role (schema public and the global default), so objects
--      created later do not grant them again.
--   3. ENABLE ROW LEVEL SECURITY on public.skill_slug_aliases when it exists (no policy, like the other
--      public tables; the owner still bypasses RLS).
-- Idempotent: REVOKE of a privilege that is not held is a no-op and ENABLE ROW LEVEL SECURITY of an enabled
-- table changes nothing. Objects owned by another role (extensions) may warn "no privileges could be revoked".

DO $$
DECLARE
  roles text;
  obj record;
  r text;
BEGIN
  -- SHD-01: anon and authenticated also reach a function through the default PUBLIC execute. Revoke it for
  -- SECURITY DEFINER routines owned by the migration role (they run with the owner's rights); plain functions
  -- keep PUBLIC execute, the database default, and are out of scope.
  FOR obj IN
    SELECT p.oid::regprocedure::text AS name
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND p.prosecdef
       AND p.proowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
  LOOP
    EXECUTE format('REVOKE EXECUTE ON ROUTINE %s FROM PUBLIC', obj.name);
  END LOOP;

  -- Only the roles that exist (the CI Postgres has neither).
  SELECT string_agg(quote_ident(rolname), ', ' ORDER BY rolname) INTO roles
    FROM pg_roles WHERE rolname IN ('anon', 'authenticated');
  IF roles IS NULL THEN
    RAISE NOTICE 'revoke_api_role_grants: neither anon nor authenticated exists, nothing to revoke';
    RETURN;
  END IF;

  -- One REVOKE per object owned by the migration role. A schema-wide REVOKE would raise "permission denied"
  -- on an object owned by a role this one is not a member of (an extension installed by supabase_admin).
  FOR obj IN
    SELECT CASE WHEN c.relkind = 'S' THEN 'SEQUENCE' ELSE 'TABLE' END AS kind, c.oid::regclass::text AS name
      FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace
       AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
       AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
    UNION ALL
    SELECT 'ROUTINE', p.oid::regprocedure::text
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND p.proowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
  LOOP
    EXECUTE format('REVOKE ALL ON %s %s FROM %s', obj.kind, obj.name, roles);
  END LOOP;

  -- Default privileges of the migration role, schema public and the global default.
  FOREACH r IN ARRAY string_to_array(replace(roles, '"', ''), ', ') LOOP
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I', r);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I', r);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM %I', r);
    EXECUTE format('ALTER DEFAULT PRIVILEGES REVOKE ALL ON TABLES FROM %I', r);
    EXECUTE format('ALTER DEFAULT PRIVILEGES REVOKE ALL ON SEQUENCES FROM %I', r);
    EXECUTE format('ALTER DEFAULT PRIVILEGES REVOKE ALL ON FUNCTIONS FROM %I', r);
  END LOOP;
END
$$;

-- A plain statement, not dynamic SQL: the RLS gate (ALY-97.1) rejects any DO block that names row level security.
ALTER TABLE IF EXISTS public.skill_slug_aliases ENABLE ROW LEVEL SECURITY;
