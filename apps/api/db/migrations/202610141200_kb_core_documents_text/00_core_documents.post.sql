-- 202610141200_kb_core_documents_text: phase post (after the new build answers /health).
-- The legacy documentation module is retired; its content lives in the knowledge base (ALY-61/ALY-62).
-- Replaces only the legacy documentation wording in two core documents, matched by name
-- (live names fenix_*, seed names allye_*):
--   *_data_sources            'Documentation Items' -> 'Knowledge Base' (and the seed's
--                             '|documentation_items' list entry is dropped)
--   *_mcp_consolidated_system Knowledge handler line: 'documentation' -> 'knowledge base'
-- Exact, case-sensitive substring replacements in content and metadata; no other words are touched.
-- The original rows are copied first to allye_ops.kb_core_documents_text_backup so down.sql can
-- restore them; the copy is revoked from PUBLIC, anon, authenticated, service_role and every other
-- non-owner, non-superuser grantee in its table or column ACLs. Idempotent: a replacement whose text is absent (document missing, other wording or
-- already applied) changes nothing and only raises a NOTICE; the copy skips rows already saved.
-- Runs in post because the old build still serves the documentation module until the new build is live.

CREATE TABLE IF NOT EXISTS allye_ops.kb_core_documents_text_backup (
  id          text        PRIMARY KEY,
  name        text        NOT NULL,
  content     text        NOT NULL,
  metadata    text        NOT NULL,
  updated_at  timestamp(3) NOT NULL,
  saved_at    timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE allye_ops.kb_core_documents_text_backup IS
  'Copy of the data_sources and mcp_consolidated_system core documents before db/migrations/202610141200_kb_core_documents_text rewrote their legacy documentation wording; read by its down.sql.';

REVOKE ALL ON TABLE allye_ops.kb_core_documents_text_backup FROM PUBLIC;

DO $$
DECLARE
  role_name text;
  grant_row record;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE allye_ops.kb_core_documents_text_backup FROM %I', role_name);
    END IF;
  END LOOP;
  -- Any other grantee (e.g. from global default ACLs such as Supabase's), table and column level,
  -- except the owner and superusers. PUBLIC (grantee 0) is covered by the REVOKE above for the table.
  FOR grant_row IN
    SELECT DISTINCT r.rolname
      FROM pg_class c
      CROSS JOIN LATERAL aclexplode(c.relacl) x
      JOIN pg_roles r ON r.oid = x.grantee
     WHERE c.oid = 'allye_ops.kb_core_documents_text_backup'::regclass
       AND x.grantee <> c.relowner
       AND NOT r.rolsuper
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE allye_ops.kb_core_documents_text_backup FROM %I', grant_row.rolname);
  END LOOP;
  FOR grant_row IN
    SELECT DISTINCT a.attname, x.grantee, r.rolname
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      CROSS JOIN LATERAL aclexplode(a.attacl) x
      LEFT JOIN pg_roles r ON r.oid = x.grantee
     WHERE a.attrelid = 'allye_ops.kb_core_documents_text_backup'::regclass
       AND a.attnum > 0
       AND NOT a.attisdropped
       AND x.grantee <> c.relowner
       AND NOT coalesce(r.rolsuper, false)
  LOOP
    EXECUTE format('REVOKE ALL (%I) ON TABLE allye_ops.kb_core_documents_text_backup FROM %s', grant_row.attname,
                   CASE WHEN grant_row.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(grant_row.rolname) END);
  END LOOP;
END
$$;

INSERT INTO allye_ops.kb_core_documents_text_backup (id, name, content, metadata, updated_at)
SELECT d.id, d.name, d.content, d.metadata, d.updated_at
  FROM public.core_documents d
 WHERE d.name IN ('fenix_data_sources', 'allye_data_sources',
                  'fenix_mcp_consolidated_system', 'allye_mcp_consolidated_system')
ON CONFLICT (id) DO NOTHING;

DO $$
DECLARE
  spec record;
  doc record;
  new_content text;
  new_metadata text;
BEGIN
  -- mode 'text': replace(); mode 'line': regexp_replace with flags 'gn' (^/$ match at line breaks).
  -- (rules|skills) covers the fenix-era wording (rules) and the current seeds (skills).
  -- Order matters: the long seed line goes before the generic 'Documentation Items' replacement.
  FOR spec IN
    SELECT *
      FROM (VALUES
        (1, 'data_sources', 'text',
            'Documentation Items - Hierarchical documentation system (15 endpoints)',
            'Knowledge Base - Company and project knowledge base spaces'),
        (2, 'data_sources', 'text', 'Documentation Items', 'Knowledge Base'),
        (3, 'data_sources', 'text', '|documentation_items', ''),
        (4, 'mcp_consolidated_system', 'line',
            '^(- Knowledge — work items, modes, (rules|skills)), documentation(\r?)$',
            '\1, knowledge base\3'),
        (5, 'mcp_consolidated_system', 'line',
            '(- \*\*KnowledgeHandler\*\* - Work items, modes, (rules|skills)), documentation items',
            '\1, knowledge base'),
        (6, 'mcp_consolidated_system', 'line',
            '(Knowledge operations \(work_items, modes, (rules|skills)), documentation_items\)',
            '\1)')
      ) AS v(ord, doc_kind, mode, pattern, replacement)
     ORDER BY ord
  LOOP
    FOR doc IN
      SELECT d.id, d.name, d.content, d.metadata
        FROM public.core_documents d
       WHERE d.name IN ('fenix_' || spec.doc_kind, 'allye_' || spec.doc_kind)
       ORDER BY d.name
         FOR UPDATE
    LOOP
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
        RAISE NOTICE 'kb_core_documents_text: % replacement % applied', doc.name, spec.ord;
      ELSE
        RAISE NOTICE 'kb_core_documents_text: % replacement % not found (absent or already applied), skipped',
          doc.name, spec.ord;
      END IF;
    END LOOP;
  END LOOP;
END
$$;
