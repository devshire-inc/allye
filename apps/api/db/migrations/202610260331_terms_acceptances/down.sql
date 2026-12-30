-- 202610260331_terms_acceptances: manual rollback only, never run by CI. Dry run on HML first, and only after the
-- app was rolled back to a build that does not read or write terms_acceptances. Loses every recorded acceptance
-- (legal evidence): export the table first. Indexes, CHECK, FK and RLS go with the table.
DROP TABLE IF EXISTS public."terms_acceptances";
