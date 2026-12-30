-- 202612290900_credential_organization: manual rollback only, never run by CI. Emergencies only: the schema can stay
-- after an app rollback. Only after the app runs a build that does not read these columns. That build guesses the
-- organization of every token again. Stops, and changes nothing, when one person has the same token name in two
-- organizations: the old unique key would refuse them. Deleted tokens and the per-organization dates are not restored.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public."auth_pats" GROUP BY user_id, name HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'credential_organization down: a person has the same token name in two organizations; remove or rename one first';
  END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS "auth_pats_user_id_name_key" ON public."auth_pats"("user_id", "name");
DROP INDEX IF EXISTS public."auth_pats_user_id_tenant_id_name_key";
ALTER TABLE public."auth_pats" DROP CONSTRAINT IF EXISTS "auth_pats_tenant_id_fkey";
ALTER TABLE public."auth_pats" DROP COLUMN IF EXISTS "tenant_id";
ALTER TABLE public."tenant_users" DROP COLUMN IF EXISTS "last_active_at";
