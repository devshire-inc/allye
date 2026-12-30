-- 202610260416_gated_access / 01_operator.sql: phase pre (own transaction, before the deploy).
-- allye:lock-timeout=5s
-- ALY-243.1 (AC-15, BR-03, BR-04, D-54, D-101): the operator surface for the waitlist. A NOLOGIN role
-- waitlist_operator that can only EXECUTE three SECURITY DEFINER functions (empty search_path, every name
-- schema-qualified, owned by the owner of waitlist_entries): waitlist_list, waitlist_decide, waitlist_counts.
-- The role has no table privilege at all. Bruno's login user is granted the role by hand (scripts/db/waitlist-ops.cjs).
-- Pre file on purpose (not .post): verify.sql also runs after the pre phase, and the functions are additive.
-- Capacity (BR-03): used = users with status 'active'; reserved = waitlist entries 'approved' with access_expires_at
-- in the future, or 'redeeming' with claimed_at younger than 2 minutes. The API's WaveCapacityService uses the same
-- definition and the same advisory lock key: pg_catalog.hashtextextended('allye:waitlist-wave', 0).
-- Timestamps are UTC timestamp(3) from the database clock.

DO $$
BEGIN
  IF to_regclass('public.waitlist_entries') IS NULL OR to_regclass('public.alpha_settings') IS NULL
     OR to_regclass('public.users') IS NULL THEN
    RAISE EXCEPTION 'gated_access operator precondition failed: users, waitlist_entries or alpha_settings is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'waitlist_operator') THEN
    CREATE ROLE waitlist_operator NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  ELSE
    ALTER ROLE waitlist_operator NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;

-- Needed to resolve the function names; grants nothing on any table.
GRANT USAGE ON SCHEMA public TO waitlist_operator;

-- Pending entries awaiting a decision. No local part of the email is ever returned (BR-06 spirit): only the domain.
CREATE OR REPLACE FUNCTION public.waitlist_list(p_limit integer DEFAULT 50)
RETURNS TABLE (id uuid, domain text, created_at timestamp(3) without time zone, source text, priority boolean)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
  SELECT w.id,
         pg_catalog.split_part(w.email, '@', 2) AS domain,
         w.created_at,
         w.source,
         w.priority
    FROM public.waitlist_entries w
   WHERE w.status = 'pending'
   ORDER BY w.priority DESC, w.created_at ASC, w.id ASC
   LIMIT LEAST(GREATEST(coalesce(p_limit, 50), 1), 500)
$fn$;

-- Capacity numbers and the environment marker (the script compares it with the typed CONFIRM).
CREATE OR REPLACE FUNCTION public.waitlist_counts()
RETURNS TABLE (used integer, reserved integer, cap integer, env_marker text, pending integer)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
  SELECT (SELECT pg_catalog.count(*)::integer FROM public.users u WHERE u.status = 'active'),
         (SELECT pg_catalog.count(*)::integer
            FROM public.waitlist_entries w
           WHERE (w.status = 'approved' AND w.access_expires_at > (pg_catalog.now() AT TIME ZONE 'utc'))
              OR (w.status = 'redeeming'
                  AND w.claimed_at > (pg_catalog.now() AT TIME ZONE 'utc') - interval '2 minutes')),
         coalesce((SELECT s.wave_cap FROM public.alpha_settings s WHERE s.singleton), 0),
         coalesce((SELECT s.env_marker FROM public.alpha_settings s WHERE s.singleton), ''),
         (SELECT pg_catalog.count(*)::integer FROM public.waitlist_entries w WHERE w.status = 'pending')
$fn$;

-- Decide on a batch. approve: only pending entries, as many as the room allows (priority first, then oldest),
-- 72 hours of access from now, approval_mode 'manual'. reject: pending or approved-and-not-redeemed entries.
-- Anything else (unknown id, wrong state, no room) is counted in skipped. A missing alpha_settings row means cap 0.
-- decided_by is the connecting login (session_user), never an argument.
CREATE OR REPLACE FUNCTION public.waitlist_decide(p_ids uuid[], p_decision text)
RETURNS TABLE (used integer, reserved integer, cap integer, approved integer, rejected integer, skipped integer,
               approved_ids uuid[])
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
#variable_conflict use_column
DECLARE
  v_now timestamp(3) without time zone;
  v_ids uuid[];
  v_room integer;
  v_by text := pg_catalog.left(session_user::text, 120);
