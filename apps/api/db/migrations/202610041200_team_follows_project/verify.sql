-- 202610041200_team_follows_project: runs after EACH phase of this folder, inside a rolled-back
-- transaction. Must RAISE on failure. Phase-safe (C6): an assertion about data written by a post file
-- runs only once the ledger shows that file applied.
--
-- Schema objects owned by this folder: user_tenant_settings and its (user_id, tenant_id) unique
-- index (00, ALY-15.6), try_jsonb(text) and backfill_default_team_from_core_doc() (10, ALY-15.6),
-- project_apps.repository_url_normalized and its (tenant_id, repository_url_normalized) index (20, ALY-15.8).

-- ALY-15.6 (BR-08, AC-19): always asserted, after pre and after post. Right after pre the table is
-- empty, so the data check is trivially true; after the 60 post file every core_doc default must
-- point to a non-deleted team of the same tenant that the user belongs to.
DO $$
DECLARE
  bad bigint;
BEGIN
  IF to_regclass('public.user_tenant_settings') IS NULL THEN
    RAISE EXCEPTION 'team_follows_project verify: table user_tenant_settings is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_index i
                  WHERE i.indexrelid = to_regclass('public.user_tenant_settings_user_id_tenant_id_key')
                    AND i.indrelid = to_regclass('public.user_tenant_settings')
                    AND i.indisunique) THEN
    RAISE EXCEPTION 'team_follows_project verify: unique index user_tenant_settings_user_id_tenant_id_key is missing';
  END IF;
  IF to_regprocedure('public.try_jsonb(text)') IS NULL
     OR to_regprocedure('public.backfill_default_team_from_core_doc()') IS NULL THEN
    RAISE EXCEPTION 'team_follows_project verify: try_jsonb(text) or backfill_default_team_from_core_doc() is missing';
  END IF;

  SELECT count(*) INTO bad
    FROM public.user_tenant_settings s
   WHERE s.source = 'core_doc'
     AND NOT EXISTS (
       SELECT 1 FROM public.teams t
         JOIN public.team_members m ON m.team_id = t.id AND m.user_id = s.user_id
        WHERE t.id = s.default_team_id AND t.tenant_id = s.tenant_id AND t.deleted_at IS NULL);
  IF bad > 0 THEN
    RAISE EXCEPTION 'team_follows_project verify: % core_doc default teams are not a team of the user in that tenant', bad;
  END IF;
END
$$;

-- ALY-15.8 (BR-10, D-21, NFR-02): always asserted, after pre and after post. Schema only: the values
-- are filled by the app and by scripts/backfill-app-repo-normalized.ts, never by this folder.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'project_apps'
                    AND column_name = 'repository_url_normalized'
                    AND data_type = 'character varying' AND character_maximum_length = 500
                    AND is_nullable = 'YES') THEN
    RAISE EXCEPTION 'team_follows_project verify: nullable column project_apps.repository_url_normalized varchar(500) is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_index i
                  WHERE i.indexrelid = to_regclass('public.project_apps_tenant_id_repository_url_normalized_idx')
                    AND i.indrelid = to_regclass('public.project_apps')) THEN
    RAISE EXCEPTION 'team_follows_project verify: index project_apps_tenant_id_repository_url_normalized_idx is missing';
  END IF;
END
$$;

-- ALY-15.4 (AC-18): gated on the ledger row of the 50 post file.
DO $$
DECLARE
  comments_left bigint;
  events_left bigint;
BEGIN
  -- Separate statements: PL/pgSQL plans each one on first execution, so the ledger table is only
  -- referenced once it is known to exist.
  IF to_regclass('allye_ops.schema_migrations') IS NULL THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM allye_ops.schema_migrations
                  WHERE migration_id = '202610041200_team_follows_project'
                    AND file_name = '50_comments_activity_team.post.sql') THEN
    RETURN;
  END IF;

  -- ALY-15 AC-18: comment/activity team = project team for project, epic, spec and task targets.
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
    RAISE EXCEPTION 'team_follows_project verify: % comments and % activity events differ from their project team',
      comments_left, events_left;
  END IF;
END
$$;
