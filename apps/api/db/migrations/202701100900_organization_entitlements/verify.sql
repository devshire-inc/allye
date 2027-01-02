-- 202701100900_organization_entitlements: runs after the folder's pre file, inside a rolled-back transaction.
-- Must RAISE on failure. Catalog reads only.
DO $$
DECLARE
  target constant text := 'public.organization_entitlements';
  found text := (SELECT string_agg(column_name || ' ' || data_type || ' ' || is_nullable, ', ' ORDER BY ordinal_position)
                   FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'organization_entitlements');
  rules text;
BEGIN
  IF found IS DISTINCT FROM 'tenant_id text NO, revision integer YES, generation integer YES, issued_at timestamp without time zone YES, '
    || 'checked_at timestamp without time zone YES, plan text YES, live boolean YES, interval text YES, seats integer YES, '
    || 'period_ends_at timestamp without time zone YES, cancels_at timestamp without time zone YES, past_due boolean YES, '
    || 'grace_started_at timestamp without time zone YES, read_only_at timestamp without time zone YES, reason text YES, '
    || 'statement text YES, received_at timestamp without time zone YES, pending_seats integer YES, '
    || 'pending_seats_at timestamp without time zone YES, checkout_asked_at timestamp without time zone YES' THEN
    RAISE EXCEPTION 'organization_entitlements verify: the table is missing or has another shape: %', coalesce(found, 'missing');
  END IF;
  SELECT string_agg(conname, ', ' ORDER BY conname) INTO rules FROM pg_constraint
   WHERE conrelid = target::regclass AND contype IN ('c', 'f', 'p') AND convalidated;
  IF rules IS DISTINCT FROM 'organization_entitlements_interval_check, organization_entitlements_pending_check, '
    || 'organization_entitlements_pkey, organization_entitlements_plan_check, organization_entitlements_reason_check, '
    || 'organization_entitlements_statement_check, organization_entitlements_tenant_id_fkey' THEN
    RAISE EXCEPTION 'organization_entitlements verify: the table has other rules: %', coalesce(rules, 'none');
  END IF;
  IF (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = target::regclass AND contype = 'p') IS DISTINCT FROM 'PRIMARY KEY (tenant_id)' THEN
    RAISE EXCEPTION 'organization_entitlements verify: the primary key is not tenant_id';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = target::regclass)
     OR EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'organization_entitlements') THEN
    RAISE EXCEPTION 'organization_entitlements verify: the table must have row level security and no policy';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles r
              WHERE r.rolname IN ('anon', 'authenticated')
                AND has_table_privilege(r.oid, target, 'SELECT, INSERT, UPDATE, DELETE')) THEN
    RAISE EXCEPTION 'organization_entitlements verify: the table is reachable by a PostgREST role';
  END IF;
END
$$;
