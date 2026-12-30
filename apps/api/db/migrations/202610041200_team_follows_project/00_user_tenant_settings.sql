-- 202610041200_team_follows_project / 00_user_tenant_settings.sql: phase pre (own transaction).
-- ALY-15 BR-08 / D-12 / D-25: per (user, tenant) settings holding the default team.
-- Mirrors `prisma migrate diff` for model UserTenantSettings (table, pkey, unique index and FK names),
-- hardened: preconditions, a drift guard that refuses to run if the table already exists, the
-- `source` CHECK (not modelled by Prisma, so invisible to the drift gate) and RLS with no policies,
-- matching the other public tables (PostgREST anon/authenticated see no rows; the API connects as
-- postgres, owner, BYPASSRLS). Grants stay at the Supabase defaults, as for the projects tables.
-- Additive only: the build being replaced never reads this table.

DO $$
BEGIN
  IF to_regclass('public.users') IS NULL OR to_regclass('public.tenants') IS NULL
     OR to_regclass('public.teams') IS NULL THEN
    RAISE EXCEPTION 'team_follows_project precondition failed: users/tenants/teams is missing';
  END IF;
  IF to_regclass('public.user_tenant_settings') IS NOT NULL THEN
    RAISE EXCEPTION 'team_follows_project drift guard: table user_tenant_settings already exists';
  END IF;
END
$$;

-- CreateTable
CREATE TABLE public."user_tenant_settings" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "default_team_id" TEXT,
    "source" TEXT NOT NULL DEFAULT 'user',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_tenant_settings_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "user_tenant_settings_source_check" CHECK ("source" IN ('user', 'core_doc'))
);

-- CreateIndex
CREATE UNIQUE INDEX "user_tenant_settings_user_id_tenant_id_key" ON public."user_tenant_settings"("user_id", "tenant_id");

-- AddForeignKey
ALTER TABLE public."user_tenant_settings" ADD CONSTRAINT "user_tenant_settings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES public."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."user_tenant_settings" ADD CONSTRAINT "user_tenant_settings_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES public."tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."user_tenant_settings" ADD CONSTRAINT "user_tenant_settings_default_team_id_fkey" FOREIGN KEY ("default_team_id") REFERENCES public."teams"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Row Level Security: enabled with no policies (see header).
ALTER TABLE public."user_tenant_settings" ENABLE ROW LEVEL SECURITY;
