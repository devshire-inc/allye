-- 202610142104_kb_core_documents_mcp_modules: phase post (after the new build answers /health).
-- The legacy documentation module is retired; its content lives in the knowledge base (ALY-61/ALY-62).
-- The *_mcp_modules core document (live name fenix_mcp_modules, seed name allye_mcp_modules) still
-- lists documentation_items under its Knowledge handler (ALY-54 AC-15, the leftover of
-- 202610141200_kb_core_documents_text). Replaces only that legacy wording:
--   Knowledge handler line ('- Knowledge: ...'): the list entry 'documentation_items' -> 'kb'
--                                                (the API module of the knowledge base)
--   anywhere in the document (defensive):       'Documentation Items' -> 'Knowledge Base'
-- Exact, case-sensitive matches in content and metadata; no other words are touched.
-- The original rows are copied first to allye_ops.kb_core_documents_mcp_modules_backup so down.sql can
-- restore them; the copy is revoked from PUBLIC, anon, authenticated, service_role and every other
-- non-owner, non-superuser grantee in its table or column ACLs. Idempotent: a replacement whose text is
-- absent (document missing, other wording or already applied) changes nothing and only raises a NOTICE;
-- the copy skips rows already saved. updated_at changes only on rows that change; version is untouched.
-- Runs in post because the old build still serves the documentation module until the new build is live.

CREATE TABLE IF NOT EXISTS allye_ops.kb_core_documents_mcp_modules_backup (
  id          text        PRIMARY KEY,
  name        text        NOT NULL,
  content     text        NOT NULL,
  metadata    text        NOT NULL,
  updated_at  timestamp(3) NOT NULL,
  saved_at    timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE allye_ops.kb_core_documents_mcp_modules_backup IS
  'Copy of the mcp_modules core document before db/migrations/202610142104_kb_core_documents_mcp_modules rewrote its legacy documentation wording; read by its down.sql.';

REVOKE ALL ON TABLE allye_ops.kb_core_documents_mcp_modules_backup FROM PUBLIC;

DO $$
DECLARE
  role_name text;
  grant_row record;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE allye_ops.kb_core_documents_mcp_modules_backup FROM %I', role_name);
    END IF;
  END LOOP;
  -- Any other grantee (e.g. from global default ACLs such as Supabase's), table and column level,
  -- except the owner and superusers. PUBLIC (grantee 0) is covered by the REVOKE above for the table.
  FOR grant_row IN
    SELECT DISTINCT r.rolname
      FROM pg_class c
      CROSS JOIN LATERAL aclexplode(c.relacl) x
      JOIN pg_roles r ON r.oid = x.grantee
     WHERE c.oid = 'allye_ops.kb_core_documents_mcp_modules_backup'::regclass
       AND x.grantee <> c.relowner
       AND NOT r.rolsuper
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE allye_ops.kb_core_documents_mcp_modules_backup FROM %I', grant_row.rolname);
  END LOOP;
  FOR grant_row IN
    SELECT DISTINCT a.attname, x.grantee, r.rolname
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      CROSS JOIN LATERAL aclexplode(a.attacl) x
      LEFT JOIN pg_roles r ON r.oid = x.grantee
     WHERE a.attrelid = 'allye_ops.kb_core_documents_mcp_modules_backup'::regclass
       AND a.attnum > 0
       AND NOT a.attisdropped
       AND x.grantee <> c.relowner
       AND NOT coalesce(r.rolsuper, false)
  LOOP
    EXECUTE format('REVOKE ALL (%I) ON TABLE allye_ops.kb_core_documents_mcp_modules_backup FROM %s', grant_row.attname,
                   CASE WHEN grant_row.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(grant_row.rolname) END);
  END LOOP;
END
$$;

INSERT INTO allye_ops.kb_core_documents_mcp_modules_backup (id, name, content, metadata, updated_at)
SELECT d.id, d.name, d.content, d.metadata, d.updated_at
  FROM public.core_documents d
 WHERE d.name IN ('fenix_mcp_modules', 'allye_mcp_modules')
ON CONFLICT (id) DO NOTHING;

DO $$
DECLARE
  spec record;
  doc record;
  new_content text;
  new_metadata text;
  found_any boolean := false;
BEGIN
  -- mode 'line': regexp_replace with flags 'gn' (^ matches at line starts; [^\r\n] never crosses a line).
  --   Anchored on the start of the Knowledge handler line; documentation_items must be a whole word,
  --   so LF and CRLF lines, the live list (rules, mode_rules) and the fixture list (rules) all match.
  -- mode 'text': replace(), exact substring.
  FOR spec IN
    SELECT *
      FROM (VALUES
        (1, 'line', '^(- Knowledge: [^\r\n]*)\mdocumentation_items\M', '\1kb'),
        (2, 'text', 'Documentation Items', 'Knowledge Base')
      ) AS v(ord, mode, pattern, replacement)
     ORDER BY ord
  LOOP
    FOR doc IN
      SELECT d.id, d.name, d.content, d.metadata
        FROM public.core_documents d
       WHERE d.name IN ('fenix_mcp_modules', 'allye_mcp_modules')
       ORDER BY d.name
         FOR UPDATE
    LOOP
      found_any := true;
      IF spec.mode = 'line' THEN
        new_content  := regexp_replace(doc.content,  spec.pattern, spec.replacement, 'gn');
        new_metadata := regexp_replace(doc.metadata, spec.pattern, spec.replacement, 'gn');
      ELSE
        new_content  := replace(doc.content,  spec.pattern, spec.replacement);
        new_metadata := replace(doc.metadata, spec.pattern, spec.replacement);
      END IF;

      IF new_content IS DISTINCT FROM doc.content OR new_metadata IS DISTINCT FROM doc.metadata THEN
        UPDATE public.core_documents
           SET content = new_content,
               metadata = new_metadata,
               updated_at = now()
         WHERE id = doc.id;
        RAISE NOTICE 'kb_core_documents_mcp_modules: % replacement % applied', doc.name, spec.ord;
      ELSE
        RAISE NOTICE 'kb_core_documents_mcp_modules: % replacement % not found (absent or already applied), skipped',
          doc.name, spec.ord;
      END IF;
    END LOOP;
  END LOOP;

  IF NOT found_any THEN
    RAISE NOTICE 'kb_core_documents_mcp_modules: no mcp_modules core document (fenix_mcp_modules, allye_mcp_modules), nothing to change';
  END IF;
END
$$;
