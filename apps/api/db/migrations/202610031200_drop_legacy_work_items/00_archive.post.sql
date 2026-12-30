-- 202610031200_drop_legacy_work_items: phase post (after the new build answers /health).
-- allye:statement-timeout=15min
--
-- Step 1/3 (R3 of the Work Items removal): copy the legacy Work Items data into allye_ops before
-- 10_purge_and_drop.post.sql deletes it. Every archive is allye_ops.archived_<source>, one row per
-- source row, same column names; enum columns are stored as text (text[] for enum arrays) so the
-- archives do not depend on the enum types that are dropped next. work_items.description_embedding
-- is not copied (derived data). Archives of comments / activity_events / attachments hold only the
-- entity_type 'work_item' rows; storage objects are not touched (migrated copies share storage_path).
--
-- Idempotent: each archive is created empty if missing and filled with the source rows whose id is
-- not archived yet. A source table that no longer exists (database created from the new schema) is
-- skipped. allye_ops is not exposed by PostgREST; like the other allye_ops tables, the archives get
-- no grants (REVOKE ALL from PUBLIC/anon/authenticated) and no RLS.

CREATE SCHEMA IF NOT EXISTS allye_ops;
REVOKE ALL ON SCHEMA allye_ops FROM PUBLIC;

DO $$
DECLARE
  src record;
  col_list text;
  role_name text;
  copied bigint;
BEGIN
  FOR src IN
    SELECT *
      FROM (VALUES
        (1,  'work_items',               'archived_work_items',               'TRUE',                              NULL::text[]),
        (2,  'work_boards',              'archived_work_boards',              'TRUE',                              NULL),
        (3,  'board_columns',            'archived_board_columns',            'TRUE',                              NULL),
        (4,  'board_column_statuses',    'archived_board_column_statuses',    'TRUE',                              NULL),
        (5,  'sprints',                  'archived_sprints',                  'TRUE',                              NULL),
        (6,  'user_board_favorites',     'archived_user_board_favorites',     'TRUE',                              NULL),
        (7,  'team_statuses',            'archived_team_statuses',            'TRUE',                              NULL),
        (8,  'workflow_statuses',        'archived_workflow_statuses',        'TRUE',                              NULL),
        (9,  'workflow_presets',         'archived_workflow_presets',         'TRUE',                              NULL),
        (10, 'workflow_preset_statuses', 'archived_workflow_preset_statuses', 'TRUE',                              NULL),
        (11, 'team_workflow_configs',    'archived_team_workflow_configs',    'TRUE',                              NULL),
        (12, 'comments',                 'archived_work_item_comments',       $f$entity_type::text = 'work_item'$f$, NULL),
        (13, 'activity_events',          'archived_work_item_activity_events', $f$entity_type::text = 'work_item'$f$, NULL),
        (14, 'attachments',              'archived_work_item_attachments',    $f$entity_type::text = 'work_item'$f$, NULL),
        (15, 'documentation_items',      'archived_documentation_related_work_items',
             $f$btrim(related_work_items) NOT IN ('', '[]', 'null')$f$, ARRAY['id', 'related_work_items'])
      ) AS v(ord, source, archive, filter, only_columns)
     ORDER BY ord
  LOOP
    IF to_regclass(format('public.%I', src.source)) IS NULL THEN
      RAISE NOTICE 'drop_legacy_work_items archive: public.% does not exist, nothing to archive', src.source;
      CONTINUE;
    END IF;
    IF src.only_columns IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = src.source AND column_name = src.only_columns[2]
    ) THEN
      RAISE NOTICE 'drop_legacy_work_items archive: public.%.% does not exist, nothing to archive',
        src.source, src.only_columns[2];
      CONTINUE;
    END IF;

    SELECT string_agg(
             CASE
               WHEN t.typtype = 'e' THEN format('%I::text AS %I', a.attname, a.attname)
               WHEN et.typtype = 'e' THEN format('%I::text[] AS %I', a.attname, a.attname)
               ELSE format('%I', a.attname)
             END, ', ' ORDER BY a.attnum)
      INTO col_list
      FROM pg_attribute a
      JOIN pg_type t ON t.oid = a.atttypid
      LEFT JOIN pg_type et ON et.oid = t.typelem AND t.typcategory = 'A'
     WHERE a.attrelid = format('public.%I', src.source)::regclass
       AND a.attnum > 0
       AND NOT a.attisdropped
       AND NOT (src.source = 'work_items' AND a.attname = 'description_embedding')
       AND (src.only_columns IS NULL OR a.attname = ANY (src.only_columns));

    IF col_list IS NULL OR col_list NOT LIKE 'id%' THEN
      RAISE EXCEPTION 'drop_legacy_work_items archive: public.% has no leading id column (columns: %)', src.source, col_list;
    END IF;

    EXECUTE format('CREATE TABLE IF NOT EXISTS allye_ops.%I AS SELECT %s FROM public.%I WITH NO DATA',
                   src.archive, col_list, src.source);
    EXECUTE format(
      'INSERT INTO allye_ops.%1$I SELECT %2$s FROM public.%3$I s WHERE (%4$s) '
      'AND NOT EXISTS (SELECT 1 FROM allye_ops.%1$I a WHERE a.id = s.id)',
      src.archive, col_list, src.source, src.filter);
    GET DIAGNOSTICS copied = ROW_COUNT;
    RAISE NOTICE 'drop_legacy_work_items archive: % row(s) copied from public.% to allye_ops.%',
      copied, src.source, src.archive;

    EXECUTE format('COMMENT ON TABLE allye_ops.%I IS %L', src.archive,
      format('Archive of public.%s (%s), written by db/migrations/202610031200_drop_legacy_work_items before the drop.',
             src.source, src.filter));

    EXECUTE format('REVOKE ALL ON TABLE allye_ops.%I FROM PUBLIC', src.archive);
    FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
        EXECUTE format('REVOKE ALL ON TABLE allye_ops.%I FROM %I', src.archive, role_name);
      END IF;
    END LOOP;
  END LOOP;
END
$$;
