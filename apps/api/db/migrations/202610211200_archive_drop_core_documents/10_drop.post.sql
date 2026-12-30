-- 202610211200_archive_drop_core_documents: phase post (after the new build answers /health).
-- allye:lock-timeout=5s
-- allye:statement-timeout=1min
--
-- Step 2/2 of the Core Documents retirement (ALY-173; BR-02, AC-01, AC-02, AC-05, AC-08, NFR-01):
-- drop public.user_core_documents and public.core_documents after proving that every row is in the
-- archive written by 00_archive.post.sql.
--
-- Fails closed, under an ACCESS EXCLUSIVE lock on both tables taken by the first statement (no reader
-- or writer until the drop commits). The lock timeout is 5 seconds: user_core_documents has a foreign
-- key to users, so its drop also needs a lock on users, and an unlucky queue behind a long
-- transaction must give up quickly instead of blocking logins. A timeout aborts the whole file with
-- nothing changed (tables and archive intact); re-running the post phase succeeds.
--
-- Invariant, per table that still exists:
--   - the archive exists, otherwise the file refuses;
--   - every source id is present in the archive and the md5 of every column of the source row equals
--     the archived copy (source EXCEPT archive is empty); a missing or different row raises and nothing
--     is dropped;
--   - archived ids that no longer exist in the source (deleted after the copy, e.g. by a user deletion
--     between the two files) do not block the drop: they are counted and printed, and they stay in the
--     archive until the purge (docs/runbooks/core-documents-archive.md, per-user erasure).
-- The counts observed at apply time are printed with RAISE NOTICE (nothing is hard-coded).
--
-- Idempotent: a database without the tables (rerun, or built from the new prisma/schema.prisma)
-- finds nothing to check and drops nothing (DROP ... IF EXISTS). No CASCADE: a dependent object
-- blocks RESTRICT loudly.
--
-- If this file refuses because rows are missing or differ, rerun the body of 00_archive.post.sql by
-- hand (it only adds missing ids), investigate the rows reported by id, then re-run the post phase.

DO $$
DECLARE
  src_name text;
  arch_name text;
  existing text[] := ARRAY[]::text[];
  col_list text;
  src_n bigint;
  arch_n bigint;
  missing bigint;
  differing bigint;
  archive_only bigint;
  bad_ids text;
BEGIN
  FOREACH src_name IN ARRAY ARRAY['user_core_documents', 'core_documents'] LOOP
    IF to_regclass(format('public.%I', src_name)) IS NOT NULL THEN
      existing := existing || src_name;
    ELSE
      RAISE NOTICE 'archive_drop_core_documents drop: public.% does not exist, nothing to drop', src_name;
    END IF;
  END LOOP;
  IF array_length(existing, 1) IS NULL THEN
    RETURN;
  END IF;

  -- No reader or writer until the drop commits. First statement; lock_timeout (5s) applies.
  EXECUTE format('LOCK TABLE %s IN ACCESS EXCLUSIVE MODE',
                 (SELECT string_agg(format('public.%I', n), ', ' ORDER BY n DESC) FROM unnest(existing) AS n));

  FOREACH src_name IN ARRAY existing LOOP
    arch_name := 'archived_' || src_name;
    IF to_regclass(format('allye_ops.%I', arch_name)) IS NULL THEN
      RAISE EXCEPTION 'archive_drop_core_documents drop refused: allye_ops.% is missing; rerun the body of 00_archive.post.sql, then re-run', arch_name;
    END IF;

    SELECT string_agg(format('%I', a.attname), ', ' ORDER BY a.attnum)
      INTO col_list
      FROM pg_attribute a
     WHERE a.attrelid = format('public.%I', src_name)::regclass AND a.attnum > 0 AND NOT a.attisdropped;

    EXECUTE format('SELECT count(*) FROM public.%I', src_name) INTO src_n;
    EXECUTE format('SELECT count(*) FROM allye_ops.%I', arch_name) INTO arch_n;

    -- Source rows whose id is not archived.
    EXECUTE format(
      'SELECT count(*), string_agg(id, '', '' ORDER BY id) FILTER (WHERE rn <= 20) '
      'FROM (SELECT s.id, row_number() OVER (ORDER BY s.id) AS rn FROM public.%I s '
      'WHERE NOT EXISTS (SELECT 1 FROM allye_ops.%I a WHERE a.id = s.id)) m',
      src_name, arch_name)
      INTO missing, bad_ids;
    IF missing > 0 THEN
      RAISE EXCEPTION 'archive_drop_core_documents drop refused: % row(s) of public.% are not in allye_ops.% (written after 00_archive.post.sql ran); first ids: %. Nothing was dropped',
        missing, src_name, arch_name, bad_ids;
    END IF;

    -- Source rows whose per-row md5 of all columns differs from the archived copy (source EXCEPT archive).
    EXECUTE format(
      'SELECT count(*), string_agg(id, '', '' ORDER BY id) FILTER (WHERE rn <= 20) '
      'FROM (SELECT x.id, row_number() OVER (ORDER BY x.id) AS rn FROM ('
      'SELECT s.id, md5(ROW(%1$s)::text) AS h FROM public.%2$I s '
      'EXCEPT SELECT a.id, md5(ROW(%1$s)::text) FROM allye_ops.%3$I a) x) m',
      col_list, src_name, arch_name)
      INTO differing, bad_ids;
    IF differing > 0 THEN
      RAISE EXCEPTION 'archive_drop_core_documents drop refused: % row(s) of public.% differ from allye_ops.% (changed after 00_archive.post.sql ran); first ids: %. Nothing was dropped',
        differing, src_name, arch_name, bad_ids;
    END IF;

    -- Archive rows with no source row: deleted after the copy. Not a reason to keep the table.
    EXECUTE format(
      'SELECT count(*) FROM allye_ops.%I a WHERE NOT EXISTS (SELECT 1 FROM public.%I s WHERE s.id = a.id)',
      arch_name, src_name)
      INTO archive_only;

    RAISE NOTICE 'archive_drop_core_documents drop: public.% rows=% archive_rows=% archive_only=% (all source rows archived and identical); dropping',
      src_name, src_n, arch_n, archive_only;
  END LOOP;
END
$$;

-- Dependants first (user_core_documents has the FK to users); RESTRICT aborts on any surprise.
DROP TABLE IF EXISTS public.user_core_documents RESTRICT;
DROP TABLE IF EXISTS public.core_documents RESTRICT;
