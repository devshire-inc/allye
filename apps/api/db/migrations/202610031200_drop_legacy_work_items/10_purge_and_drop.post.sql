-- 202610031200_drop_legacy_work_items: phase post (after the new build answers /health).
-- allye:statement-timeout=15min
--
-- Step 2/3: delete the legacy Work Items data that 00_archive.post.sql copied to allye_ops, then drop
-- the legacy tables, the documentation_items.related_work_items column and the legacy enum types.
-- Rows only for comments / activity_events / attachments (entity_type 'work_item'); storage objects
-- are NOT deleted (the migrated Projects copies reuse the same storage_path).
-- Fails closed: refuses to delete anything while a source row is missing from its archive.
-- Kept: allye_ops.legacy_work_item_map / legacy_migration_runs (legacy-key lookup) and WorkPriority
-- (used by specs and tasks).
-- Idempotent: IF EXISTS everywhere; a re-run finds nothing to delete or drop.

DO $$
DECLARE
  src record;
  missing bigint;
BEGIN
  FOR src IN
    SELECT *
      FROM (VALUES
        ('work_items',               'archived_work_items',               'TRUE'),
        ('work_boards',              'archived_work_boards',              'TRUE'),
        ('board_columns',            'archived_board_columns',            'TRUE'),
        ('board_column_statuses',    'archived_board_column_statuses',    'TRUE'),
        ('sprints',                  'archived_sprints',                  'TRUE'),
        ('user_board_favorites',     'archived_user_board_favorites',     'TRUE'),
        ('team_statuses',            'archived_team_statuses',            'TRUE'),
        ('workflow_statuses',        'archived_workflow_statuses',        'TRUE'),
        ('workflow_presets',         'archived_workflow_presets',         'TRUE'),
        ('workflow_preset_statuses', 'archived_workflow_preset_statuses', 'TRUE'),
        ('team_workflow_configs',    'archived_team_workflow_configs',    'TRUE'),
        ('comments',                 'archived_work_item_comments',       $f$entity_type::text = 'work_item'$f$),
        ('activity_events',          'archived_work_item_activity_events', $f$entity_type::text = 'work_item'$f$),
        ('attachments',              'archived_work_item_attachments',    $f$entity_type::text = 'work_item'$f$)
      ) AS v(source, archive, filter)
  LOOP
    CONTINUE WHEN to_regclass(format('public.%I', src.source)) IS NULL;
    IF to_regclass(format('allye_ops.%I', src.archive)) IS NULL THEN
      RAISE EXCEPTION 'drop_legacy_work_items refused: allye_ops.% is missing; run 00_archive.post.sql first', src.archive;
    END IF;
    EXECUTE format(
      'SELECT count(*) FROM public.%I s WHERE (%s) AND NOT EXISTS (SELECT 1 FROM allye_ops.%I a WHERE a.id = s.id)',
      src.source, src.filter, src.archive)
      INTO missing;
    IF missing > 0 THEN
      RAISE EXCEPTION 'drop_legacy_work_items refused: % row(s) of public.% are not in allye_ops.% (written after 00_archive.post.sql ran); copy them into the archive with the INSERT of 00_archive.post.sql, then re-run',
        missing, src.source, src.archive;
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'documentation_items' AND column_name = 'related_work_items') THEN
    IF to_regclass('allye_ops.archived_documentation_related_work_items') IS NULL THEN
      RAISE EXCEPTION 'drop_legacy_work_items refused: allye_ops.archived_documentation_related_work_items is missing';
    END IF;
    SELECT count(*) INTO missing
      FROM public.documentation_items d
     WHERE btrim(d.related_work_items) NOT IN ('', '[]', 'null')
       AND NOT EXISTS (SELECT 1 FROM allye_ops.archived_documentation_related_work_items a WHERE a.id = d.id);
    IF missing > 0 THEN
      RAISE EXCEPTION 'drop_legacy_work_items refused: % documentation_items.related_work_items value(s) are not archived', missing;
    END IF;
  END IF;
END
$$;

-- Purge the polymorphic rows of the retired entity type (the archives hold the copies).
DELETE FROM public.comments WHERE entity_type::text = 'work_item';
DELETE FROM public.activity_events WHERE entity_type::text = 'work_item';
DELETE FROM public.attachments WHERE entity_type = 'work_item';

ALTER TABLE public.documentation_items DROP COLUMN IF EXISTS related_work_items;

-- No table outside this list references them (checked on HML), so RESTRICT is enough: their own
-- foreign keys to users/teams/tenants go with them, and any unexpected dependency aborts the drop.
DROP TABLE IF EXISTS
  public.user_board_favorites,
  public.board_column_statuses,
  public.board_columns,
  public.work_items,
  public.sprints,
  public.work_boards,
  public.workflow_preset_statuses,
  public.team_workflow_configs,
  public.workflow_presets,
  public.team_statuses,
  public.workflow_statuses
  RESTRICT;

-- WorkPriority stays (specs.priority, tasks.priority).
DROP TYPE IF EXISTS
  public."WorkItemType",
  public."WorkCategory",
  public."WorkResolution",
  public."WorkSeverity",
  public."WorkSize",
  public."WorkComplexity",
  public."BoardType",
  public."SprintStatus",
  public."WorkMethodology",
  public."StatusPipeline",
  public."TeamStatusCategory"
  RESTRICT;
