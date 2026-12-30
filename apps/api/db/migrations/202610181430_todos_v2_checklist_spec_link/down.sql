-- 202610181430_todos_v2_checklist_spec_link: manual rollback only, never run by CI. Run after the app was rolled
-- back to a build that does not use checklists or spec links, and after a backup (Supabase PITR or
-- scripts/pre_deploy_backup.sh). Loses the checklist rows and the todo -> spec links.
DROP INDEX IF EXISTS public."todo_items_user_id_spec_id_linked_idx";
ALTER TABLE public."todo_items" DROP CONSTRAINT IF EXISTS "todo_items_spec_id_fkey";
ALTER TABLE public."todo_items" DROP COLUMN IF EXISTS "spec_id";
DROP TABLE IF EXISTS public."todo_checklist_items";
