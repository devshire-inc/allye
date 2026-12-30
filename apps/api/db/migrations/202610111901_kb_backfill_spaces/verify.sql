-- 202610111901_kb_backfill_spaces: runs after the post phase of this folder, inside a rolled-back
-- transaction. Must RAISE on failure.
DO $$
DECLARE
  missing_company bigint;
  missing_project bigint;
BEGIN
  SELECT count(*) INTO missing_company
    FROM public."tenants" t
   WHERE NOT EXISTS (SELECT 1 FROM public."kb_spaces" s WHERE s."tenant_id" = t."id" AND s."kind" = 'company');
  IF missing_company > 0 THEN
    RAISE EXCEPTION 'kb_backfill_spaces verify: % tenant(s) without a company space', missing_company;
  END IF;

  SELECT count(*) INTO missing_project
    FROM public."projects" p
    JOIN public."teams" t ON t."id" = p."team_id" AND t."tenant_id" = p."tenant_id" AND t."deleted_at" IS NULL
   WHERE p."deleted_at" IS NULL
     AND NOT EXISTS (SELECT 1 FROM public."kb_spaces" s WHERE s."project_id" = p."id" AND s."kind" = 'project');
  IF missing_project > 0 THEN
    RAISE EXCEPTION 'kb_backfill_spaces verify: % live project(s) without a project space', missing_project;
  END IF;
END
$$;
