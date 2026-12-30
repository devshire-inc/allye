-- 202610041200_team_follows_project / 50_comments_activity_team.post.sql (ALY-15 BR-06, AC-18)
-- Comments and activity events whose target is a project, epic, spec or task belong to the team of
-- the target's project. Rows written before ALY-15.4 used the author's active team (X-Team-Id), which
-- can differ. Idempotent: only rows whose team_id differs are updated, so a re-run changes nothing.
-- Targets are matched in the same tenant; rows of other entity types (document) are never touched.

WITH target AS (
  SELECT 'project'::text AS entity_type, p.id AS entity_id, p.tenant_id, p.team_id
    FROM public.projects p
  UNION ALL
  SELECT 'epic', e.id, e.tenant_id, p.team_id
    FROM public.epics e JOIN public.projects p ON p.id = e.project_id AND p.tenant_id = e.tenant_id
  UNION ALL
  SELECT 'spec', s.id, s.tenant_id, p.team_id
    FROM public.specs s JOIN public.projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id
  UNION ALL
  SELECT 'task', t.id, t.tenant_id, p.team_id
    FROM public.tasks t JOIN public.projects p ON p.id = t.project_id AND p.tenant_id = t.tenant_id
)
UPDATE public.comments c
   SET team_id = target.team_id
  FROM target
 WHERE c.entity_type::text = target.entity_type
   AND c.entity_id = target.entity_id
   AND c.tenant_id = target.tenant_id
   AND c.team_id IS DISTINCT FROM target.team_id;

WITH target AS (
  SELECT 'project'::text AS entity_type, p.id AS entity_id, p.tenant_id, p.team_id
    FROM public.projects p
  UNION ALL
  SELECT 'epic', e.id, e.tenant_id, p.team_id
    FROM public.epics e JOIN public.projects p ON p.id = e.project_id AND p.tenant_id = e.tenant_id
  UNION ALL
  SELECT 'spec', s.id, s.tenant_id, p.team_id
    FROM public.specs s JOIN public.projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id
  UNION ALL
  SELECT 'task', t.id, t.tenant_id, p.team_id
    FROM public.tasks t JOIN public.projects p ON p.id = t.project_id AND p.tenant_id = t.tenant_id
)
UPDATE public.activity_events a
   SET team_id = target.team_id
  FROM target
 WHERE a.entity_type::text = target.entity_type
   AND a.entity_id = target.entity_id
   AND a.tenant_id = target.tenant_id
   AND a.team_id IS DISTINCT FROM target.team_id;

DO $$
DECLARE
  comments_left bigint;
  events_left bigint;
BEGIN
  WITH target AS (
    SELECT 'project'::text AS entity_type, p.id AS entity_id, p.tenant_id, p.team_id FROM public.projects p
    UNION ALL
    SELECT 'epic', e.id, e.tenant_id, p.team_id FROM public.epics e JOIN public.projects p ON p.id = e.project_id AND p.tenant_id = e.tenant_id
    UNION ALL
    SELECT 'spec', s.id, s.tenant_id, p.team_id FROM public.specs s JOIN public.projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id
    UNION ALL
    SELECT 'task', t.id, t.tenant_id, p.team_id FROM public.tasks t JOIN public.projects p ON p.id = t.project_id AND p.tenant_id = t.tenant_id
  )
  SELECT (SELECT count(*) FROM public.comments c JOIN target
            ON c.entity_type::text = target.entity_type AND c.entity_id = target.entity_id
           AND c.tenant_id = target.tenant_id
         WHERE c.team_id IS DISTINCT FROM target.team_id),
         (SELECT count(*) FROM public.activity_events a JOIN target
            ON a.entity_type::text = target.entity_type AND a.entity_id = target.entity_id
           AND a.tenant_id = target.tenant_id
         WHERE a.team_id IS DISTINCT FROM target.team_id)
    INTO comments_left, events_left;
  IF comments_left > 0 OR events_left > 0 THEN
    RAISE EXCEPTION 'team_follows_project: % comments and % activity events still differ from their project team',
      comments_left, events_left;
  END IF;
END
$$;
