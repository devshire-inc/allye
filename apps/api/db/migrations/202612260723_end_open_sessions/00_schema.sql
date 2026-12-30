-- 202612260723_end_open_sessions / 00_schema.sql: phase pre (own transaction, before the deploy).
-- allye:lock-timeout=5s
-- SHD-136: end open sessions on sign-out and on a password reset or change. Additive: a nullable column and a new
-- table; no existing row changes, so sessions that are open at the release go on.

ALTER TABLE public."users" ADD COLUMN "sessions_valid_from" TIMESTAMP(3);

CREATE TABLE public."ended_sessions" (
    "user_id" TEXT NOT NULL,
    "auth_time" BIGINT NOT NULL,
    "ended_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ended_sessions_pkey" PRIMARY KEY ("user_id","auth_time")
);

ALTER TABLE public."ended_sessions" ADD CONSTRAINT "ended_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES public."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- RLS with NO policy and no privilege for the PostgREST roles: the API connects as the table owner and is
-- unaffected; this only closes the PostgREST door.
ALTER TABLE public."ended_sessions" ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public."ended_sessions" FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON public."ended_sessions" FROM authenticated;
  END IF;
END
$$;
