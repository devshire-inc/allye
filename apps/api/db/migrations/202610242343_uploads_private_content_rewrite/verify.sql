-- 202610242343_uploads_private_content_rewrite: runs after the post phase of this folder, inside a transaction that
-- is always rolled back (ALY-221.2, AC-08, D-34). RAISEs EXCEPTION on failure; passes on empty or missing tables
-- (HML has no data and no bucket).
--   (a) Rewritten columns (comments.content, specs.content, spec_versions.content, epics.description, tasks.notes):
--       FAILS when a token the rewrite WOULD replace is still in the text (allowed host, tenant of the row, exactly
--       one own-entity attachment): the rewrite is incomplete. Tokens the rewrite deliberately leaves (non-allowed
--       host, foreign tenant, percent-encoded, malformed, no attachment, foreign entity, ambiguous) are
--       dispositioned: counted in a NOTICE, never a failure.
--   (b) Scan-only columns: a non-zero count raises a WARNING "needs Bruno sign-off" (not a failure); zero is silent.
--   (c) allye_ops.uploads_private_content_backup, when present: RLS on, no policy, no privilege beyond the owner
--       and superusers (PUBLIC, anon, authenticated, service_role or any other grantee, table and column level).
--       A missing backup table is a no-op migration: NOTICE and pass.
-- The classification mirrors 00_rewrite.post.sql and inventory.sql (same regexes).

CREATE FUNCTION pg_temp.uploads_verify_classify(
  p_text text, p_tenant text, p_etype text, p_eid text,
  OUT n_rewritable integer, OUT n_host integer, OUT n_tenant integer, OUT n_percent integer,
  OUT n_malformed integer, OUT n_unmatched integer, OUT n_foreign_entity integer, OUT n_ambiguous integer)
LANGUAGE plpgsql AS $fn$
DECLARE
  token_re   constant text := '(https://[^][:space:])"''<>]*|storage://[^][:space:])"''<>]*)';
  host_re    constant text := '^https://(?:gevtarbqbhspdnhqwyio|[a-z0-9]{20})\.supabase\.co/';
  https_re   constant text := '^https://(?:gevtarbqbhspdnhqwyio|[a-z0-9]{20})\.supabase\.co/storage/v1/(?:object/public/uploads/)?([^?]*)(?:\?.*)?$';
  storage_re constant text := '^storage://uploads/([^?]*)(?:\?.*)?$';
  path_re    constant text := '^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/(comment|epic|spec|task)/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpg|png|webp|gif)$';
  tok text;
  path text;
  parts text[];
  own bigint;
  total bigint;
BEGIN
  n_rewritable := 0; n_host := 0; n_tenant := 0; n_percent := 0; n_malformed := 0;
  n_unmatched := 0; n_foreign_entity := 0; n_ambiguous := 0;
  IF p_text IS NULL THEN RETURN; END IF;
  FOR tok IN SELECT m.g[1] FROM regexp_matches(p_text, token_re, 'g') AS m(g) LOOP
    CONTINUE WHEN NOT (tok ~ '^https://[^/]*/storage/v1/' OR tok ~ '^storage://uploads/');
    IF tok LIKE 'https://%' AND tok !~ host_re THEN
      n_host := n_host + 1;
      CONTINUE;
    END IF;
    path := CASE WHEN tok LIKE 'https://%' THEN substring(tok from https_re) ELSE substring(tok from storage_re) END;
    IF path IS NULL THEN
      n_malformed := n_malformed + 1;
    ELSIF position('%' in path) > 0 THEN
      n_percent := n_percent + 1;
    ELSE
      parts := regexp_match(path, path_re);
      IF parts IS NULL THEN
        n_malformed := n_malformed + 1;
      ELSIF parts[1] <> p_tenant THEN
        n_tenant := n_tenant + 1;
      ELSE
        SELECT count(*) FILTER (WHERE a.entity_type = p_etype AND a.entity_id = p_eid), count(*)
          INTO own, total
          FROM public.attachments a
         WHERE a.tenant_id = p_tenant AND a.storage_path = path;
        IF own = 1 THEN n_rewritable := n_rewritable + 1;
        ELSIF own > 1 THEN n_ambiguous := n_ambiguous + 1;
        ELSIF total > 0 THEN n_foreign_entity := n_foreign_entity + 1;
        ELSE n_unmatched := n_unmatched + 1;
        END IF;
      END IF;
    END IF;
  END LOOP;
