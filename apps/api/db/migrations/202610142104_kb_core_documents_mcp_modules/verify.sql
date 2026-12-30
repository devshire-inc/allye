-- 202610142104_kb_core_documents_mcp_modules: runs after the post phase of this folder,
-- inside a rolled-back transaction. Must RAISE on failure.
-- Scoped to the mcp_modules core document this folder rewrites (live fenix_* and seed allye_* names).
-- Passes when the document does not exist.
DO $$
DECLARE
  offenders text;
  leftover text;
BEGIN
  SELECT string_agg(d.name, ', ' ORDER BY d.name) INTO offenders
    FROM public.core_documents d
   WHERE d.name IN ('fenix_mcp_modules', 'allye_mcp_modules')
     AND (strpos(d.content, 'Documentation Items') > 0
          OR strpos(d.metadata, 'Documentation Items') > 0
          OR strpos(d.content, 'documentation_items') > 0
          OR strpos(d.metadata, 'documentation_items') > 0);
  IF offenders IS NOT NULL THEN
    RAISE EXCEPTION 'kb_core_documents_mcp_modules verify: legacy documentation wording still present in %', offenders;
  END IF;

  IF to_regclass('allye_ops.kb_core_documents_mcp_modules_backup') IS NULL THEN
    RAISE EXCEPTION 'kb_core_documents_mcp_modules verify: allye_ops.kb_core_documents_mcp_modules_backup is missing';
  END IF;

  -- Only the owner and superusers hold privileges on the backup, table and column level.
  -- PUBLIC (grantee 0) and any other role granted explicitly are failures.
  SELECT string_agg(DISTINCT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE r.rolname END || ' ' || x.privilege_type, ', ')
    INTO leftover
    FROM pg_class c
    CROSS JOIN LATERAL aclexplode(c.relacl) x
    LEFT JOIN pg_roles r ON r.oid = x.grantee
   WHERE c.oid = 'allye_ops.kb_core_documents_mcp_modules_backup'::regclass
     AND x.grantee <> c.relowner
     AND NOT coalesce(r.rolsuper, false);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'kb_core_documents_mcp_modules verify: privileges on allye_ops.kb_core_documents_mcp_modules_backup beyond the owner: %', leftover;
  END IF;

  SELECT string_agg(DISTINCT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE r.rolname END || ' ' || x.privilege_type || '(' || a.attname || ')', ', ')
    INTO leftover
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    CROSS JOIN LATERAL aclexplode(a.attacl) x
    LEFT JOIN pg_roles r ON r.oid = x.grantee
   WHERE a.attrelid = 'allye_ops.kb_core_documents_mcp_modules_backup'::regclass
     AND a.attnum > 0
     AND NOT a.attisdropped
     AND x.grantee <> c.relowner
     AND NOT coalesce(r.rolsuper, false);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'kb_core_documents_mcp_modules verify: column privileges on allye_ops.kb_core_documents_mcp_modules_backup beyond the owner: %', leftover;
  END IF;
END
$$;
