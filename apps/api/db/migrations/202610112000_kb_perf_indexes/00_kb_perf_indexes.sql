-- 202610112000_kb_perf_indexes / 00_kb_perf_indexes.sql: phase pre (own transaction).
-- allye:lock-timeout=5s
-- ALY-42 final integration: three PARTIAL indexes the slice reviews recorded as pending (see README).
-- Additive only (indexes on tables created by 202610111900_kb_core). Plain CREATE INDEX: the kb tables
-- are new, so the SHARE lock is held for an instant. Partial indexes are invisible to `prisma migrate
-- diff` (introspection filters indpred IS NOT NULL), so nothing is declared in prisma/schema.prisma.
-- IF NOT EXISTS makes a re-run (and the CI harness) idempotent; verify.sql checks the exact definitions.

-- Trash purge candidate pick (KbTrashRepository: WHERE deleted_at IS NOT NULL AND deleted_at <= cutoff ORDER BY deleted_at, id LIMIT 1).
CREATE INDEX IF NOT EXISTS "kb_pages_trashed_deleted_at_idx" ON public."kb_pages"("deleted_at", "id") WHERE "deleted_at" IS NOT NULL;

-- 30-day orphan candidate keyset (AttachmentsRepository.pickOrphanCandidates: WHERE status = 'ready' ... ORDER BY created_at, id LIMIT n).
CREATE INDEX IF NOT EXISTS "kb_attachments_ready_created_at_idx" ON public."kb_attachments"("created_at", "id") WHERE "status" = 'ready';

-- Pending sweep keyset (AttachmentsRepository.pickPendingForSweep: WHERE status = 'pending' AND id > $after ... ORDER BY id LIMIT n FOR UPDATE SKIP LOCKED).
CREATE INDEX IF NOT EXISTS "kb_attachments_pending_id_idx" ON public."kb_attachments"("id") WHERE "status" = 'pending';
