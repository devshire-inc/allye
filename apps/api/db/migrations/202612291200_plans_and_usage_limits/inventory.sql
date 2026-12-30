-- 202612291200_plans_and_usage_limits: read-only counts, never run by CI. Run it before the release (rollout step 1) and
-- after it: "above" may only shrink, because no creation can pass a limit. Works before and after the migration.
-- Numbers and plan names only, never the name or the content of anything a user made.

-- 1. Organizations per plan.
SELECT p.name AS plan, p.type::text AS type, count(t.id) AS organizations
  FROM public.bko_plans p LEFT JOIN public.tenants t ON t.plan_id = p.id
 GROUP BY p.id ORDER BY p.name;

-- 2. Plans in use without a limit row (the migration stops on a plan other than Free or Owner in this list).
SELECT p.name AS plan, string_agg(f.name, ', ' ORDER BY f.name) AS missing_limits
  FROM public.bko_plans p
 CROSS JOIN (VALUES ('max_teams'), ('max_members'), ('max_projects'), ('max_pats'), ('storage_mb'),
                    ('max_memories'), ('max_skills'), ('max_kb_pages')) AS f(name)
 WHERE EXISTS (SELECT 1 FROM public.tenants t WHERE t.plan_id = p.id)
   AND NOT EXISTS (SELECT 1 FROM public.bko_plan_features pf WHERE pf.plan_id = p.id AND pf.feature_name = f.name)
 GROUP BY p.name ORDER BY p.name;

