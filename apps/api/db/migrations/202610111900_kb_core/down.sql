-- 202610111900_kb_core: manual rollback only, never run by CI. Must undo every pre/post file of this folder.
-- DESTROYS all knowledge base data. Run only after scripts/pre_deploy_backup.sh or with PITR.
-- Attachment objects in the private bucket are not touched here (operator runbook).
DROP TABLE IF EXISTS public."kb_migration_folders";
DROP TABLE IF EXISTS public."kb_migration_items";
DROP TABLE IF EXISTS public."kb_chunks";
DROP TABLE IF EXISTS public."kb_embedding_state";
DROP TABLE IF EXISTS public."kb_tenant_settings";
DROP TABLE IF EXISTS public."kb_attachments";
DROP TABLE IF EXISTS public."kb_links";
DROP TABLE IF EXISTS public."kb_page_events";
DROP TABLE IF EXISTS public."kb_page_revisions";
DROP TABLE IF EXISTS public."kb_page_versions";
DROP TABLE IF EXISTS public."kb_pages";
DROP TABLE IF EXISTS public."kb_spaces";
DROP FUNCTION IF EXISTS public.kb_reject_truncate();
DROP FUNCTION IF EXISTS public.kb_pages_release_refs();
DROP FUNCTION IF EXISTS public.kb_reject_page_cycle();
DROP FUNCTION IF EXISTS public.kb_check_space_inbox();
DROP FUNCTION IF EXISTS public.kb_guard_space_delete();
DROP FUNCTION IF EXISTS public.kb_guard_space_update();
DROP FUNCTION IF EXISTS public.kb_guard_version_delete();
DROP FUNCTION IF EXISTS public.kb_reject_closed_version_update();
DROP FUNCTION IF EXISTS public.kb_reject_page_space_change();
DROP FUNCTION IF EXISTS public.kb_reject_short_id_update();
DROP TYPE IF EXISTS public."KbMigrationConfidence";
DROP TYPE IF EXISTS public."KbMigrationStatus";
DROP TYPE IF EXISTS public."KbAttachmentStatus";
DROP TYPE IF EXISTS public."KbSource";
DROP TYPE IF EXISTS public."KbSpaceKind";
