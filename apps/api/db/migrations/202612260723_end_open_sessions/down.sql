-- 202612260723_end_open_sessions: manual rollback only, never run by CI. Only after the app was rolled back to a
-- build that does not read these. Signed-out sign-ins and sign-ins older than a password change work again
-- until their tokens expire.
DROP TABLE IF EXISTS public."ended_sessions";
ALTER TABLE public."users" DROP COLUMN IF EXISTS "sessions_valid_from";
