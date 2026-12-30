-- 202610260500_invite_codes: manual rollback only, never run by CI. Dry run on HML first, and only after the app was
-- rolled back to a build that does not use invite codes. Loses every invite code and the lifetime invitation counters
-- (BR-15 protection resets); take a backup first if they must be kept. Indexes, CHECK, FKs and RLS go with the tables.
DROP TABLE IF EXISTS public."invite_invitations";
DROP TABLE IF EXISTS public."invite_codes";
