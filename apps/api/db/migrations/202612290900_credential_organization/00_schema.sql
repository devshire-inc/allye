-- 202612290900_credential_organization / 00_schema.sql: phase pre (own transaction, before the deploy).
-- allye:lock-timeout=5s
-- ALY-331 (D-01, D-07, D-08): each access token names the organization it serves, and "last active" is kept per
-- membership. Additive: the columns are nullable and the old unique key (user_id, name) stays until the post file,
-- because the running build still inserts without an organization.

ALTER TABLE public."auth_pats" ADD COLUMN "tenant_id" TEXT;

ALTER TABLE public."tenant_users" ADD COLUMN "last_active_at" TIMESTAMP(3);

CREATE UNIQUE INDEX "auth_pats_user_id_tenant_id_name_key" ON public."auth_pats"("user_id", "tenant_id", "name");

ALTER TABLE public."auth_pats" ADD CONSTRAINT "auth_pats_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES public."tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
