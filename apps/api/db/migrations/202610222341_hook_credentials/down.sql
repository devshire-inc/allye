-- 202610222341_hook_credentials: manual rollback only, never run by CI. Dry run on HML first, and only after
-- the app was rolled back to a build that does not use hook credentials and after a backup (Supabase PITR or
-- scripts/pre_deploy_backup.sh). Loses every pairing and credential: every paired device must pair again.
-- Credentials first (they reference pairings). Indexes, foreign keys, CHECKs and RLS go with the tables.
DROP TABLE IF EXISTS public."hook_credentials";
DROP TABLE IF EXISTS public."hook_pairings";
