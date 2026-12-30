-- 202610281200_live_timeline: manual rollback only, never run by CI. Dry run on HML first, and only after the app was
-- rolled back to a build that does not use the Live timeline and after a backup (Supabase PITR or
-- scripts/pre_deploy_backup.sh). Loses every crew-step text and chip, every agent_run_specs row and each user's
-- Detailed Live preference. History rows of kind 'task' are KEPT: the narrowed kind CHECK is re-added NOT VALID and is
-- never validated, so it applies to new writes only and existing 'task' rows do not block the rollback.
ALTER TABLE public."agent_run_events" DROP CONSTRAINT IF EXISTS "agent_run_events_kind_check";
ALTER TABLE public."agent_run_events" ADD CONSTRAINT "agent_run_events_kind_check" CHECK ("kind" IN ('state', 'sub_start', 'sub_stop', 'bind', 'gates')) NOT VALID;
DROP TABLE IF EXISTS public."agent_run_specs";
ALTER TABLE public."agent_subagents"
    DROP COLUMN IF EXISTS "description",
    DROP COLUMN IF EXISTS "summary",
    DROP COLUMN IF EXISTS "attempt",
    DROP COLUMN IF EXISTS "next_step",
    DROP COLUMN IF EXISTS "checks_ok",
    DROP COLUMN IF EXISTS "checks_run",
    DROP COLUMN IF EXISTS "find_critical",
    DROP COLUMN IF EXISTS "find_high",
    DROP COLUMN IF EXISTS "find_medium",
    DROP COLUMN IF EXISTS "find_low",
    DROP COLUMN IF EXISTS "find_info",
    DROP COLUMN IF EXISTS "gate";
ALTER TABLE public."user_settings" DROP COLUMN IF EXISTS "detailed_live";
