-- 202610112000_kb_perf_indexes: manual rollback only, never run by CI. Indexes only; no data is touched.
DROP INDEX IF EXISTS public."kb_attachments_pending_id_idx";
DROP INDEX IF EXISTS public."kb_attachments_ready_created_at_idx";
DROP INDEX IF EXISTS public."kb_pages_trashed_deleted_at_idx";
