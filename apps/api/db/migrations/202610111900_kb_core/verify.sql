-- 202610111900_kb_core: runs after each phase of this folder, inside a rolled-back transaction.
-- Must RAISE on failure. The HNSW index only exists after the post phase, so it is checked only when present.
DO $$
DECLARE
  missing text;
  r record;
BEGIN
  -- Every kb_* table exists with row level security enabled (AC-39).
  SELECT string_agg(t, ', ') INTO missing
    FROM unnest(ARRAY['kb_spaces','kb_pages','kb_page_versions','kb_page_revisions','kb_page_events',
                      'kb_links','kb_attachments','kb_tenant_settings','kb_embedding_state','kb_chunks',
                      'kb_migration_items','kb_migration_folders']) AS t
   WHERE NOT EXISTS (
     SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = t AND c.relkind = 'r' AND c.relrowsecurity);
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'kb_core verify: tables missing or without RLS: %', missing;
  END IF;

  -- No kb_* table (including ones added later) may have RLS disabled.
  SELECT string_agg(c.relname, ', ') INTO missing
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname LIKE 'kb\_%' AND NOT c.relrowsecurity;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'kb_core verify: kb_* tables with row level security disabled: %', missing;
  END IF;

  -- Key indexes (names are part of the contract: the code maps unique violations by index name).
  SELECT string_agg(i, ', ') INTO missing
    FROM unnest(ARRAY['kb_spaces_one_company_per_tenant_idx','kb_spaces_one_per_project_idx',
                      'kb_spaces_one_personal_per_owner_idx','kb_pages_short_id_key',
                      'kb_pages_sibling_position_idx','kb_pages_root_position_idx',
                      'kb_page_versions_page_id_version_key','kb_page_versions_one_open_per_page_idx',
                      'kb_page_versions_open_session_idx','kb_chunks_tsv_idx','kb_pages_id_tenant_id_key',
                      'kb_pages_parent_id_idx','kb_links_source_page_id_target_page_id_key',
                      'kb_links_source_page_id_target_spec_id_key']) AS i
   WHERE to_regclass('public.' || quote_ident(i)) IS NULL;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'kb_core verify: missing indexes: %', missing;
  END IF;

  -- The short id index is unique over all rows (no predicate).
  IF NOT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('public.kb_pages_short_id_key')
                  AND indisunique AND indpred IS NULL) THEN
    RAISE EXCEPTION 'kb_core verify: kb_pages_short_id_key must be unique without a predicate';
  END IF;

  -- Triggers.
  SELECT string_agg(x.tgname, ', ') INTO missing
    FROM (VALUES ('kb_pages_short_id_immutable', 'kb_pages'),
                 ('kb_pages_space_immutable', 'kb_pages'),
                 ('kb_page_versions_closed_frozen', 'kb_page_versions'),
                 ('kb_page_versions_guard_delete', 'kb_page_versions'),
                 ('kb_spaces_guard_update', 'kb_spaces'),
                 ('kb_spaces_guard_delete', 'kb_spaces'),
                 ('kb_spaces_check_inbox', 'kb_spaces'),
                 ('kb_pages_no_cycle', 'kb_pages'),
                 ('kb_pages_release_refs', 'kb_pages'),
                 ('kb_page_versions_no_truncate', 'kb_page_versions'),
                 ('kb_pages_no_truncate', 'kb_pages'),
                 ('kb_page_events_no_truncate', 'kb_page_events'),
                 ('kb_spaces_no_truncate', 'kb_spaces')) AS x(tgname, tbl)
   WHERE NOT EXISTS (
     SELECT 1 FROM pg_trigger g
      WHERE g.tgname = x.tgname AND g.tgrelid = to_regclass('public.' || quote_ident(x.tbl)) AND NOT g.tgisinternal);
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'kb_core verify: missing triggers: %', missing;
  END IF;

  -- The generated tsv column and the 768-dimension embedding column.
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'kb_chunks'
                    AND column_name = 'tsv' AND is_generated = 'ALWAYS') THEN
    RAISE EXCEPTION 'kb_core verify: kb_chunks.tsv must be a generated column';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a
                  WHERE a.attrelid = to_regclass('public.kb_chunks') AND a.attname = 'embedding'
                    AND format_type(a.atttypid, a.atttypmod) = 'vector(768)') THEN
    RAISE EXCEPTION 'kb_core verify: kb_chunks.embedding must be vector(768)';
  END IF;

  -- The single embedding state row.
  IF (SELECT count(*) FROM public.kb_embedding_state) <> 1 THEN
    RAISE EXCEPTION 'kb_core verify: kb_embedding_state must hold exactly one row';
  END IF;

  -- No privilege for anon/authenticated on any kb_* table or function (only when the roles exist).
  FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated') LOOP
    SELECT string_agg(c.relname, ', ') INTO missing
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname LIKE 'kb\_%'
       AND has_table_privilege(r.rolname, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER');
    IF missing IS NOT NULL THEN
      RAISE EXCEPTION 'kb_core verify: role % still holds privileges on: %', r.rolname, missing;
    END IF;
    SELECT string_agg(p.proname, ', ') INTO missing
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname LIKE 'kb\_%'
       AND has_function_privilege(r.rolname, p.oid, 'EXECUTE');
    IF missing IS NOT NULL THEN
      RAISE EXCEPTION 'kb_core verify: role % can still execute: %', r.rolname, missing;
    END IF;
  END LOOP;

  -- Post file: when the HNSW index exists it must use the hnsw method.
  IF to_regclass('public.kb_chunks_embedding_hnsw_idx') IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_am am ON am.oid = c.relam
        WHERE i.indexrelid = to_regclass('public.kb_chunks_embedding_hnsw_idx') AND am.amname = 'hnsw') THEN
    RAISE EXCEPTION 'kb_core verify: kb_chunks_embedding_hnsw_idx must use hnsw';
  END IF;
