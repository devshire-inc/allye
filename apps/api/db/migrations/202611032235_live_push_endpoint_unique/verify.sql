-- 202611032235_live_push_endpoint_unique: runs after the folder's pre file, inside a rolled-back transaction.
-- Must RAISE on failure. Catalog and table reads only: the index by name (on live_push_subscriptions, unique, valid, on the
-- endpoint column alone, no predicate) and no endpoint left with more than one row.
DO $$
DECLARE
  idx record;
  cols text;
  dup_count bigint;
BEGIN
  SELECT i.indisunique, i.indisvalid, i.indpred, i.indkey::text AS keys, i.indnatts
    INTO idx
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
   WHERE c.relname = 'live_push_subscriptions_endpoint_key'
     AND c.relnamespace = 'public'::regnamespace
     AND i.indrelid = to_regclass('public.live_push_subscriptions');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'live_push_endpoint_unique verify: index live_push_subscriptions_endpoint_key is missing';
  END IF;
  IF NOT idx.indisunique THEN
    RAISE EXCEPTION 'live_push_endpoint_unique verify: index live_push_subscriptions_endpoint_key is not unique';
  END IF;
  IF NOT idx.indisvalid THEN
    RAISE EXCEPTION 'live_push_endpoint_unique verify: index live_push_subscriptions_endpoint_key is not valid';
  END IF;
  IF idx.indpred IS NOT NULL THEN
    RAISE EXCEPTION 'live_push_endpoint_unique verify: index live_push_subscriptions_endpoint_key has a predicate';
  END IF;

  SELECT string_agg(a.attname, ', ' ORDER BY k.ord) INTO cols
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    CROSS JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
   WHERE c.relname = 'live_push_subscriptions_endpoint_key' AND c.relnamespace = 'public'::regnamespace;
  IF cols IS DISTINCT FROM 'endpoint' THEN
    RAISE EXCEPTION 'live_push_endpoint_unique verify: index columns are %, expected endpoint', cols;
  END IF;

  SELECT count(*) INTO dup_count FROM (
    SELECT endpoint FROM public.live_push_subscriptions GROUP BY endpoint HAVING count(*) > 1
  ) d;
  IF dup_count > 0 THEN
    RAISE EXCEPTION 'live_push_endpoint_unique verify: % endpoint(s) still have duplicate rows', dup_count;
  END IF;
END
$$;
