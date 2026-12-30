-- 202612290900_credential_organization: runs after the folder's files of each phase, inside a rolled-back transaction.
-- Must RAISE on failure. After pre the old unique key is still there and the build being replaced may still create
-- tokens without an organization, so empty ones are checked only once the post file has dropped the old key.
DO $$
DECLARE
  empty_tokens bigint;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'auth_pats' AND column_name = 'tenant_id'
                    AND data_type = 'text' AND is_nullable = 'YES') THEN
    RAISE EXCEPTION 'credential_organization verify: auth_pats.tenant_id is missing or has another shape';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'tenant_users' AND column_name = 'last_active_at'
                    AND data_type = 'timestamp without time zone' AND is_nullable = 'YES') THEN
    RAISE EXCEPTION 'credential_organization verify: tenant_users.last_active_at is missing or has another shape';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.auth_pats'::regclass AND conname = 'auth_pats_tenant_id_fkey'
                    AND contype = 'f' AND confrelid = 'public.tenants'::regclass AND confdeltype = 'c' AND convalidated) THEN
    RAISE EXCEPTION 'credential_organization verify: the foreign key auth_pats.tenant_id is missing or does not cascade';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
                  WHERE i.indrelid = 'public.auth_pats'::regclass
                    AND ic.relname = 'auth_pats_user_id_tenant_id_name_key'
                    AND i.indisvalid AND i.indisunique) THEN
    RAISE EXCEPTION 'credential_organization verify: the unique key (user_id, tenant_id, name) is missing or invalid';
  END IF;

  IF to_regclass('public.auth_pats_user_id_name_key') IS NULL THEN
    SELECT count(*) INTO empty_tokens
      FROM public.auth_pats
     WHERE tenant_id IS NULL AND created_at < (now() AT TIME ZONE 'UTC') - interval '1 minute';
    IF empty_tokens > 0 THEN
      RAISE EXCEPTION 'credential_organization verify: % tokens still name no organization', empty_tokens;
    END IF;
  END IF;
END
$$;
