-- 202610012259_projects_module: manual / rollback aid only (read-only counts). Never run by CI.
SELECT 'access_groups' AS item, count(*) AS n FROM public.access_groups
UNION ALL
SELECT 'groups_with_work_items_grants', count(DISTINCT group_id)
  FROM public.access_group_permissions WHERE module::text = 'work_items'
UNION ALL
SELECT 'work_items_permission_rows', count(*)
  FROM public.access_group_permissions WHERE module::text = 'work_items'
UNION ALL
SELECT 'projects_permission_rows', count(*)
  FROM public.access_group_permissions WHERE module::text = 'projects'
UNION ALL
SELECT 'comments_total', count(*) FROM public.comments;

-- After 10_schema.sql: rows in the new tables (run only when they exist).
-- SELECT 'projects', count(*) FROM public.projects UNION ALL
-- SELECT 'project_apps', count(*) FROM public.project_apps UNION ALL
-- SELECT 'epics', count(*) FROM public.epics UNION ALL
-- SELECT 'specs', count(*) FROM public.specs UNION ALL
-- SELECT 'tasks', count(*) FROM public.tasks UNION ALL
-- SELECT 'comments_resolved', count(*) FROM public.comments WHERE resolved_at IS NOT NULL UNION ALL
-- SELECT 'activity_events_projects', count(*) FROM public.activity_events
--  WHERE entity_type::text IN ('project', 'epic', 'spec', 'task');
