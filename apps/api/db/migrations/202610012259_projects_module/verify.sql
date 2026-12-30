-- 202610012259_projects_module: runs after each phase of this folder, inside a rolled-back
-- transaction. Must RAISE on failure.
DO $$
DECLARE
  missing text;
BEGIN
  -- Enum labels (00_enums.sql)
  SELECT string_agg(x.typ || '.' || x.label, ', ') INTO missing
    FROM (VALUES
      ('ClientModule', 'projects'),
      ('ActivityEntityType', 'project'), ('ActivityEntityType', 'epic'),
      ('ActivityEntityType', 'spec'), ('ActivityEntityType', 'task'),
      ('ActivityEventType', 'version_created'), ('ActivityEventType', 'submitted_for_review'),
      ('ActivityEventType', 'approval_added'), ('ActivityEventType', 'approval_removed'),
      ('ActivityEventType', 'reviewer_added'), ('ActivityEventType', 'reviewer_removed'),
      ('ActivityEventType', 'refs_changed'), ('ActivityEventType', 'files_changed'),
      ('ActivityEventType', 'dependency_added'), ('ActivityEventType', 'dependency_removed'),
      ('ActivityEventType', 'app_linked'), ('ActivityEventType', 'app_unlinked')
    ) AS x(typ, label)
   WHERE NOT EXISTS (
     SELECT 1 FROM pg_enum e
      WHERE e.enumtypid = to_regtype('public.' || quote_ident(x.typ)) AND e.enumlabel = x.label);
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'projects_module verify: missing enum labels: %', missing;
  END IF;

  -- New enum types (10_schema.sql)
  SELECT string_agg(t, ', ') INTO missing
    FROM unnest(ARRAY['SpecType','SpecStatus','TaskStatus','EpicStatus','ProjectStatus','SpecAnchorKind']) AS t
   WHERE to_regtype('public.' || quote_ident(t)) IS NULL;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'projects_module verify: missing enum types: %', missing;
  END IF;

  -- New tables exist, with RLS enabled
  SELECT string_agg(t, ', ') INTO missing
    FROM unnest(ARRAY['projects','project_apps','epics','specs','spec_versions','spec_approvals',
                      'spec_reviewers','spec_anchors','spec_dependencies','spec_apps','tasks',
                      'task_dependencies']) AS t
   WHERE NOT EXISTS (
     SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = t AND c.relkind = 'r' AND c.relrowsecurity);
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'projects_module verify: tables missing or without RLS: %', missing;
  END IF;

  -- Additive columns
  SELECT string_agg(x.tbl || '.' || x.col, ', ') INTO missing
    FROM (VALUES ('comments', 'resolved_at'), ('comments', 'resolved_by'),
                 ('project_apps', 'archived_at'), ('specs', 'next_task_number'),
                 ('spec_approvals', 'source')) AS x(tbl, col)
   WHERE NOT EXISTS (
     SELECT 1 FROM information_schema.columns c
      WHERE c.table_schema = 'public' AND c.table_name = x.tbl AND c.column_name = x.col);
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'projects_module verify: missing columns: %', missing;
  END IF;

  -- Backfill (post): once any projects grant exists, every work_items (group, action) pair must
  -- have a projects counterpart. is_granted is not compared: admins may change it after the backfill.
  IF EXISTS (SELECT 1 FROM public.access_group_permissions WHERE module::text = 'projects') THEN
    SELECT string_agg(DISTINCT wi.group_id, ', ') INTO missing
      FROM public.access_group_permissions wi
     WHERE wi.module::text = 'work_items'
       AND NOT EXISTS (
         SELECT 1 FROM public.access_group_permissions p
          WHERE p.group_id = wi.group_id AND p.action = wi.action AND p.module::text = 'projects');
    IF missing IS NOT NULL THEN
      RAISE EXCEPTION 'projects_module verify: groups without mirrored projects grants: %', missing;
    END IF;
  END IF;
END
$$;
