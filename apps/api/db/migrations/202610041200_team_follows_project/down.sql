-- 202610041200_team_follows_project: manual rollback only, never run by CI.
--
-- 50_comments_activity_team.post.sql: nothing to undo. It moved comments and activity events of
-- projects, epics, specs and tasks to their project's team; the previous team_id (the author's active
-- team at write time) was not recorded and is not a meaningful state to restore. The rows stay valid
-- for a pre-ALY-15.4 build (team_id is still a team of the same tenant).
DO $$
BEGIN
  RAISE NOTICE 'team_follows_project down: comments/activity team backfill is not reverted (see README)';
END
$$;

-- ALY-15.8. Run after the app was rolled back to a build that does not read
-- project_apps.repository_url_normalized (no POST /project-apps/resolve). The values are derived from
-- repository_url and can be rebuilt with scripts/backfill-app-repo-normalized.ts.
-- 20_project_apps_repository_url_normalized.sql
DROP INDEX IF EXISTS public."project_apps_tenant_id_repository_url_normalized_idx";
ALTER TABLE public."project_apps" DROP COLUMN IF EXISTS "repository_url_normalized";

-- ALY-15.6. Run after the app was rolled back to a build that does not serve
-- /user-settings/default-team. DESTROYS every stored default team (user and core_doc rows); the core
-- docs allye_mcp_active_team were never modified, so the MCP of that era keeps working.
-- 60_default_team_backfill.post.sql: its rows go with the table.
-- 10_default_team_backfill_fn.sql
DROP FUNCTION IF EXISTS public.backfill_default_team_from_core_doc();
DROP FUNCTION IF EXISTS public.try_jsonb(text);
-- 00_user_tenant_settings.sql
DROP TABLE IF EXISTS public."user_tenant_settings";
