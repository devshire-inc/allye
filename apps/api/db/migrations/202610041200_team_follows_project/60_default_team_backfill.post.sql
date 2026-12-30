-- 202610041200_team_follows_project / 60_default_team_backfill.post.sql (ALY-15 BR-08, AC-19, AC-25)
-- Post phase: once the new build is live (it serves GET/PUT /user-settings/default-team and writes
-- source 'user'), copy each core doc allye_mcp_active_team into the default team of its tenant.
-- Re-runnable: only absent or source 'core_doc' rows are written; bad docs are skipped and counted.
-- Run the same call again immediately before the spec-3 (MCP) deploy.
SELECT public.backfill_default_team_from_core_doc();
