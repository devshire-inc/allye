-- 202610260333_waitlist_entries: manual rollback only, never run by CI. Dry run on HML first, and only after the
-- app was rolled back to a build that does not use the waitlist. Loses every waitlist entry (emails of interested
-- people); take a backup first if they must be kept. Indexes, CHECKs and RLS go with the table.
DROP TABLE IF EXISTS public."waitlist_entries";
