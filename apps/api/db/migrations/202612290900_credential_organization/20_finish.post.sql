-- 202612290900_credential_organization / 20_finish.post.sql: phase post (after the new build answers /health).
-- allye:lock-timeout=5s
-- ALY-331 AC-04: finishes what the build being replaced left. Refuses when the new unique key is missing, so the table
-- never stays without one. Idempotent.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
                  WHERE i.indrelid = 'public.auth_pats'::regclass
                    AND ic.relname = 'auth_pats_user_id_tenant_id_name_key'
                    AND i.indisvalid AND i.indisunique) THEN
    RAISE EXCEPTION 'credential_organization post precondition failed: the unique index auth_pats_user_id_tenant_id_name_key is missing or invalid';
  END IF;
END
$$;

-- Tokens the old build created during the deploy (same rule as 10_backfill.sql).
UPDATE public."auth_pats" p
   SET tenant_id = (
         SELECT m.tenant_id
           FROM public."tenant_users" m
           JOIN public."tenants" t ON t.id = m.tenant_id
          WHERE m.user_id = p.user_id
            AND m.status IN ('active', 'suspended')
          ORDER BY (m.status = 'active' AND t.status IN ('active', 'trial', 'expired')) DESC, m.created_at, m.id
          LIMIT 1
       )
 WHERE p.tenant_id IS NULL;

-- Tokens of a person without any active or suspended membership: they serve nothing today.
DELETE FROM public."auth_pats" p
 WHERE p.tenant_id IS NULL
   AND NOT EXISTS (SELECT 1 FROM public."tenant_users" m
                    WHERE m.user_id = p.user_id AND m.status IN ('active', 'suspended'));

-- From here on two organizations of one person may use the same token name.
DROP INDEX IF EXISTS public."auth_pats_user_id_name_key";
