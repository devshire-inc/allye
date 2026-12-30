-- 202611032235_live_push_endpoint_unique / 00_schema.sql: phase pre (own transaction, before the deploy).
-- allye:lock-timeout=5s
-- ALY-274.1 (D-05, BR-02, AC-06): an endpoint belongs to one user at a time, so live_push_subscriptions.endpoint becomes
-- globally unique. The existing unique (user_id, endpoint) stays and is not dropped: the build being replaced still
-- upserts by that pair and the new index only adds a rule, so this file is additive. Row level security is not touched.
-- Order: (1) precondition guard, (2) dedupe, (3) the index. The table had no writers until ALY-268.9; the dedupe covers
-- rows written since, and keeps one row per endpoint, so it never touches a row that is not a duplicate.
-- Kept row per endpoint: newest last_ok_at (NULLs last), then newest created_at, then the smallest id as a stable tiebreak.
-- The index name is the one Prisma generates for @@unique([endpoint]) (drift gate): live_push_subscriptions_endpoint_key.
-- No predicate, no CONCURRENTLY (it cannot run in the runner's transaction); lock_timeout above bounds the wait for the
-- table lock, and the table is tiny.

DO $$
BEGIN
  IF to_regclass('public.live_push_subscriptions') IS NULL THEN
    RAISE EXCEPTION 'live_push_endpoint_unique precondition failed: public.live_push_subscriptions is missing';
  END IF;
END
$$;

-- Dedupe: delete every row that is not the first of its endpoint under the ordering above.
DELETE FROM public.live_push_subscriptions
 WHERE id IN (
   SELECT id FROM (
     SELECT id, row_number() OVER (PARTITION BY endpoint ORDER BY last_ok_at DESC NULLS LAST, created_at DESC, id) AS rn
       FROM public.live_push_subscriptions
   ) ranked
   WHERE rn > 1
 );

-- CreateIndex
CREATE UNIQUE INDEX live_push_subscriptions_endpoint_key ON public.live_push_subscriptions (endpoint);
