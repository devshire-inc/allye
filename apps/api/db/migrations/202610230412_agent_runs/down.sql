-- 202610230412_agent_runs: manual rollback only, never run by CI. Dry run on HML first, and only after the app
-- was rolled back to a build that does not use agent runs and after a backup (Supabase PITR or
-- scripts/pre_deploy_backup.sh). Loses every run, subagent and history row (reported session metadata only).
-- Children first (they reference agent_runs). Indexes, foreign keys, CHECKs and RLS go with the tables.
DROP TABLE IF EXISTS public."agent_run_events";
DROP TABLE IF EXISTS public."agent_subagents";
DROP TABLE IF EXISTS public."agent_runs";
