-- 202701100900_organization_entitlements / 00_schema.sql: phase pre (own transaction, before the deploy).
-- allye:lock-timeout=5s
-- ALY-380 (D-55, D-142): the newest signed statement of each organization. Additive: one new, empty table.

CREATE TABLE public."organization_entitlements" (
    "tenant_id" TEXT NOT NULL,
    "revision" INTEGER,
    "generation" INTEGER,
    "issued_at" TIMESTAMP(3),
    "checked_at" TIMESTAMP(3),
    "plan" TEXT,
    "live" BOOLEAN,
    "interval" TEXT,
    "seats" INTEGER,
    "period_ends_at" TIMESTAMP(3),
    "cancels_at" TIMESTAMP(3),
    "past_due" BOOLEAN,
    "grace_started_at" TIMESTAMP(3),
    "read_only_at" TIMESTAMP(3),
    "reason" TEXT,
    "statement" TEXT,
    "received_at" TIMESTAMP(3),
    "pending_seats" INTEGER,
    "pending_seats_at" TIMESTAMP(3),
    "checkout_asked_at" TIMESTAMP(3),

    CONSTRAINT "organization_entitlements_pkey" PRIMARY KEY ("tenant_id"),
    -- a statement is stored whole or not at all
    CONSTRAINT "organization_entitlements_statement_check" CHECK (
      num_nonnulls("revision", "generation", "issued_at", "checked_at", "plan", "live", "past_due", "statement", "received_at") IN (0, 9)
      AND ("statement" IS NOT NULL
           OR num_nonnulls("interval", "seats", "period_ends_at", "cancels_at", "grace_started_at", "read_only_at", "reason") = 0)
    ),
    CONSTRAINT "organization_entitlements_plan_check" CHECK (
      "plan" IN ('team', 'none') AND ("plan" <> 'team' OR ("seats" >= 1 AND "seats" IS NOT NULL AND "interval" IS NOT NULL))
    ),
    CONSTRAINT "organization_entitlements_interval_check" CHECK ("interval" IN ('month', 'year')),
    CONSTRAINT "organization_entitlements_reason_check" CHECK ("reason" IN ('payment_failed', 'cancelled')),
    CONSTRAINT "organization_entitlements_pending_check" CHECK (
      num_nonnulls("pending_seats", "pending_seats_at") IN (0, 2) AND ("pending_seats" IS NULL OR "pending_seats" >= 1)
    )
);

ALTER TABLE public."organization_entitlements" ADD CONSTRAINT "organization_entitlements_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES public."tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- RLS with NO policy and no privilege for the PostgREST roles: the API connects as the table owner and is
-- unaffected; this only closes the PostgREST door.
ALTER TABLE public."organization_entitlements" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public."organization_entitlements" FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public."organization_entitlements" FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON public."organization_entitlements" FROM authenticated;
  END IF;
END
$$;
