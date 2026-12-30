-- 202610141200_kb_core_documents_text: manual rollback only, never run by CI.
-- Restores the old wording of the two core documents from the copy saved by
-- 00_core_documents.post.sql in allye_ops.kb_core_documents_text_backup, then drops the copy.
-- Note: this restores the whole content/metadata saved before the migration, so any later edit of
-- those two documents is overwritten. Documents deleted since then are not re-created.

UPDATE public.core_documents d
   SET content = b.content,
       metadata = b.metadata,
       updated_at = now()
  FROM allye_ops.kb_core_documents_text_backup b
 WHERE d.id = b.id
   AND (d.content IS DISTINCT FROM b.content OR d.metadata IS DISTINCT FROM b.metadata);

DROP TABLE IF EXISTS allye_ops.kb_core_documents_text_backup;