-- 3. Organizations above each limit, with the rules of src/common/plan-limits/plan-usage.repository.ts. A limit without a
--    row is the Free value of the new code. max_pats is per person: the person with the most tokens is compared.
WITH live_projects AS (
  SELECT p.id, p.tenant_id, p.status, t.deleted_at IS NULL AS team_is_live
    FROM public.projects p JOIN public.teams t ON t.id = p.team_id AND t.tenant_id = p.tenant_id
   WHERE p.deleted_at IS NULL
), open_teams AS (
  SELECT t.id, t.tenant_id
    FROM public.teams t
   WHERE t.deleted_at IS NULL
      OR EXISTS (SELECT 1 FROM public.team_members tm JOIN public.tenant_users u ON u.user_id = tm.user_id
                  WHERE tm.team_id = t.id AND u.tenant_id = t.tenant_id AND u.status = 'active')
), open_spaces AS (
  SELECT s.id, s.tenant_id
    FROM public.kb_spaces s
   WHERE s.deleted_at IS NULL
     AND (s.kind = 'company'
          OR (s.kind = 'personal' AND s.orphaned_at IS NULL)
          OR (s.kind = 'project' AND EXISTS (SELECT 1 FROM live_projects p WHERE p.id = s.project_id AND p.tenant_id = s.tenant_id AND p.team_is_live)))
), files AS (
  SELECT DISTINCT ON (a.tenant_id, a.storage_path) a.tenant_id, a.size_bytes
    FROM public.attachments a
    LEFT JOIN public.comments c ON a.entity_type = 'comment' AND c.id = a.entity_id AND c.tenant_id = a.tenant_id
   CROSS JOIN LATERAL (SELECT CASE WHEN a.entity_type = 'comment' THEN c.entity_type::text ELSE a.entity_type END AS kind,
                              CASE WHEN a.entity_type = 'comment' THEN c.entity_id ELSE a.entity_id END AS id) target
   WHERE EXISTS (SELECT 1 FROM live_projects p
                  WHERE p.tenant_id = a.tenant_id
                    AND p.id = CASE target.kind
                                 WHEN 'project' THEN target.id
                                 WHEN 'epic' THEN (SELECT e.project_id FROM public.epics e WHERE e.id = target.id AND e.tenant_id = a.tenant_id)
                                 WHEN 'spec' THEN (SELECT s.project_id FROM public.specs s WHERE s.id = target.id AND s.tenant_id = a.tenant_id AND s.deleted_at IS NULL)
                                 WHEN 'task' THEN (SELECT k.project_id FROM public.tasks k WHERE k.id = target.id AND k.tenant_id = a.tenant_id)
                               END)
   ORDER BY a.tenant_id, a.storage_path, a.created_at DESC, a.id DESC
), used AS (
  SELECT t.tenant_id, 'max_teams' AS feature, count(*)::numeric AS n FROM public.teams t WHERE t.deleted_at IS NULL GROUP BY 1
  UNION ALL
  SELECT u.tenant_id, 'max_members', count(*) FROM public.tenant_users u WHERE u.status IN ('active', 'invited') GROUP BY 1
  UNION ALL
  SELECT p.tenant_id, 'max_projects', count(*) FROM live_projects p WHERE p.status = 'active' GROUP BY 1
  UNION ALL
  SELECT per_person.tenant_id, 'max_pats', max(per_person.n)
    FROM (SELECT a.tenant_id, a.user_id, count(*) AS n FROM public.auth_pats a
           WHERE a.expires_at IS NULL OR a.expires_at > (now() AT TIME ZONE 'UTC') GROUP BY 1, 2) per_person GROUP BY 1
  UNION ALL
  SELECT b.tenant_id, 'storage_mb', ceil(sum(b.size_bytes) / 1048576.0)
    FROM (SELECT f.tenant_id, f.size_bytes FROM files f
          UNION ALL
          SELECT a.tenant_id, a.size_bytes
            FROM public.kb_attachments a
            JOIN public.kb_pages g ON g.id = a.page_id AND g.tenant_id = a.tenant_id
            JOIN open_spaces s ON s.id = g.space_id AND s.tenant_id = g.tenant_id) b GROUP BY 1
  UNION ALL
  SELECT m.tenant_id, 'max_memories', count(*)
    FROM public.memories m
   WHERE m.archived_at IS NULL AND m.invalidated_at IS NULL
     AND ((m.scope = 'team' AND EXISTS (SELECT 1 FROM open_teams t WHERE t.id = m.team_id AND t.tenant_id = m.tenant_id))
          OR (m.scope = 'personal' AND EXISTS (SELECT 1 FROM public.tenant_users u WHERE u.user_id = m.user_id AND u.tenant_id = m.tenant_id AND u.status = 'active')))
   GROUP BY 1
  UNION ALL
  SELECT o.id, 'max_skills', count(*)
    FROM public.tenants o
    JOIN public.skills k ON k.is_active
     AND ((k.scope = 'organization' AND k.tenant_id = o.id)
          OR (k.scope = 'team' AND k.tenant_id = o.id AND EXISTS (SELECT 1 FROM open_teams t WHERE t.id = k.team_id AND t.tenant_id = o.id))
          OR (k.scope = 'personal' AND EXISTS (SELECT 1 FROM public.tenant_users u WHERE u.user_id = k.author_id AND u.tenant_id = o.id AND u.status = 'active')))
   GROUP BY 1
  UNION ALL
  SELECT g.tenant_id, 'max_kb_pages', count(*)
    FROM public.kb_pages g JOIN open_spaces s ON s.id = g.space_id AND s.tenant_id = g.tenant_id
   WHERE g.deleted_at IS NULL GROUP BY 1
), limits AS (
  SELECT t.id AS tenant_id, p.name AS plan, f.name AS feature,
         CASE WHEN pf.id IS NULL THEN f.free_value
              WHEN NOT pf.is_enabled THEN 0
              -- to_jsonb: the column does not exist before the migration
              WHEN (to_jsonb(pf) ->> 'is_per_member')::boolean
                THEN pf.limit_value::bigint * (SELECT count(*) FROM public.tenant_users u WHERE u.tenant_id = t.id AND u.status IN ('active', 'invited'))
              ELSE pf.limit_value END AS lim
    FROM public.tenants t
    JOIN public.bko_plans p ON p.id = t.plan_id
   CROSS JOIN (VALUES ('max_teams', 1), ('max_members', 1), ('max_projects', 3), ('max_pats', 5), ('storage_mb', 500),
                      ('max_memories', 500), ('max_skills', 10), ('max_kb_pages', 50)) AS f(name, free_value)
    LEFT JOIN public.bko_plan_features pf ON pf.plan_id = p.id AND pf.feature_name = f.name
)
SELECT l.plan, l.feature, count(*) AS organizations_above, max(u.n) AS highest_use
  FROM limits l JOIN used u ON u.tenant_id = l.tenant_id AND u.feature = l.feature
 WHERE u.n > l.lim
 GROUP BY l.plan, l.feature ORDER BY l.plan, l.feature;
