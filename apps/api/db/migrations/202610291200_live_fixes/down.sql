-- 202610291200_live_fixes: manual rollback only, never run by CI. Dry run on HML first, and only after the app was
-- rolled back to a build that does not use these columns and after a backup (Supabase PITR or
-- scripts/pre_deploy_backup.sh). Loses every step trail, phase and segment, every run trail, label, working directory
-- basename, state flips counter and PR number. Rows with segment > 0 (written by a later slice) would collide on the old
-- (run_id, client_agent_id) key: delete them before running this file.
-- 10_drop_old_subagent_key.post.sql dropped the old key: recreate it BEFORE dropping the widened one (it fails if rows with
-- segment > 0 still exist, delete them first).
CREATE UNIQUE INDEX IF NOT EXISTS "agent_subagents_run_id_client_agent_id_key" ON public."agent_subagents"("run_id", "client_agent_id");
DROP INDEX IF EXISTS public."agent_subagents_run_id_client_agent_id_segment_key";
ALTER TABLE public."agent_subagents"
    DROP COLUMN IF EXISTS "segment",
    DROP COLUMN IF EXISTS "activity",
    DROP COLUMN IF EXISTS "phase";
ALTER TABLE public."agent_runs"
    DROP COLUMN IF EXISTS "activity",
    DROP COLUMN IF EXISTS "label",
    DROP COLUMN IF EXISTS "label_source",
    DROP COLUMN IF EXISTS "cwd_base",
    DROP COLUMN IF EXISTS "state_flips",
    DROP COLUMN IF EXISTS "pr_number";
