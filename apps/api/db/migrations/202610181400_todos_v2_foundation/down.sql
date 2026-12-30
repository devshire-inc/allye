-- 202610181400_todos_v2_foundation: manual rollback only, never run by CI. Run after the app was rolled back to a
-- build that does not read scheduled_for, closed_at or position, and after a backup (Supabase PITR or
-- scripts/pre_deploy_backup.sh). Legacy columns (due_date, completed_at, status, priority) were never written by
-- this migration, so only the NEW data (scheduled_for, closed_at, position) is lost.
--
-- Not reverted, on purpose:
--   * ROW LEVEL SECURITY and the REVOKE on todo_items: the API connects as the table owner and is unaffected,
--     and re-opening the table to PostgREST would be a security regression.
--   * the ON DELETE CASCADE foreign key (todo_items_user_id_fkey): user deletion keeps deleting todos.
DROP INDEX IF EXISTS public."todo_items_user_id_closed_at_closed_idx";
DROP INDEX IF EXISTS public."todo_items_user_id_scheduled_for_open_idx";
DROP INDEX IF EXISTS public."todo_items_user_id_position_id_idx";
DROP INDEX IF EXISTS public."todo_items_id_user_id_key";
ALTER TABLE public."todo_items"
  DROP COLUMN IF EXISTS "position",
  DROP COLUMN IF EXISTS "closed_at",
  DROP COLUMN IF EXISTS "scheduled_for";