END
$$;

-- Behavioral probes. Everything below runs inside the verify transaction, which is rolled back.
-- Each probe is its own sub-block: an expected rejection is caught by SQLSTATE, an unexpected
-- acceptance raises a probe failure (P0001, never caught by the handlers).
DO $$
DECLARE
  n integer;
BEGIN
  INSERT INTO public."kb_spaces" ("id", "tenant_id", "kind") VALUES ('kbv-s-company', 'kbv-t', 'company');
  INSERT INTO public."kb_spaces" ("id", "tenant_id", "kind", "project_id") VALUES ('kbv-s-other', 'kbv-t', 'project', 'kbv-proj');
  INSERT INTO public."kb_spaces" ("id", "tenant_id", "kind", "owner_user_id") VALUES ('kbv-s-personal', 'kbv-t', 'personal', 'kbv-u');

  -- one company space per tenant
  BEGIN
    INSERT INTO public."kb_spaces" ("id", "tenant_id", "kind") VALUES ('kbv-s-company-2', 'kbv-t', 'company');
    RAISE EXCEPTION 'probe failed: a second company space was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- space owner / kind never change
  BEGIN
    UPDATE public."kb_spaces" SET "owner_user_id" = 'kbv-u2' WHERE "id" = 'kbv-s-personal';
    RAISE EXCEPTION 'probe failed: a space owner change was accepted';
  EXCEPTION WHEN restrict_violation THEN NULL;
  END;

  -- un-orphaning needs the support flag
  UPDATE public."kb_spaces" SET "orphaned_at" = CURRENT_TIMESTAMP WHERE "id" = 'kbv-s-personal';
  BEGIN
    UPDATE public."kb_spaces" SET "orphaned_at" = NULL WHERE "id" = 'kbv-s-personal';
    RAISE EXCEPTION 'probe failed: un-orphaning without the support flag was accepted';
  EXCEPTION WHEN restrict_violation THEN NULL;
  END;
  PERFORM set_config('kb.support_unorphan', 'on', true);
  UPDATE public."kb_spaces" SET "orphaned_at" = NULL WHERE "id" = 'kbv-s-personal';
  PERFORM set_config('kb.support_unorphan', 'off', true);

  -- pages
  INSERT INTO public."kb_pages" ("id", "tenant_id", "space_id", "position", "short_id", "created_by", "updated_by")
    VALUES ('kbv-p-a', 'kbv-t', 'kbv-s-company', 'a', 'kbvshort01', 'kbv-u', 'kbv-u');
  INSERT INTO public."kb_pages" ("id", "tenant_id", "space_id", "position", "short_id", "created_by", "updated_by")
    VALUES ('kbv-p-b', 'kbv-t', 'kbv-s-company', 'b', 'kbvshort02', 'kbv-u', 'kbv-u');
  INSERT INTO public."kb_pages" ("id", "tenant_id", "space_id", "parent_id", "position", "short_id", "created_by", "updated_by")
    VALUES ('kbv-p-c', 'kbv-t', 'kbv-s-company', 'kbv-p-a', 'a', 'kbvshort03', 'kbv-u', 'kbv-u');

  BEGIN
    UPDATE public."kb_pages" SET "short_id" = 'kbvshort99' WHERE "id" = 'kbv-p-a';
    RAISE EXCEPTION 'probe failed: a short_id update was accepted';
  EXCEPTION WHEN restrict_violation THEN NULL;
  END;

  BEGIN
    UPDATE public."kb_pages" SET "space_id" = 'kbv-s-other' WHERE "id" = 'kbv-p-a';
    RAISE EXCEPTION 'probe failed: a page space change was accepted';
  EXCEPTION WHEN restrict_violation THEN NULL;
  END;

  -- one position per non-trashed sibling; free again once the sibling is trashed
  BEGIN
    INSERT INTO public."kb_pages" ("id", "tenant_id", "space_id", "position", "short_id", "created_by", "updated_by")
      VALUES ('kbv-p-d', 'kbv-t', 'kbv-s-company', 'a', 'kbvshort04', 'kbv-u', 'kbv-u');
    RAISE EXCEPTION 'probe failed: two live root siblings with one position were accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO public."kb_pages" ("id", "tenant_id", "space_id", "parent_id", "position", "short_id", "created_by", "updated_by")
      VALUES ('kbv-p-e', 'kbv-t', 'kbv-s-company', 'kbv-p-a', 'a', 'kbvshort05', 'kbv-u', 'kbv-u');
    RAISE EXCEPTION 'probe failed: two live child siblings with one position were accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  UPDATE public."kb_pages" SET "deleted_at" = CURRENT_TIMESTAMP WHERE "id" = 'kbv-p-c';
  INSERT INTO public."kb_pages" ("id", "tenant_id", "space_id", "parent_id", "position", "short_id", "created_by", "updated_by")
    VALUES ('kbv-p-e', 'kbv-t', 'kbv-s-company', 'kbv-p-a', 'a', 'kbvshort05', 'kbv-u', 'kbv-u');

  -- cycles
  BEGIN
    UPDATE public."kb_pages" SET "parent_id" = 'kbv-p-e' WHERE "id" = 'kbv-p-a';
    RAISE EXCEPTION 'probe failed: a page cycle was accepted';
  EXCEPTION WHEN restrict_violation THEN NULL;
  END;

  -- inbox must be a page of the same space
  BEGIN
    UPDATE public."kb_spaces" SET "inbox_page_id" = 'kbv-p-a' WHERE "id" = 'kbv-s-personal';
    RAISE EXCEPTION 'probe failed: an inbox page of another space was accepted';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  -- versions: one open row per page
  INSERT INTO public."kb_page_versions" ("id", "tenant_id", "page_id", "version", "title", "content_md", "source", "actor_id")
    VALUES ('kbv-v-1', 'kbv-t', 'kbv-p-b', 1, 'Title secret', 'Body with secret value', 'human', 'kbv-u');
  BEGIN
    INSERT INTO public."kb_page_versions" ("id", "tenant_id", "page_id", "version", "title", "content_md", "source", "actor_id")
      VALUES ('kbv-v-2', 'kbv-t', 'kbv-p-b', 2, 't', 'c', 'agent', 'kbv-u2');
    RAISE EXCEPTION 'probe failed: two open version rows for one page were accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    UPDATE public."kb_page_versions" SET "redacted_at" = (clock_timestamp() AT TIME ZONE 'UTC') + interval '1 day'
     WHERE "id" = 'kbv-v-1';
    RAISE EXCEPTION 'probe failed: a future redacted_at on an open version row was accepted';
  EXCEPTION WHEN restrict_violation THEN NULL;
  END;
  BEGIN
    UPDATE public."kb_page_versions" SET "actor_id" = 'kbv-u2' WHERE "id" = 'kbv-v-1';
    RAISE EXCEPTION 'probe failed: an identity change of an open version row was accepted';
  EXCEPTION WHEN restrict_violation THEN NULL;
  END;
  -- open to closed is allowed
  UPDATE public."kb_page_versions" SET "closed_at" = CURRENT_TIMESTAMP WHERE "id" = 'kbv-v-1';
  -- closed rows are frozen
  BEGIN
    UPDATE public."kb_page_versions" SET "last_save_at" = CURRENT_TIMESTAMP + interval '1 hour' WHERE "id" = 'kbv-v-1';
    RAISE EXCEPTION 'probe failed: a last_save_at update of a closed version was accepted';
  EXCEPTION WHEN restrict_violation THEN NULL;
  END;
  BEGIN
    UPDATE public."kb_page_versions" SET "title" = 'x' WHERE "id" = 'kbv-v-1';
    RAISE EXCEPTION 'probe failed: a title update without redacted_at was accepted';
  EXCEPTION WHEN restrict_violation THEN NULL;
  END;
  BEGIN
    UPDATE public."kb_page_versions" SET "title" = 'x', "redacted_at" = (clock_timestamp() AT TIME ZONE 'UTC') + interval '1 day'
     WHERE "id" = 'kbv-v-1';
    RAISE EXCEPTION 'probe failed: a future redacted_at was accepted';
  EXCEPTION WHEN restrict_violation THEN NULL;
  END;
  BEGIN
    UPDATE public."kb_page_versions" SET "content_md" = repeat('x', 500), "redacted_at" = clock_timestamp() AT TIME ZONE 'UTC'
     WHERE "id" = 'kbv-v-1';
    RAISE EXCEPTION 'probe failed: a redaction that grows the content was accepted';
  EXCEPTION WHEN restrict_violation THEN NULL;
  END;
  -- a redaction (title + content with a new redacted_at) is accepted
  UPDATE public."kb_page_versions"
     SET "title" = 'Title [redacted]', "content_md" = 'Body with [redacted]', "redacted_at" = clock_timestamp() AT TIME ZONE 'UTC'
   WHERE "id" = 'kbv-v-1';
  -- a direct delete of a version row is refused
  BEGIN
    DELETE FROM public."kb_page_versions" WHERE "id" = 'kbv-v-1';
    RAISE EXCEPTION 'probe failed: a direct delete of a version row was accepted';
  EXCEPTION WHEN restrict_violation THEN NULL;
  END;
  -- the purge of the page cascades to its versions
  DELETE FROM public."kb_pages" WHERE "id" = 'kbv-p-b';
  SELECT count(*) INTO n FROM public."kb_page_versions" WHERE "page_id" = 'kbv-p-b';
  IF n <> 0 THEN
    RAISE EXCEPTION 'probe failed: the page purge left % version rows', n;
  END IF;

  -- a space id never changes, and a space is deleted only with kb.purge
  BEGIN
    UPDATE public."kb_spaces" SET "id" = 'kbv-s-renamed' WHERE "id" = 'kbv-s-other';
    RAISE EXCEPTION 'probe failed: a space id change was accepted';
  EXCEPTION WHEN restrict_violation THEN NULL;
  END;
  BEGIN
    DELETE FROM public."kb_spaces" WHERE "id" = 'kbv-s-other';
    RAISE EXCEPTION 'probe failed: a space delete without kb.purge was accepted';
  EXCEPTION WHEN restrict_violation THEN NULL;
  END;
  PERFORM set_config('kb.purge', 'on', true);
  DELETE FROM public."kb_spaces" WHERE "id" = 'kbv-s-other';
  PERFORM set_config('kb.purge', 'off', true);
  SELECT count(*) INTO n FROM public."kb_spaces" WHERE "id" = 'kbv-s-other';
  IF n <> 0 THEN
    RAISE EXCEPTION 'probe failed: the space delete with kb.purge did not delete the row';
  END IF;

  -- a scalar in signals gives a check violation (23514), not an invalid-parameter error
  BEGIN
    INSERT INTO public."kb_migration_items" ("id", "tenant_id", "old_document_id", "signals")
      VALUES ('kbv-m-1', 'kbv-t', 'kbv-old', '1'::jsonb);
    RAISE EXCEPTION 'probe failed: a scalar signals value was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END
$$;
