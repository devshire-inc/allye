-- allye:no-transaction
-- allye:statement-timeout=60min
-- 202610242343_uploads_private_content_rewrite: phase post (after the new build is healthy).
-- ALY-221.1 (BR-01, BR-02, BR-03, BR-05, AC-01, AC-02, AC-03, AC-05, D-30..D-33, NFR-01): rewrites legacy public
-- bucket URLs in content to the relative attachment reference /api/storage/<attachments.id>.
--
-- Rewritten columns (each against its OWN attachment entity, D-31):
--   comments.content ('comment', comments.id)      specs.content ('spec', specs.id)
--   spec_versions.content ('spec', its spec_id; tenant through specs)
--   epics.description ('epic', epics.id)           tasks.notes ('task', tasks.id)
-- Scan-only columns (projects.description, memories.content, kb_pages.content_md, ...) are NOT touched here;
-- they are counted by inventory.sql (ALY-221.2).
--
-- Match rules (D-32): the URL token is the run of characters from 'https://' or 'storage://' up to whitespace,
-- ')', ']', a quote, '<' or '>'. Allowed forms: https://<host>/storage/v1/object/public/uploads/<path>,
-- https://<host>/storage/v1/<path>, storage://uploads/<path>, each optionally followed by '?query' (stripped on
-- rewrite). <host> is gevtarbqbhspdnhqwyio.supabase.co or [a-z0-9]{20}.supabase.co. <path> is
-- <tenant>/(comment|epic|spec|task)/<uuid>/<uuid>.(jpg|png|webp|gif), the tenant equal to the row's tenant, no '%'.
-- A token is replaced only when EXACTLY ONE attachment has the row's tenant_id, that storage_path and the row's own
-- (entity_type, entity_id) (D-33); zero or several, another host or tenant, a percent-encoded or malformed token
-- are left untouched and counted in the NOTICE lines. Matching is by token, so every markup context is covered and
-- fenced code is rewritten too. Already rewritten '/api/storage/<uuid>' holds no allowed form: a re-run changes
-- nothing. updated_at is never bumped.
--
-- Batches (NFR-01): this file is no-transaction on purpose. Each DO block COMMITs after every batch of at most
-- 200 rows ordered by primary key (allowed because the runner sends the statement outside a transaction); a batch
-- locks only its own rows (SELECT ... FOR UPDATE) and copies each row it changes into the backup BEFORE updating
-- it, in the same batch transaction. A failure leaves committed batches in place; re-running resumes (the copy is
-- ON CONFLICT DO NOTHING keyed by (source_table, row_id, column_name); rows already rewritten are no longer candidates).
-- Limitation: a row restored to legacy text by a stale client after a first run is rewritten again but its backup row
-- keeps the first original, so down.sql lists it as edited and does not restore it.

CREATE SCHEMA IF NOT EXISTS allye_ops;

CREATE TABLE IF NOT EXISTS allye_ops.uploads_private_content_backup (
  source_table     text        NOT NULL,
  row_id           text        NOT NULL,
  column_name      text        NOT NULL,
  tenant_id        text        NOT NULL,
  original         text        NOT NULL,
  rewritten_sha256 text        NOT NULL,
  saved_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_table, row_id, column_name)
);

COMMENT ON TABLE allye_ops.uploads_private_content_backup IS
  'Original text of every content row rewritten by db/migrations/202610242343_uploads_private_content_rewrite (ALY-221); read by its down.sql. Dropped by a later migration after sign-off.';

ALTER TABLE allye_ops.uploads_private_content_backup ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE allye_ops.uploads_private_content_backup FROM PUBLIC;

