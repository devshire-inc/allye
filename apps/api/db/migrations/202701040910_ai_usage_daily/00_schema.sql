-- 202701040910_ai_usage_daily / 00_schema.sql: phase pre (own transaction, before the deploy).
-- allye:lock-timeout=5s
-- ALY-377 (D-51): estimated AI tokens of each day (UTC), shared by all instances of the API. Additive: one new table.
-- "scope" is the id of an organization, or one of two shared rows: free, free_new. No foreign key, because of those two.

CREATE TABLE public."ai_usage_daily" (
    "day" DATE NOT NULL,
    "scope" TEXT NOT NULL,
    "tokens" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "ai_usage_daily_pkey" PRIMARY KEY ("day","scope")
);

-- RLS with NO policy and no privilege for the PostgREST roles: the API connects as the table owner and is
-- unaffected; this only closes the PostgREST door.
ALTER TABLE public."ai_usage_daily" ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public."ai_usage_daily" FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON public."ai_usage_daily" FROM authenticated;
  END IF;
END
$$;
