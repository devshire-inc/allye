-- 202610070001_memories_permission: manual rollback only, never run by CI.
--
-- ROLLBACK HAZARD: once 01_backfill_memories_permission.post.sql has run, access groups hold
-- module = 'memories' rows, and the old build's Prisma client cannot deserialize module = 'memories'
-- (permission loading throws for every affected user). Before rolling the app back to a build
-- without the `memories` ClientModule label, run this file FIRST (or immediately with the app
-- rollback), after a backup (scripts/pre_deploy_backup.sh) or with Supabase PITR at hand.
-- This also deletes memories grants created by the new build and any admin edits to them.
--
-- RE-APPLY HAZARD: re-applying the post backfill after this file will re-grant memories:<action>
-- to groups whose memories rows an admin had revoked (is_granted = false), because those rows are
-- deleted here. Export them first and restore them after re-applying, e.g.:
--   \copy (SELECT group_id, module::text, action::text, is_granted FROM public.access_group_permissions
--          WHERE module::text = 'memories' AND is_granted = false) TO 'memories_revoked.csv' CSV HEADER
--
-- Not reversible: the ClientModule label `memories` added by 00_enums.sql. PostgreSQL cannot drop
-- enum labels in place; it stays unused and harmless once no row uses it.

-- post: 01_backfill_memories_permission.post.sql (and grants written by the new build)
DELETE FROM public.access_group_permissions WHERE module::text = 'memories';

-- pre: 00_enums.sql — nothing to undo (see header).