END
$fn$;

DO $$
DECLARE
  backup constant text := 'allye_ops.uploads_private_content_backup';
  cfg record;
  item record;
  res record;
  t_rewritable bigint; t_host bigint; t_tenant bigint; t_percent bigint; t_malformed bigint;
  t_unmatched bigint; t_foreign bigint; t_ambiguous bigint;
  failures text := '';
  n bigint;
  backup_oid regclass;
  leftover text;
  is_rls boolean;
BEGIN
  -- (a) rewritten columns -------------------------------------------------------------------------------------
  IF to_regclass('public.attachments') IS NULL THEN
    RAISE NOTICE 'uploads_private_content_rewrite verify: public.attachments is missing, rewritten columns not checked';
  ELSE
    FOR cfg IN
      SELECT *
        FROM (VALUES
          (1, 'comments',      'content',     'public.comments t',                                              't.tenant_id', 't.id',      'comment'),
          (2, 'specs',         'content',     'public.specs t',                                                 't.tenant_id', 't.id',      'spec'),
          (3, 'spec_versions', 'content',     'public.spec_versions t JOIN public.specs s ON s.id = t.spec_id', 's.tenant_id', 't.spec_id', 'spec'),
          (4, 'epics',         'description', 'public.epics t',                                                 't.tenant_id', 't.id',      'epic'),
          (5, 'tasks',         'notes',       'public.tasks t',                                                 't.tenant_id', 't.id',      'task')
        ) AS v(ord, tbl, col, from_sql, tenant_sql, eid_sql, etype)
       ORDER BY ord
    LOOP
      IF to_regclass('public.' || cfg.tbl) IS NULL
         OR NOT EXISTS (SELECT 1 FROM pg_attribute
                         WHERE attrelid = to_regclass('public.' || cfg.tbl) AND attname = cfg.col
                           AND attnum > 0 AND NOT attisdropped)
         OR (cfg.tbl = 'spec_versions' AND to_regclass('public.specs') IS NULL) THEN
        RAISE NOTICE 'uploads_private_content_rewrite verify: %.% is missing, skipped', cfg.tbl, cfg.col;
        CONTINUE;
      END IF;
      t_rewritable := 0; t_host := 0; t_tenant := 0; t_percent := 0; t_malformed := 0;
      t_unmatched := 0; t_foreign := 0; t_ambiguous := 0;
      FOR item IN EXECUTE format(
        'SELECT (%s)::text AS tenant_id, (%s)::text AS entity_id, t.%I::text AS val FROM %s '
        || 'WHERE t.%I LIKE ''%%/storage/v1/%%'' OR t.%I LIKE ''%%storage://uploads/%%''',
        cfg.tenant_sql, cfg.eid_sql, cfg.col, cfg.from_sql, cfg.col, cfg.col)
      LOOP
        SELECT * INTO res FROM pg_temp.uploads_verify_classify(item.val, item.tenant_id, cfg.etype, item.entity_id);
        t_rewritable := t_rewritable + res.n_rewritable; t_host := t_host + res.n_host;
        t_tenant := t_tenant + res.n_tenant; t_percent := t_percent + res.n_percent;
        t_malformed := t_malformed + res.n_malformed; t_unmatched := t_unmatched + res.n_unmatched;
        t_foreign := t_foreign + res.n_foreign_entity; t_ambiguous := t_ambiguous + res.n_ambiguous;
      END LOOP;
      IF t_host + t_tenant + t_percent + t_malformed + t_unmatched + t_foreign + t_ambiguous > 0 THEN
        RAISE NOTICE 'uploads_private_content_rewrite verify: %.% dispositioned (left on purpose): non-allowed host %, foreign tenant %, percent-encoded %, malformed %, no attachment %, foreign entity %, ambiguous %',
          cfg.tbl, cfg.col, t_host, t_tenant, t_percent, t_malformed, t_unmatched, t_foreign, t_ambiguous;
      END IF;
      IF t_rewritable > 0 THEN
        failures := failures || format(' %s.%s: %s token(s) the rewrite would replace are still present;', cfg.tbl, cfg.col, t_rewritable);
      END IF;
    END LOOP;
  END IF;
  IF failures <> '' THEN
    RAISE EXCEPTION 'uploads_private_content_rewrite verify: rewrite incomplete:%', failures;
  END IF;

  -- (b) scan-only columns: flag, never fail ---------------------------------------------------------------------
  FOR cfg IN
    SELECT *
      FROM (VALUES
        ('projects', 'description'), ('project_apps', 'description'), ('memories', 'content'),
        ('todo_items', 'content'), ('kb_pages', 'content_md'), ('kb_page_versions', 'content_md'),
        ('kb_chunks', 'text'), ('spec_anchors', 'text')
      ) AS v(tbl, col)
  LOOP
    IF to_regclass('public.' || cfg.tbl) IS NULL
       OR NOT EXISTS (SELECT 1 FROM pg_attribute
                       WHERE attrelid = to_regclass('public.' || cfg.tbl) AND attname = cfg.col
                         AND attnum > 0 AND NOT attisdropped) THEN
      CONTINUE;
    END IF;
    EXECUTE format(
      'SELECT count(*) FROM public.%I t WHERE t.%I LIKE ''%%/storage/v1/%%'' OR t.%I LIKE ''%%storage://uploads/%%''',
      cfg.tbl, cfg.col, cfg.col) INTO n;
    IF n > 0 THEN
      RAISE WARNING 'uploads_private_content_rewrite verify: needs Bruno sign-off: scan-only column %.% holds % row(s) with a bucket URL reference (not rewritten here; inventory.sql has the detail)',
        cfg.tbl, cfg.col, n;
    END IF;
  END LOOP;

  -- (c) backup table grants and RLS (AC-01) -------------------------------------------------------------------
  backup_oid := to_regclass(backup);
  IF backup_oid IS NULL THEN
    RAISE NOTICE 'uploads_private_content_rewrite verify: % does not exist (nothing was rewritten); grants not checked', backup;
  ELSE
    SELECT c.relrowsecurity INTO is_rls FROM pg_class c WHERE c.oid = backup_oid;
    IF NOT coalesce(is_rls, false) THEN
      RAISE EXCEPTION 'uploads_private_content_rewrite verify: RLS is off on %', backup;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = backup_oid) THEN
      RAISE EXCEPTION 'uploads_private_content_rewrite verify: % has a policy; it must have none', backup;
    END IF;

    SELECT string_agg(DISTINCT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE r.rolname END || ' ' || x.privilege_type, ', ')
      INTO leftover
      FROM pg_class c
      CROSS JOIN LATERAL aclexplode(c.relacl) x
      LEFT JOIN pg_roles r ON r.oid = x.grantee
     WHERE c.oid = backup_oid
       AND x.grantee <> c.relowner
       AND NOT coalesce(r.rolsuper, false);
    IF leftover IS NOT NULL THEN
      RAISE EXCEPTION 'uploads_private_content_rewrite verify: privileges on % beyond the owner: %', backup, leftover;
    END IF;

    SELECT string_agg(DISTINCT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE r.rolname END || ' ' || x.privilege_type || '(' || a.attname || ')', ', ')
      INTO leftover
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      CROSS JOIN LATERAL aclexplode(a.attacl) x
      LEFT JOIN pg_roles r ON r.oid = x.grantee
     WHERE a.attrelid = backup_oid
       AND a.attnum > 0
       AND NOT a.attisdropped
       AND x.grantee <> c.relowner
       AND NOT coalesce(r.rolsuper, false);
    IF leftover IS NOT NULL THEN
      RAISE EXCEPTION 'uploads_private_content_rewrite verify: column privileges on % beyond the owner: %', backup, leftover;
    END IF;
  END IF;
END
$$;
