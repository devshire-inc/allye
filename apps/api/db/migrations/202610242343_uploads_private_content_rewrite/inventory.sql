-- 202610242343_uploads_private_content_rewrite: read-only inventory (ALY-221.2, AC-07, D-34).
-- Run it before and after 00_rewrite.post.sql (see README.md). It only SELECTs: no temp objects, no DDL, no
-- transaction control, so it works inside BEGIN READ ONLY (the runner does exactly that on rollback).
--
-- One result set, columns: section, source_table, column_name, category, n, tenant_id, storage_path.
--   section 'rewritten_column'   one row per category for comments.content, specs.content, spec_versions.content,
--                                epics.description, tasks.notes. Categories (token scanner and host/path rules of
--                                00_rewrite.post.sql, tokens counted once each):
--                                  non_allowed_host, foreign_tenant, percent_encoded, malformed,
--                                  unmatched         (no attachment of the tenant has that path at all),
--                                  foreign_entity    (the path is an attachment of ANOTHER entity of the tenant only),
--                                  ambiguous         (more than one own-entity attachment),
--                                  rewritable_remaining (exactly one own-entity attachment: the rewrite would
--                                                        replace it; this is what verify.sql fails on),
--                                  allowed_form_total   (every token of an allowed host or storage:// form).
--                                Category 'table_missing' (n = 1) replaces them when the table/column is absent.
--   section 'scan_only_column'   categories rows_with_reference (rows holding '/storage/v1/' or 'storage://uploads/')
--                                and allowed_form_tokens, for projects.description, project_apps.description,
--                                memories.content, todo_items.content, kb_pages.content_md,
--                                kb_page_versions.content_md, kb_chunks.text, spec_anchors.text.
--   section 'unregistered_object' objects referenced from content (any of the 13 columns) in an allowed form with a
--                                valid path that no attachments row of the path's tenant registers: one row per
--                                (column, tenant, path), n = occurrences; the first 500 per column, plus a
--                                category 'total' row (tenant_id, storage_path NULL) with the real distinct count.
-- A missing attachments table counts as an empty one (every referenced object is then unregistered).
WITH
consts AS (
  SELECT
    $r$'(https://[^][:space:])"''<>]*|storage://[^][:space:])"''<>]*)'$r$ AS token_re,
    $r$'^https://(?:gevtarbqbhspdnhqwyio|[a-z0-9]{20})\.supabase\.co/'$r$ AS host_re,
    $r$'^https://(?:gevtarbqbhspdnhqwyio|[a-z0-9]{20})\.supabase\.co/storage/v1/(?:object/public/uploads/)?([^?]*)(?:\?.*)?$'$r$ AS https_re,
    $r$'^storage://uploads/([^?]*)(?:\?.*)?$'$r$ AS storage_re,
    $r$'^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/(comment|epic|spec|task)/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpg|png|webp|gif)$'$r$ AS path_re,
    CASE WHEN to_regclass('public.attachments') IS NULL
         THEN '(SELECT NULL::text AS tenant_id, NULL::text AS storage_path, NULL::text AS entity_type, NULL::text AS entity_id WHERE false)'
         ELSE 'public.attachments' END AS att
),
-- Query templates. @...@ placeholders are replaced below; they run through query_to_xml so a missing table is
-- never planned (the guard in `cols` decides first).
tpl AS (
  SELECT
    -- classification of the tokens of one rewritten column (rules of 00_rewrite.post.sql)
    $t$
SELECT coalesce(jsonb_object_agg(s.category, s.n), '{}'::jsonb)::text AS j
  FROM (SELECT c.category, count(*) AS n
          FROM (SELECT CASE
                         WHEN NOT (k.tok ~ '^https://[^/]*/storage/v1/' OR k.tok ~ '^storage://uploads/') THEN NULL
                         WHEN k.tok LIKE 'https://%' AND k.tok !~ @HOST_RE@ THEN 'non_allowed_host'
                         WHEN p0.path IS NULL THEN 'malformed'
                         WHEN position('%' in p0.path) > 0 THEN 'percent_encoded'
                         WHEN p1.pm IS NULL THEN 'malformed'
                         WHEN p1.pm[1] <> r.tenant_id THEN 'foreign_tenant'
                         ELSE (SELECT CASE WHEN o.own = 1 THEN 'rewritable_remaining'
                                           WHEN o.own > 1 THEN 'ambiguous'
                                           WHEN o.total > 0 THEN 'foreign_entity'
                                           ELSE 'unmatched' END
                                 FROM (SELECT count(*) FILTER (WHERE a.entity_type = @ETYPE@ AND a.entity_id = r.entity_id) AS own,
                                              count(*) AS total
                                         FROM @ATT@ a
                                        WHERE a.tenant_id = r.tenant_id AND a.storage_path = p0.path) o)
                       END AS category
                  FROM (SELECT (@TENANT@)::text AS tenant_id, (@EID@)::text AS entity_id, t.@COL@::text AS val
                          FROM @FROM@
                         WHERE t.@COL@ LIKE '%/storage/v1/%' OR t.@COL@ LIKE '%storage://uploads/%') r
                  CROSS JOIN LATERAL regexp_matches(r.val, @TOKEN_RE@, 'g') AS m(g)
                  CROSS JOIN LATERAL (SELECT m.g[1] AS tok) k
                  CROSS JOIN LATERAL (SELECT CASE WHEN k.tok LIKE 'https://%' THEN substring(k.tok from @HTTPS_RE@)
                                                  ELSE substring(k.tok from @STORAGE_RE@) END AS path) p0
                  CROSS JOIN LATERAL (SELECT regexp_match(p0.path, @PATH_RE@) AS pm) p1) c
         WHERE c.category IS NOT NULL
         GROUP BY c.category) s
$t$ AS cat_tpl,
    $t$
SELECT jsonb_build_object('rows_with_reference', count(*) FILTER (WHERE y.has_ref),
                          'allowed_form_tokens', coalesce(sum(y.tk), 0))::text AS j
  FROM (SELECT true AS has_ref,
               (SELECT count(*) FROM regexp_matches(x.v, @TOKEN_RE@, 'g') AS g
                 WHERE g[1] ~ '^https://(?:gevtarbqbhspdnhqwyio|[a-z0-9]{20})\.supabase\.co/storage/v1/'
                    OR g[1] ~ '^storage://uploads/') AS tk
          FROM (SELECT t.@COL@::text AS v FROM @FROM@
                 WHERE t.@COL@ LIKE '%/storage/v1/%' OR t.@COL@ LIKE '%storage://uploads/%') x) y
$t$ AS scan_tpl,
    -- objects referenced in an allowed form that no attachments row registers (tenant taken from the path)
    $t$
SELECT jsonb_build_object('total', count(*), 'items', coalesce(jsonb_agg(jsonb_build_object('tenant', u.tenant, 'path', u.path, 'n', u.n) ORDER BY u.tenant, u.path) FILTER (WHERE u.rn <= 500), '[]'::jsonb))::text AS j
  FROM (SELECT g.tenant, g.path, g.n, row_number() OVER (ORDER BY g.tenant, g.path) AS rn
          FROM (SELECT p1.pm[1] AS tenant, p0.path, count(*) AS n
                  FROM (SELECT t.@COL@::text AS val FROM @FROM@
                         WHERE t.@COL@ LIKE '%/storage/v1/%' OR t.@COL@ LIKE '%storage://uploads/%') r
                  CROSS JOIN LATERAL regexp_matches(r.val, @TOKEN_RE@, 'g') AS m(g)
                  CROSS JOIN LATERAL (SELECT m.g[1] AS tok) k
                  CROSS JOIN LATERAL (SELECT CASE WHEN k.tok LIKE 'https://%' THEN substring(k.tok from @HTTPS_RE@)
                                                  ELSE substring(k.tok from @STORAGE_RE@) END AS path) p0
                  CROSS JOIN LATERAL (SELECT regexp_match(p0.path, @PATH_RE@) AS pm) p1
                 WHERE ((k.tok LIKE 'https://%' AND k.tok ~ @HOST_RE@ AND k.tok ~ '^https://[^/]*/storage/v1/') OR k.tok ~ '^storage://uploads/')
                   AND p0.path IS NOT NULL AND position('%' in p0.path) = 0 AND p1.pm IS NOT NULL
                   AND NOT EXISTS (SELECT 1 FROM @ATT@ a WHERE a.tenant_id = p1.pm[1] AND a.storage_path = p0.path)
                 GROUP BY p1.pm[1], p0.path) g) u
$t$ AS orphan_tpl
),
cols AS (
  SELECT v.*,
         to_regclass('public.' || v.tbl) IS NOT NULL
         AND EXISTS (SELECT 1 FROM pg_attribute a
                      WHERE a.attrelid = to_regclass('public.' || v.tbl) AND a.attname = v.col
                        AND a.attnum > 0 AND NOT a.attisdropped)
         AND (v.tbl <> 'spec_versions' OR to_regclass('public.specs') IS NOT NULL) AS present
    FROM (VALUES
      ('rewritten_column', 1,  'comments',      'content',     'public.comments t',                                              't.tenant_id', 't.id',      'comment'),
      ('rewritten_column', 2,  'specs',         'content',     'public.specs t',                                                 't.tenant_id', 't.id',      'spec'),
      ('rewritten_column', 3,  'spec_versions', 'content',     'public.spec_versions t JOIN public.specs s ON s.id = t.spec_id', 's.tenant_id', 't.spec_id', 'spec'),
      ('rewritten_column', 4,  'epics',         'description', 'public.epics t',                                                 't.tenant_id', 't.id',      'epic'),
      ('rewritten_column', 5,  'tasks',         'notes',       'public.tasks t',                                                 't.tenant_id', 't.id',      'task'),
      ('scan_only_column', 6,  'projects',      'description', 'public.projects t',                                              NULL,          NULL,        NULL),
      ('scan_only_column', 7,  'project_apps',  'description', 'public.project_apps t',                                          NULL,          NULL,        NULL),
      ('scan_only_column', 8,  'memories',      'content',     'public.memories t',                                              NULL,          NULL,        NULL),
      ('scan_only_column', 9,  'todo_items',    'content',     'public.todo_items t',                                            NULL,          NULL,        NULL),
      ('scan_only_column', 10, 'kb_pages',      'content_md',  'public.kb_pages t',                                              NULL,          NULL,        NULL),
      ('scan_only_column', 11, 'kb_page_versions', 'content_md', 'public.kb_page_versions t',                                    NULL,          NULL,        NULL),
      ('scan_only_column', 12, 'kb_chunks',     'text',        'public.kb_chunks t',                                             NULL,          NULL,        NULL),
      ('scan_only_column', 13, 'spec_anchors',  'text',        'public.spec_anchors t',                                          NULL,          NULL,        NULL)
    ) AS v(section, ord, tbl, col, from_sql, tenant_sql, eid_sql, etype)
),
-- Placeholder substitution, one SQL text per column and template.
rendered AS (
  SELECT c.*,
         replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(
           q.cat_tpl,
           '@FROM@', c.from_sql), '@COL@', quote_ident(c.col)), '@ATT@', k.att),
           '@TENANT@', coalesce(c.tenant_sql, 'NULL')), '@EID@', coalesce(c.eid_sql, 'NULL')),
           '@ETYPE@', quote_literal(coalesce(c.etype, ''))),
           '@TOKEN_RE@', k.token_re), '@HOST_RE@', k.host_re), '@HTTPS_RE@', k.https_re),
           '@STORAGE_RE@', k.storage_re), '@PATH_RE@', k.path_re) AS cat_sql,
         replace(replace(replace(q.scan_tpl, '@FROM@', c.from_sql), '@COL@', quote_ident(c.col)),
           '@TOKEN_RE@', k.token_re) AS scan_sql,
         replace(replace(replace(replace(replace(replace(replace(replace(
           q.orphan_tpl,
           '@FROM@', c.from_sql), '@COL@', quote_ident(c.col)), '@ATT@', k.att),
           '@TOKEN_RE@', k.token_re), '@HOST_RE@', k.host_re), '@HTTPS_RE@', k.https_re),
           '@STORAGE_RE@', k.storage_re), '@PATH_RE@', k.path_re) AS orphan_sql
    FROM cols c
    CROSS JOIN consts k
    CROSS JOIN tpl q
),
results AS (
  SELECT d.*,
         CASE WHEN d.present AND d.section = 'rewritten_column'
              THEN (xpath('/row/j/text()', query_to_xml(d.cat_sql, false, true, '')))[1]::text::jsonb END AS cat_j,
         CASE WHEN d.present AND d.section = 'scan_only_column'
              THEN (xpath('/row/j/text()', query_to_xml(d.scan_sql, false, true, '')))[1]::text::jsonb END AS scan_j,
         CASE WHEN d.present
              THEN (xpath('/row/j/text()', query_to_xml(d.orphan_sql, false, true, '')))[1]::text::jsonb END AS orphan_j
    FROM rendered d
)
SELECT section, source_table, column_name, category, n, tenant_id, storage_path
  FROM (
    -- rewritten columns: one row per category
    SELECT r.section, r.tbl AS source_table, r.col AS column_name, c.category,
           coalesce((r.cat_j ->> c.category)::bigint, 0) AS n,
           NULL::text AS tenant_id, NULL::text AS storage_path, r.ord, c.ord AS sub
      FROM results r
      CROSS JOIN (VALUES ('non_allowed_host', 1), ('foreign_tenant', 2), ('percent_encoded', 3), ('malformed', 4),
                         ('unmatched', 5), ('foreign_entity', 6), ('ambiguous', 7), ('rewritable_remaining', 8)) AS c(category, ord)
     WHERE r.section = 'rewritten_column' AND r.present
    UNION ALL
    SELECT r.section, r.tbl, r.col, 'allowed_form_total',
           coalesce((SELECT sum(e.value::bigint) FROM jsonb_each_text(r.cat_j) e WHERE e.key <> 'non_allowed_host'), 0),
           NULL, NULL, r.ord, 9
      FROM results r WHERE r.section = 'rewritten_column' AND r.present
    UNION ALL
    SELECT r.section, r.tbl, r.col, c.category, coalesce((r.scan_j ->> c.category)::bigint, 0), NULL, NULL, r.ord, c.ord
      FROM results r
      CROSS JOIN (VALUES ('rows_with_reference', 1), ('allowed_form_tokens', 2)) AS c(category, ord)
     WHERE r.section = 'scan_only_column' AND r.present
    UNION ALL
    SELECT r.section, r.tbl, r.col, 'table_missing', 1, NULL, NULL, r.ord, 0
      FROM results r WHERE NOT r.present
    UNION ALL
    SELECT 'unregistered_object', r.tbl, r.col, 'total', (r.orphan_j ->> 'total')::bigint, NULL, NULL, r.ord, 0
      FROM results r WHERE r.present
    UNION ALL
    SELECT 'unregistered_object', r.tbl, r.col, 'object', (i ->> 'n')::bigint, i ->> 'tenant', i ->> 'path', r.ord, 1
      FROM results r
      CROSS JOIN LATERAL jsonb_array_elements(r.orphan_j -> 'items') AS i
     WHERE r.present
  ) all_rows
 ORDER BY CASE section WHEN 'rewritten_column' THEN 1 WHEN 'scan_only_column' THEN 2 ELSE 3 END, ord, sub, tenant_id, storage_path;
