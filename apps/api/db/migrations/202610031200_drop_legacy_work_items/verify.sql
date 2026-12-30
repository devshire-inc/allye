-- 202610031200_drop_legacy_work_items: runs after the post phase of this folder, inside a rolled-back
-- transaction. Must RAISE on failure.
DO $$
DECLARE
  leftover text;
  remaining bigint;
BEGIN
  SELECT string_agg(t, ', ') INTO leftover
    FROM unnest(ARRAY['work_items', 'work_boards', 'board_columns', 'board_column_statuses', 'sprints',
                      'user_board_favorites', 'team_statuses', 'workflow_statuses', 'workflow_presets',
                      'workflow_preset_statuses', 'team_workflow_configs']) AS t
   WHERE to_regclass('public.' || t) IS NOT NULL;
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'drop_legacy_work_items verify: legacy tables still exist: %', leftover;
  END IF;

  SELECT string_agg(t, ', ') INTO leftover
    FROM unnest(ARRAY['WorkItemType', 'WorkCategory', 'WorkResolution', 'WorkSeverity', 'WorkSize',
                      'WorkComplexity', 'BoardType', 'SprintStatus', 'WorkMethodology', 'StatusPipeline',
                      'TeamStatusCategory']) AS t
   WHERE to_regtype(format('public.%I', t)) IS NOT NULL;
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'drop_legacy_work_items verify: legacy enums still exist: %', leftover;
  END IF;

  IF to_regtype('public."WorkPriority"') IS NULL THEN
    RAISE EXCEPTION 'drop_legacy_work_items verify: public.WorkPriority must be kept (specs/tasks)';
  END IF;

  SELECT string_agg(e.enumlabel, ', ') INTO leftover
    FROM pg_enum e
   WHERE (e.enumtypid = to_regtype('public."ClientModule"') AND e.enumlabel IN ('work_items', 'boards'))
      OR (e.enumtypid = to_regtype('public."ActivityEntityType"') AND e.enumlabel = 'work_item');
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'drop_legacy_work_items verify: retired enum labels still exist: %', leftover;
  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'documentation_items'
                AND column_name = 'related_work_items') THEN
    RAISE EXCEPTION 'drop_legacy_work_items verify: documentation_items.related_work_items still exists';
  END IF;

  SELECT count(*) INTO remaining FROM public.attachments WHERE entity_type = 'work_item';
  IF remaining > 0 THEN
    RAISE EXCEPTION 'drop_legacy_work_items verify: % attachments rows still have entity_type work_item', remaining;
  END IF;

  SELECT string_agg(t, ', ') INTO leftover
    FROM unnest(ARRAY['archived_work_item_comments', 'archived_work_item_activity_events',
                      'archived_work_item_attachments']) AS t
   WHERE to_regclass('allye_ops.' || t) IS NULL;
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'drop_legacy_work_items verify: missing archives: %', leftover;
  END IF;

  SELECT string_agg(DISTINCT c.relname || ' (' || g.grantee || ')', ', ') INTO leftover
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL (
      SELECT r.rolname AS grantee FROM pg_roles r
       WHERE r.rolname IN ('anon', 'authenticated')
         AND has_table_privilege(r.oid, c.oid, 'SELECT, INSERT, UPDATE, DELETE')
    ) g
   WHERE n.nspname = 'allye_ops' AND c.relkind = 'r' AND c.relname LIKE 'archived\_%';
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'drop_legacy_work_items verify: archives readable by PostgREST roles: %', leftover;
  END IF;
END
$$;
