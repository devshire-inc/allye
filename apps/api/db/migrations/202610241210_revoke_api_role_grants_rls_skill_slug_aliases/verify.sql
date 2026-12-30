-- 202610241210_revoke_api_role_grants_rls_skill_slug_aliases: runs after the post phase of this folder,
-- inside a rolled-back transaction. Must RAISE on failure. ALY-218 AC-03, AC-04.
-- The ledger row of 00_revoke_and_rls.post.sql tells the applied state from the rolled-back one.
DO $$
DECLARE
  migration constant text := '202610241210_revoke_api_role_grants_rls_skill_slug_aliases';
  applied boolean := false;
  leftover text;
BEGIN
  IF to_regclass('allye_ops.schema_migrations') IS NOT NULL THEN
    SELECT EXISTS (SELECT 1 FROM allye_ops.schema_migrations
                    WHERE migration_id = migration AND file_name = '00_revoke_and_rls.post.sql')
      INTO applied;
  END IF;
  IF NOT applied THEN
    RETURN;
  END IF;

  -- Tables, views and sequences of public owned by the migration role: no table-level or column-level privilege for anon / authenticated.
  SELECT string_agg(DISTINCT c.relname, ', ') INTO leftover
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public'
     AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
     AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
     AND (
       EXISTS (SELECT 1 FROM aclexplode(c.relacl) a
                WHERE a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated')))
       OR EXISTS (SELECT 1 FROM pg_attribute at, aclexplode(at.attacl) a
                   WHERE at.attrelid = c.oid AND at.attacl IS NOT NULL
                     AND a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated')))
     );
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'revoke_api_role_grants verify: anon/authenticated still hold privileges on: %', leftover;
  END IF;

  -- Functions owned by the migration role (extension-owned ones are out of its reach).
  SELECT string_agg(DISTINCT p.proname, ', ') INTO leftover
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.proowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
     AND EXISTS (SELECT 1 FROM aclexplode(p.proacl) a
                  WHERE a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated')));
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'revoke_api_role_grants verify: anon/authenticated can still execute: %', leftover;
  END IF;

  -- SECURITY DEFINER routines owned by the migration role: no PUBLIC execute (a NULL proacl is the default,
  -- which grants PUBLIC).
  SELECT string_agg(DISTINCT p.proname, ', ') INTO leftover
    FROM pg_proc p
   WHERE p.pronamespace = 'public'::regnamespace
     AND p.prosecdef
     AND p.proowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
     AND EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'revoke_api_role_grants verify: SECURITY DEFINER routines still executable by PUBLIC: %', leftover;
  END IF;

  -- Default privileges of the migration role no longer name them.
  SELECT string_agg(DISTINCT d.defaclobjtype::text, ', ') INTO leftover
    FROM pg_default_acl d, aclexplode(d.defaclacl) a
   WHERE d.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = current_user)
     AND (d.defaclnamespace = 0 OR d.defaclnamespace = 'public'::regnamespace)
     AND a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated'));
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'revoke_api_role_grants verify: default privileges still grant to anon/authenticated (object types: %)', leftover;
  END IF;

  -- to_regclass in the subquery too: a ::regclass cast is resolved even when the IS NOT NULL guard is false.
  IF to_regclass('public.skill_slug_aliases') IS NOT NULL
     AND NOT COALESCE((SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('public.skill_slug_aliases')), true) THEN
    RAISE EXCEPTION 'revoke_api_role_grants verify: row level security is off on public.skill_slug_aliases';
  END IF;
END
$$;
