-- 202610301200_live_requests: manual rollback only, never run by CI. Dry run on HML first, and only after the app was rolled
-- back to a build that does not use these tables and after a backup (Supabase PITR or scripts/pre_deploy_backup.sh).
-- Loses every request, every audit row (the audit trail is evidence: export it first if it is still needed) and every push
-- subscription. The audit DELETE guard is dropped with the table's triggers before the table goes.
DROP TRIGGER IF EXISTS "live_request_audit_no_truncate" ON public."live_request_audit";
DROP TRIGGER IF EXISTS "live_request_audit_delete_guard" ON public."live_request_audit";
DROP TRIGGER IF EXISTS "live_request_audit_no_update" ON public."live_request_audit";
DROP FUNCTION IF EXISTS public.live_requests_retention_delete_run(text);
DROP FUNCTION IF EXISTS public.live_request_audit_guard();
DROP TABLE IF EXISTS public."live_request_audit";
-- (live_requests_stale_text_idx and the other indexes go with their table)
DROP TABLE IF EXISTS public."live_requests";
DROP TABLE IF EXISTS public."live_push_subscriptions";
