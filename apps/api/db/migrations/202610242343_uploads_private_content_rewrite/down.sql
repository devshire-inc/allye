-- 202610242343_uploads_private_content_rewrite: manual rollback only, never run by CI.
-- Restores the original text saved in allye_ops.uploads_private_content_backup by 00_rewrite.post.sql, only for
-- rows whose CURRENT text still hashes to the saved rewritten_sha256 (not edited since). Rows edited since,
-- deleted since or in a table/column that no longer exists are NOT restored and are listed in NOTICE lines.
-- updated_at is not touched. The backup table is NOT dropped (a later migration drops it after sign-off).
-- Safe no-op when the backup table is missing. After a restore, the rewrite can be re-applied by re-running the
-- post file only through a new migration folder (applied files are immutable).

DO $$
DECLARE
  b record;
  cur text;
  rc bigint;
  restored bigint := 0;
  edited bigint := 0;
  gone bigint := 0;
BEGIN
  IF to_regclass('allye_ops.uploads_private_content_backup') IS NULL THEN
    RAISE NOTICE 'uploads_private_content_rewrite down: backup table is missing, nothing to restore';
    RETURN;
  END IF;

  FOR b IN
    SELECT source_table, row_id, column_name, original, rewritten_sha256
      FROM allye_ops.uploads_private_content_backup
     WHERE (source_table, column_name) IN (('comments', 'content'), ('specs', 'content'), ('spec_versions', 'content'),
                                           ('epics', 'description'), ('tasks', 'notes'))
     ORDER BY source_table, row_id
  LOOP
    IF to_regclass('public.' || b.source_table) IS NULL
       OR NOT EXISTS (SELECT 1 FROM pg_attribute
                       WHERE attrelid = to_regclass('public.' || b.source_table) AND attname = b.column_name
                         AND attnum > 0 AND NOT attisdropped) THEN
      gone := gone + 1;
      RAISE NOTICE 'uploads_private_content_rewrite down: %.% is missing, row % not restored', b.source_table, b.column_name, b.row_id;
      CONTINUE;
    END IF;

    EXECUTE format('SELECT %I FROM public.%I WHERE id = $1 FOR UPDATE', b.column_name, b.source_table)
      INTO cur USING b.row_id;
    GET DIAGNOSTICS rc = ROW_COUNT;

    IF rc = 0 THEN
      gone := gone + 1;
      RAISE NOTICE 'uploads_private_content_rewrite down: %.% row % no longer exists, not restored', b.source_table, b.column_name, b.row_id;
    ELSIF cur IS NOT NULL AND encode(sha256(convert_to(cur, 'UTF8')), 'hex') = b.rewritten_sha256 THEN
      EXECUTE format('UPDATE public.%I SET %I = $1 WHERE id = $2', b.source_table, b.column_name)
        USING b.original, b.row_id;
      restored := restored + 1;
    ELSE
      edited := edited + 1;
      RAISE NOTICE 'uploads_private_content_rewrite down: %.% row % edited since the rewrite, not restored', b.source_table, b.column_name, b.row_id;
    END IF;
  END LOOP;

  RAISE NOTICE 'uploads_private_content_rewrite down: restored %, edited since (not restored) %, missing %', restored, edited, gone;
END
$$;
