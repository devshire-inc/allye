-- 202610012259_projects_module: manual rollback only, never run by CI.
-- Run only after the app was rolled back to a build without the Projects module (the old build
-- cannot read module = 'projects' rows nor the new activity/comment labels), and after a backup
-- (scripts/pre_deploy_backup.sh) or with Supabase PITR at hand. DESTROYS all Projects data.
--
-- Not reversible: labels added to existing enums (ClientModule.projects, ActivityEntityType
-- project/epic/spec/task, ActivityEventType version_created..app_unlinked). PostgreSQL cannot drop
-- enum labels; they stay unused and harmless. Rows that USE those labels are deleted below so the
-- old build never reads them.

-- post: 20_backfill_permissions.post.sql
DELETE FROM public.access_group_permissions WHERE module::text = 'projects';

-- Rows written by the new build that use the new labels
DELETE FROM public.comments WHERE entity_type::text IN ('project', 'epic', 'spec', 'task');
DELETE FROM public.activity_events
 WHERE entity_type::text IN ('project', 'epic', 'spec', 'task')
    OR event_type::text IN ('version_created', 'submitted_for_review', 'approval_added',
                            'approval_removed', 'reviewer_added', 'reviewer_removed', 'refs_changed',
                            'files_changed', 'dependency_added', 'dependency_removed', 'app_linked',
                            'app_unlinked');

-- pre: 10_schema.sql
DROP TABLE IF EXISTS public."task_dependencies";
DROP TABLE IF EXISTS public."tasks";
DROP TABLE IF EXISTS public."spec_apps";
DROP TABLE IF EXISTS public."spec_dependencies";
DROP TABLE IF EXISTS public."spec_anchors";
DROP TABLE IF EXISTS public."spec_reviewers";
DROP TABLE IF EXISTS public."spec_approvals";
DROP TABLE IF EXISTS public."spec_versions";
DROP TABLE IF EXISTS public."specs";
DROP TABLE IF EXISTS public."epics";
DROP TABLE IF EXISTS public."project_apps";
DROP TABLE IF EXISTS public."projects";

DROP TYPE IF EXISTS public."SpecAnchorKind";
DROP TYPE IF EXISTS public."ProjectStatus";
DROP TYPE IF EXISTS public."EpicStatus";
DROP TYPE IF EXISTS public."TaskStatus";
DROP TYPE IF EXISTS public."SpecStatus";
DROP TYPE IF EXISTS public."SpecType";

ALTER TABLE public."comments" DROP CONSTRAINT IF EXISTS "comments_resolved_by_fkey";
DROP INDEX IF EXISTS public."comments_entity_type_entity_id_resolved_at_idx";
ALTER TABLE public."comments" DROP COLUMN IF EXISTS "resolved_by";
ALTER TABLE public."comments" DROP COLUMN IF EXISTS "resolved_at";

-- pre: 00_enums.sql — nothing to undo (see header).
