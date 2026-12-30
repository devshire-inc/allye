-- 202610031200_drop_legacy_work_items: phase post (after the new build answers /health).
-- allye:statement-timeout=15min
--
-- Step 3/3: remove the retired enum labels. PostgreSQL has no DROP VALUE, so each type is rebuilt
-- with its current labels minus the retired ones (same order) and the known columns are switched
-- over, in the style of scripts/migrations/20260814_tema2152_remove_legacy_rule:
--   ClientModule:       'work_items', 'boards'  (column access_group_permissions.module, no default)
--   ActivityEntityType: 'work_item'             (columns comments.entity_type, activity_events.entity_type, no default)
-- ClientModule 'analytics' is kept: access groups still hold grants for it (signup grants it to Admin).
-- Fails closed on an unexpected label set, an unexpected column or default using the type, a row
-- still using a retired label, or a leftover temporary type. Idempotent: a type that no longer has
-- the retired labels is left alone.
-- The column type change rewrites access_group_permissions, comments and activity_events under an
-- ACCESS EXCLUSIVE lock (indexes rebuilt); all three are small.

DO $$
DECLARE
  spec record;
  type_oid oid;
  array_oid oid;
  labels text[];
  kept text[];
  cols text[];
  col text;
  used bigint;
  tmp_name text;
BEGIN
  FOR spec IN
    SELECT *
      FROM (VALUES
        (1, 'ClientModule',
            ARRAY['work_items', 'boards'],
            ARRAY['access_management', 'analytics', 'api_catalog', 'audit', 'documentation_items',
                  'organization', 'projects', 'skills'],
            ARRAY['public.access_group_permissions.module']),
        (2, 'ActivityEntityType',
            ARRAY['work_item'],
            ARRAY['document', 'epic', 'project', 'spec', 'task'],
            ARRAY['public.activity_events.entity_type', 'public.comments.entity_type'])
      ) AS v(ord, type_name, retired, expected_kept, expected_columns)
     ORDER BY ord
  LOOP
    SELECT t.oid, t.typarray INTO type_oid, array_oid
      FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE n.nspname = 'public' AND t.typname = spec.type_name AND t.typtype = 'e';
    IF type_oid IS NULL THEN
      RAISE EXCEPTION 'drop_legacy_work_items refused: enum public.% does not exist', spec.type_name;
    END IF;

    SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) INTO labels
      FROM pg_enum e WHERE e.enumtypid = type_oid;
    IF NOT (labels && spec.retired) THEN
      RAISE NOTICE 'drop_legacy_work_items: public.% has none of % any more, skipped', spec.type_name, spec.retired;
      CONTINUE;
    END IF;

    kept := ARRAY(SELECT l FROM unnest(labels) WITH ORDINALITY AS u(l, o)
                   WHERE l <> ALL (spec.retired) ORDER BY o);
    IF ARRAY(SELECT x FROM unnest(kept) x ORDER BY x COLLATE "C") IS DISTINCT FROM spec.expected_kept THEN
      RAISE EXCEPTION 'drop_legacy_work_items refused: public.% has unexpected labels % (expected % plus %)',
        spec.type_name, labels, spec.expected_kept, spec.retired;
    END IF;

    SELECT array_agg(format('%s.%s.%s', n.nspname, c.relname, a.attname) ORDER BY n.nspname, c.relname, a.attname)
      INTO cols
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE a.atttypid IN (type_oid, array_oid) AND a.attnum > 0 AND NOT a.attisdropped
       AND c.relkind IN ('r', 'p', 'v', 'm', 'c', 'f');  -- not indexes (their columns are rebuilt)
    IF cols IS DISTINCT FROM spec.expected_columns THEN
      RAISE EXCEPTION 'drop_legacy_work_items refused: public.% is used by % (expected only %)',
        spec.type_name, cols, spec.expected_columns;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
                WHERE a.atttypid IN (type_oid, array_oid)) THEN
      RAISE EXCEPTION 'drop_legacy_work_items refused: a column of type public.% has a default', spec.type_name;
    END IF;

    FOREACH col IN ARRAY cols LOOP
      EXECUTE format('SELECT count(*) FROM %I.%I WHERE %I::text = ANY ($1)',
                     split_part(col, '.', 1), split_part(col, '.', 2), split_part(col, '.', 3))
        INTO used USING spec.retired;
      IF used > 0 THEN
        RAISE EXCEPTION 'drop_legacy_work_items refused: % row(s) of % still use %', used, col, spec.retired;
      END IF;
    END LOOP;

    tmp_name := spec.type_name || '__r3';
    IF to_regtype(format('public.%I', tmp_name)) IS NOT NULL THEN
      RAISE EXCEPTION 'drop_legacy_work_items refused: temporary enum public.% already exists', tmp_name;
    END IF;

    EXECUTE format('CREATE TYPE public.%I AS ENUM (%s)', tmp_name,
                   (SELECT string_agg(quote_literal(l), ', ' ORDER BY o) FROM unnest(kept) WITH ORDINALITY AS u(l, o)));
    FOREACH col IN ARRAY cols LOOP
      EXECUTE format('ALTER TABLE %I.%I ALTER COLUMN %I TYPE public.%I USING %I::text::public.%I',
                     split_part(col, '.', 1), split_part(col, '.', 2), split_part(col, '.', 3), tmp_name,
                     split_part(col, '.', 3), tmp_name);
    END LOOP;
    EXECUTE format('DROP TYPE public.%I RESTRICT', spec.type_name);
    EXECUTE format('ALTER TYPE public.%I RENAME TO %I', tmp_name, spec.type_name);
    RAISE NOTICE 'drop_legacy_work_items: public.% rebuilt without %', spec.type_name, spec.retired;
  END LOOP;
END
$$;
