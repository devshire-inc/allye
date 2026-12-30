-- 202610121200_kb_chunks_tenant_tsv: manual rollback only, never run by CI. Drops the index only; the
-- btree_gin extension is left installed (other objects may use it) and no data is touched.
DROP INDEX IF EXISTS public."kb_chunks_tenant_tsv_idx";
