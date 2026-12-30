-- 202610141200_kb_core_documents_text: runs after the post phase of this folder,
-- inside a rolled-back transaction. Must RAISE on failure.
-- Scoped to the two core documents this folder rewrites (live fenix_* and seed allye_* names).
-- Passes when the documents do not exist.
DO $$
DECLARE
  -- A Knowledge handler / tool line that still names "documentation" (newline-sensitive, whole word).
  handler_line constant text := '(?n)^.*(- Knowledge —|KnowledgeHandler|Knowledge operations).*\mdocumentation\M';
  offenders text;
  leftover text;
BEGIN
  SELECT string_agg(d.name, ', ' ORDER BY d.name) INTO offenders
    FROM public.core_documents d
   WHERE d.name IN ('fenix_data_sources', 'allye_data_sources',
                    'fenix_mcp_consolidated_system', 'allye_mcp_consolidated_system')
     AND (strpos(d.content, 'Documentation Items') > 0
          OR strpos(d.metadata, 'Documentation Items') > 0
          OR strpos(d.content, 'documentation_items') > 0
          OR strpos(d.metadata, 'documentation_items') > 0);
  IF offenders IS NOT NULL THEN
    RAISE EXCEPTION 'kb_core_documents_text verify: legacy documentation wording still present in %', offenders;
  END IF;

  SELECT string_agg(d.name, ', ' ORDER BY d.name) INTO offenders
    FROM public.core_documents d
   WHERE d.name IN ('fenix_mcp_consolidated_system', 'allye_mcp_consolidated_system')
     AND (d.content ~ handler_line OR d.metadata ~ handler_line);
  IF offenders IS NOT NULL THEN
    RAISE EXCEPTION 'kb_core_documents_text verify: the Knowledge handler line still names documentation in %', offenders;
  END IF;

  IF to_regclass('allye_ops.kb_core_documents_text_backup') IS NULL THEN
    RAISE EXCEPTION 'kb_core_documents_text verify: allye_ops.kb_core_documents_text_backup is missing';
  END IF;

  -- Only the owner and superusers hold privileges on the backup, table and column level.
  -- PUBLIC (grantee 0) and any other role granted explicitly are failures.
  SELECT string_agg(DISTINCT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE r.rolname END || ' ' || x.privilege_type, ', ')
    INTO leftover
    FROM pg_class c
    CROSS JOIN LATERAL aclexplode(c.relacl) x
    LEFT JOIN pg_roles r ON r.oid = x.grantee
   WHERE c.oid = 'allye_ops.kb_core_documents_text_backup'::regclass
     AND x.grantee <> c.relowner
     AND NOT coalesce(r.rolsuper, false);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'kb_core_documents_text verify: privileges on allye_ops.kb_core_documents_text_backup beyond the owner: %', leftover;
  END IF;

  SELECT string_agg(DISTINCT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE r.rolname END || ' ' || x.privilege_type || '(' || a.attname || ')', ', ')
    INTO leftover
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    CROSS JOIN LATERAL aclexplode(a.attacl) x
    LEFT JOIN pg_roles r ON r.oid = x.grantee
   WHERE a.attrelid = 'allye_ops.kb_core_documents_text_backup'::regclass
     AND a.attnum > 0
     AND NOT a.attisdropped
     AND x.grantee <> c.relowner
     AND NOT coalesce(r.rolsuper, false);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'kb_core_documents_text verify: column privileges on allye_ops.kb_core_documents_text_backup beyond the owner: %', leftover;
  END IF;
END
$$;
