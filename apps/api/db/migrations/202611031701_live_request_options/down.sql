-- 202611031701_live_request_options: manual rollback only, never run by CI. Dry run on HML first, and only after the app was
-- rolled back to a build that does not use these columns and after a backup (Supabase PITR or scripts/pre_deploy_backup.sh).
-- Loses every stored option list and partial flag and, on the audit trail (evidence: export it first if it is still needed),
-- the option, scope and auth_time of every answered row. Meant for a disposable environment.
ALTER TABLE public."live_request_audit"
    DROP CONSTRAINT IF EXISTS "live_request_audit_auth_time_check",
    DROP CONSTRAINT IF EXISTS "live_request_audit_option_event_check",
    DROP CONSTRAINT IF EXISTS "live_request_audit_option_pair_check",
    DROP CONSTRAINT IF EXISTS "live_request_audit_option_scope_check",
    DROP CONSTRAINT IF EXISTS "live_request_audit_option_id_check";
ALTER TABLE public."live_requests" DROP CONSTRAINT IF EXISTS "live_requests_options_check";
ALTER TABLE public."live_request_audit"
    DROP COLUMN IF EXISTS "auth_time",
    DROP COLUMN IF EXISTS "option_scope",
    DROP COLUMN IF EXISTS "option_id";
ALTER TABLE public."live_requests"
    DROP COLUMN IF EXISTS "options_partial",
    DROP COLUMN IF EXISTS "options";
