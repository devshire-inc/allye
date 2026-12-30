-- 202610041200_team_follows_project / 20_project_apps_repository_url_normalized.sql: phase pre (own transaction).
-- ALY-15.8 (BR-10, D-01, D-21, NFR-02): stored normalized repository URL of project apps and the
-- (tenant_id, repository_url_normalized) index used by POST /api/project-apps/resolve.
-- Mirrors `prisma migrate diff` for ProjectApp.repository_url_normalized (VARCHAR(500), nullable) and
-- @@index([tenant_id, repository_url_normalized]) (same column type and index name).
-- Additive only: a nullable column without default (catalog-only change) and a new index on the small
-- project_apps table. The build being replaced never reads them. Values are filled by the new build on
-- app create/update and by scripts/backfill-app-repo-normalized.ts after the deploy.

DO $$
BEGIN
  IF to_regclass('public.project_apps') IS NULL THEN
    RAISE EXCEPTION 'team_follows_project precondition failed: project_apps is missing';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'project_apps'
                AND column_name = 'repository_url_normalized') THEN
    RAISE EXCEPTION 'team_follows_project drift guard: column project_apps.repository_url_normalized already exists';
  END IF;
END
$$;

-- AlterTable
ALTER TABLE public."project_apps" ADD COLUMN "repository_url_normalized" VARCHAR(500);

-- CreateIndex
CREATE INDEX "project_apps_tenant_id_repository_url_normalized_idx" ON public."project_apps"("tenant_id", "repository_url_normalized");