DO $$
DECLARE
  role_name text;
  grant_row record;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE allye_ops.uploads_private_content_backup FROM %I', role_name);
    END IF;
  END LOOP;
  -- Any other grantee (e.g. from global default ACLs such as Supabase's), table and column level,
  -- except the owner and superusers. PUBLIC (grantee 0) is covered by the REVOKE above for the table.
  FOR grant_row IN
    SELECT DISTINCT r.rolname
      FROM pg_class c
      CROSS JOIN LATERAL aclexplode(c.relacl) x
      JOIN pg_roles r ON r.oid = x.grantee
     WHERE c.oid = 'allye_ops.uploads_private_content_backup'::regclass
       AND x.grantee <> c.relowner
       AND NOT r.rolsuper
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE allye_ops.uploads_private_content_backup FROM %I', grant_row.rolname);
  END LOOP;
  FOR grant_row IN
    SELECT DISTINCT a.attname, x.grantee, r.rolname
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      CROSS JOIN LATERAL aclexplode(a.attacl) x
      LEFT JOIN pg_roles r ON r.oid = x.grantee
     WHERE a.attrelid = 'allye_ops.uploads_private_content_backup'::regclass
       AND a.attnum > 0
       AND NOT a.attisdropped
       AND x.grantee <> c.relowner
       AND NOT coalesce(r.rolsuper, false)
  LOOP
    EXECUTE format('REVOKE ALL (%I) ON TABLE allye_ops.uploads_private_content_backup FROM %s', grant_row.attname,
                   CASE WHEN grant_row.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(grant_row.rolname) END);
  END LOOP;
END
$$;

-- Session-local helper (pg_temp: nothing is left in public or allye_ops). The runner keeps one connection for
-- the whole file, so it lives until the last statement and is dropped explicitly at the end.
CREATE OR REPLACE FUNCTION pg_temp.uploads_rewrite_text(
  p_text text, p_tenant text, p_etype text, p_eid text,
  OUT new_text text, OUT n_rewritten integer, OUT n_host integer, OUT n_tenant integer,
  OUT n_percent integer, OUT n_malformed integer, OUT n_unmatched integer, OUT n_ambiguous integer)
LANGUAGE plpgsql AS $fn$
DECLARE
  token_re   constant text := '(https://[^][:space:])"''<>]*|storage://[^][:space:])"''<>]*)';
  host_re    constant text := '^https://(?:gevtarbqbhspdnhqwyio|[a-z0-9]{20})\.supabase\.co/';
  https_re   constant text := '^https://(?:gevtarbqbhspdnhqwyio|[a-z0-9]{20})\.supabase\.co/storage/v1/(?:object/public/uploads/)?([^?]*)(?:\?.*)?$';
  storage_re constant text := '^storage://uploads/([^?]*)(?:\?.*)?$';
  path_re    constant text := '^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/(comment|epic|spec|task)/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpg|png|webp|gif)$';
  rest text := p_text;
  out_text text := '';
  tok text;
  pos integer;
  repl text;
  path text;
  parts text[];
  ids text[];
BEGIN
  n_rewritten := 0; n_host := 0; n_tenant := 0; n_percent := 0; n_malformed := 0; n_unmatched := 0; n_ambiguous := 0;
  IF p_text IS NULL THEN
    new_text := NULL;
    RETURN;
  END IF;
  LOOP
    tok := substring(rest from token_re);
    EXIT WHEN tok IS NULL;
    pos := strpos(rest, tok);
    repl := tok;
    IF tok ~ '^https://[^/]*/storage/v1/' OR tok ~ '^storage://uploads/' THEN
      IF tok LIKE 'https://%' AND tok !~ host_re THEN
        n_host := n_host + 1;
      ELSE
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
            SELECT array_agg(a.id) INTO ids
              FROM (SELECT x.id FROM public.attachments x
                     WHERE x.tenant_id = p_tenant AND x.storage_path = path
                       AND x.entity_type = p_etype AND x.entity_id = p_eid
                     LIMIT 2) a;
            IF ids IS NULL THEN
              n_unmatched := n_unmatched + 1;
            ELSIF array_length(ids, 1) > 1 THEN
              n_ambiguous := n_ambiguous + 1;
            ELSE
              repl := '/api/storage/' || lower(ids[1]);
              n_rewritten := n_rewritten + 1;
            END IF;
          END IF;
        END IF;
      END IF;
    END IF;
    out_text := out_text || left(rest, pos - 1) || repl;
    rest := substr(rest, pos + length(tok));
  END LOOP;
  new_text := out_text || rest;
END
$fn$;

DO $$
DECLARE
  batch_size constant integer := 200;
  cfg record;
  last_id text;
  batch jsonb;
  item jsonb;
  res record;
  seen integer;
  t_rows bigint; t_changed bigint; t_rewritten bigint; t_host bigint; t_tenant bigint; t_percent bigint;
  t_malformed bigint; t_unmatched bigint; t_ambiguous bigint;
BEGIN
  IF to_regclass('public.attachments') IS NULL THEN
    RAISE NOTICE 'uploads_private_content_rewrite: public.attachments is missing, nothing to rewrite';
    RETURN;
  END IF;

  FOR cfg IN
    SELECT *
      FROM (VALUES
        (1, 'comments',      'content',     'public.comments t',                                                    't.tenant_id', 't.id',      'comment'),
        (2, 'specs',         'content',     'public.specs t',                                                       't.tenant_id', 't.id',      'spec'),
        (3, 'spec_versions', 'content',     'public.spec_versions t JOIN public.specs s ON s.id = t.spec_id',       's.tenant_id', 't.spec_id', 'spec'),
        (4, 'epics',         'description', 'public.epics t',                                                       't.tenant_id', 't.id',      'epic'),
        (5, 'tasks',         'notes',       'public.tasks t',                                                       't.tenant_id', 't.id',      'task')
      ) AS v(ord, tbl, col, from_sql, tenant_sql, eid_sql, etype)
     ORDER BY ord
  LOOP
    IF to_regclass('public.' || cfg.tbl) IS NULL
       OR NOT EXISTS (SELECT 1 FROM pg_attribute
                       WHERE attrelid = to_regclass('public.' || cfg.tbl) AND attname = cfg.col
                         AND attnum > 0 AND NOT attisdropped)
       OR (cfg.tbl = 'spec_versions' AND to_regclass('public.specs') IS NULL) THEN
      RAISE NOTICE 'uploads_private_content_rewrite: %.% is missing, skipped', cfg.tbl, cfg.col;
      CONTINUE;
    END IF;

    last_id := '';
    t_rows := 0; t_changed := 0; t_rewritten := 0; t_host := 0; t_tenant := 0; t_percent := 0;
    t_malformed := 0; t_unmatched := 0; t_ambiguous := 0;

    LOOP
      EXECUTE format(
        'SELECT coalesce(jsonb_agg(to_jsonb(b) ORDER BY b.id), ''[]''::jsonb) FROM ('
        || 'SELECT t.id AS id, %s AS tenant_id, %s AS entity_id, t.%I AS val FROM %s '
        || 'WHERE t.id > $1 AND (t.%I LIKE ''%%/storage/v1/%%'' OR t.%I LIKE ''%%storage://uploads/%%'') '
        || 'ORDER BY t.id LIMIT %s FOR UPDATE OF t) b',
        cfg.tenant_sql, cfg.eid_sql, cfg.col, cfg.from_sql, cfg.col, cfg.col, batch_size)
        INTO batch USING last_id;

      seen := jsonb_array_length(batch);
      EXIT WHEN seen = 0;

      FOR item IN SELECT value FROM jsonb_array_elements(batch) LOOP
        last_id := item ->> 'id';
        t_rows := t_rows + 1;
        SELECT * INTO res FROM pg_temp.uploads_rewrite_text(item ->> 'val', item ->> 'tenant_id', cfg.etype, item ->> 'entity_id');
        t_host := t_host + res.n_host; t_tenant := t_tenant + res.n_tenant; t_percent := t_percent + res.n_percent;
        t_malformed := t_malformed + res.n_malformed; t_unmatched := t_unmatched + res.n_unmatched;
        t_ambiguous := t_ambiguous + res.n_ambiguous;
        IF res.n_rewritten > 0 AND res.new_text IS DISTINCT FROM (item ->> 'val') THEN
          INSERT INTO allye_ops.uploads_private_content_backup
                 (source_table, row_id, column_name, tenant_id, original, rewritten_sha256)
          VALUES (cfg.tbl, item ->> 'id', cfg.col, item ->> 'tenant_id', item ->> 'val',
                  encode(sha256(convert_to(res.new_text, 'UTF8')), 'hex'))
          ON CONFLICT (source_table, row_id, column_name) DO NOTHING;
          EXECUTE format('UPDATE public.%I SET %I = $1 WHERE id = $2', cfg.tbl, cfg.col)
            USING res.new_text, item ->> 'id';
          t_changed := t_changed + 1;
          t_rewritten := t_rewritten + res.n_rewritten;
        END IF;
      END LOOP;

      COMMIT;
      EXIT WHEN seen < batch_size;
    END LOOP;

    RAISE NOTICE 'uploads_private_content_rewrite: %.%: candidate rows %, rows changed %, tokens rewritten %, left: non-allowed host %, foreign tenant %, percent-encoded %, malformed %, no own-entity attachment %, ambiguous %',
      cfg.tbl, cfg.col, t_rows, t_changed, t_rewritten, t_host, t_tenant, t_percent, t_malformed, t_unmatched, t_ambiguous;
  END LOOP;
END
$$;

DROP FUNCTION IF EXISTS pg_temp.uploads_rewrite_text(text, text, text, text);