BEGIN
  IF p_decision IS NULL OR p_decision NOT IN ('approve', 'reject') THEN
    RAISE EXCEPTION 'waitlist_decide: decision must be approve or reject';
  END IF;
  IF p_ids IS NULL OR pg_catalog.cardinality(p_ids) = 0 THEN
    RAISE EXCEPTION 'waitlist_decide: at least one id is required';
  END IF;
  IF pg_catalog.cardinality(p_ids) > 500 THEN
    RAISE EXCEPTION 'waitlist_decide: at most 500 ids per call';
  END IF;

  -- Same key as the API (WaveCapacityService): waits for any concurrent approval, held until commit.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('allye:waitlist-wave', 0));
  v_now := (pg_catalog.clock_timestamp() AT TIME ZONE 'utc');

  SELECT pg_catalog.array_agg(DISTINCT x) INTO v_ids FROM pg_catalog.unnest(p_ids) AS t(x) WHERE x IS NOT NULL;

  cap := coalesce((SELECT s.wave_cap FROM public.alpha_settings s WHERE s.singleton), 0);
  used := (SELECT pg_catalog.count(*)::integer FROM public.users u WHERE u.status = 'active');
  approved := 0;
  rejected := 0;
  approved_ids := '{}'::uuid[];

  IF p_decision = 'approve' THEN
    reserved := (SELECT pg_catalog.count(*)::integer
                   FROM public.waitlist_entries w
                  WHERE (w.status = 'approved' AND w.access_expires_at > v_now)
                     OR (w.status = 'redeeming' AND w.claimed_at > v_now - interval '2 minutes'));
    v_room := GREATEST(cap - used - reserved, 0);

    WITH picked AS (
      SELECT w.id
        FROM public.waitlist_entries w
       WHERE w.id = ANY (v_ids) AND w.status = 'pending'
       ORDER BY w.priority DESC, w.created_at ASC, w.id ASC
       LIMIT v_room
         FOR UPDATE
    ), upd AS (
      UPDATE public.waitlist_entries w
         SET status = 'approved',
             approval_mode = 'manual',
             approved_at = v_now,
             decided_at = v_now,
             decided_by = v_by,
             access_expires_at = v_now + interval '72 hours',
             updated_at = v_now
        FROM picked
       WHERE w.id = picked.id
      RETURNING w.id
    )
    SELECT coalesce(pg_catalog.array_agg(upd.id), '{}'::uuid[]) INTO approved_ids FROM upd;
    approved := pg_catalog.cardinality(approved_ids);
  ELSE
    WITH upd AS (
      UPDATE public.waitlist_entries w
         SET status = 'rejected',
             decided_at = v_now,
             decided_by = v_by,
             updated_at = v_now
       WHERE w.id = ANY (v_ids) AND w.status IN ('pending', 'approved')
      RETURNING w.id
    )
    SELECT pg_catalog.count(*)::integer INTO rejected FROM upd;
  END IF;

  reserved := (SELECT pg_catalog.count(*)::integer
                 FROM public.waitlist_entries w
                WHERE (w.status = 'approved' AND w.access_expires_at > v_now)
                   OR (w.status = 'redeeming' AND w.claimed_at > v_now - interval '2 minutes'));
  skipped := coalesce(pg_catalog.cardinality(v_ids), 0) - approved - rejected;
  RETURN NEXT;
END
$fn$;

-- EXECUTE only for waitlist_operator (and the owner). Supabase default privileges also grant EXECUTE on new
-- functions to anon / authenticated / service_role: take those back explicitly.
REVOKE ALL ON FUNCTION public.waitlist_list(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.waitlist_counts() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.waitlist_decide(uuid[], text) FROM PUBLIC;

DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.waitlist_list(integer) FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION public.waitlist_counts() FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION public.waitlist_decide(uuid[], text) FROM %I', r);
    END IF;
  END LOOP;
END
$$;

GRANT EXECUTE ON FUNCTION public.waitlist_list(integer) TO waitlist_operator;
GRANT EXECUTE ON FUNCTION public.waitlist_counts() TO waitlist_operator;
GRANT EXECUTE ON FUNCTION public.waitlist_decide(uuid[], text) TO waitlist_operator;
