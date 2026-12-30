-- 202610301200_live_requests / 00_schema.sql: phase pre (own transaction, before the deploy).
-- allye:lock-timeout=5s
-- ALY-268.1 (AC-12, AC-16, BR-04, D-07, D-13): requests an agent run asks its owner (permissions and questions), their
-- append-only audit trail and the owner's web push subscriptions. New tables and two new functions only, so the build being
-- replaced never sees them; no existing table is altered (live_requests only points at agent_runs), no backfill.
-- Columns, indexes and the foreign key are the output of `prisma migrate diff` (drift gate), names and actions are Prisma's.
-- What Prisma cannot express lives only here and is ignored by the gate: the named CHECKs, row level security, the revokes, the
-- audit trigger and the two functions. On the CI test database (prisma db push) src/test/integration/agent-runs/agent-runs-apply.cjs
-- applies those from this file.
-- Extra columns over the spec's list (documented in README.md): tenant_id on live_requests and live_request_audit (tenant
-- filter, as the Live tables), live_requests.nonce_failures (the three-mismatch lock; the nonce itself is never stored) and
-- live_request_audit.seq (per-run row sequence, D-13).
-- live_request_audit has NO foreign key: the rows must outlive neither the run nor survive a cascade silently. They leave only
-- through live_requests_retention_delete_run(run_id), which every run-delete path calls before deleting runs.
-- No DB default on ids: the application generates them. created_at / at default to the database clock.

DO $$
DECLARE
  existing text;
BEGIN
  IF to_regclass('public.agent_runs') IS NULL THEN
    RAISE EXCEPTION 'live_requests precondition failed: public.agent_runs is missing';
  END IF;
  SELECT string_agg(c.relname, ', ') INTO existing
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relname IN ('live_requests', 'live_request_audit', 'live_push_subscriptions');
  IF existing IS NOT NULL THEN
    RAISE EXCEPTION 'live_requests drift guard: relations already exist: %', existing;
  END IF;
  IF to_regprocedure('public.live_requests_retention_delete_run(text)') IS NOT NULL
     OR to_regprocedure('public.live_request_audit_guard()') IS NOT NULL THEN
    RAISE EXCEPTION 'live_requests drift guard: functions already exist';
  END IF;
END
$$;

-- CreateTable: one row per request. phrase and questions are the owner's display texts, nulled when the request leaves
-- pending (the application), by the Detailed Live off transaction, and after 24 hours at most.
CREATE TABLE public."live_requests" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "run_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "credential_id" TEXT NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "tu" VARCHAR(128),
    "h" CHAR(64),
    "hash" CHAR(64) NOT NULL,
    "risk" VARCHAR(8) NOT NULL,
    "tool" VARCHAR(64) NOT NULL,
    "phrase" TEXT,
    "questions" JSONB,
    "state" VARCHAR(16) NOT NULL,
    "answerable" BOOLEAN NOT NULL,
    "decision" JSONB,
    "nonce_failures" INTEGER NOT NULL DEFAULT 0,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMP(3),
    "delivered_at" TIMESTAMP(3),
    "pushed_at" TIMESTAMP(3),

    CONSTRAINT "live_requests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "live_requests_kind_check" CHECK ("kind" IN ('question', 'permission')),
    CONSTRAINT "live_requests_risk_check" CHECK ("risk" IN ('normal', 'high')),
    CONSTRAINT "live_requests_state_check" CHECK (
      "state" IN ('pending', 'answered', 'delivered', 'undelivered', 'terminal', 'expired')
    ),
    CONSTRAINT "live_requests_hash_check" CHECK ("hash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "live_requests_h_check" CHECK ("h" IS NULL OR "h" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "live_requests_tool_check" CHECK ("tool" ~ '^[A-Za-z0-9:_.-]{1,64}$'),
    CONSTRAINT "live_requests_phrase_check" CHECK ("phrase" IS NULL OR char_length("phrase") <= 2000),
    CONSTRAINT "live_requests_questions_check" CHECK ("questions" IS NULL OR jsonb_typeof("questions") = 'array'),
    CONSTRAINT "live_requests_decision_check" CHECK ("decision" IS NULL OR jsonb_typeof("decision") = 'object'),
    CONSTRAINT "live_requests_nonce_failures_check" CHECK ("nonce_failures" >= 0)
);

-- CreateTable: append-only audit rows. seq is the per-run row sequence (1, 2, 3, ...), unique per run, so a deleted middle row
-- shows as a gap. No foreign key (see the header).
CREATE TABLE public."live_request_audit" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "request_id" TEXT NOT NULL,
    "run_id" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "event" VARCHAR(16) NOT NULL,
    "actor_kind" VARCHAR(16) NOT NULL,
    "actor_user_id" TEXT,
    "client_kind" VARCHAR(16),
    "device" VARCHAR(100),
    "latency_ms" INTEGER,
    "tool" VARCHAR(64) NOT NULL,
    "risk" VARCHAR(8) NOT NULL,
    "input_hash" CHAR(64) NOT NULL,
    "phrase_hash" CHAR(64),
    "decision_summary" VARCHAR(64),
    "credential_id" TEXT,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "live_request_audit_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "live_request_audit_seq_check" CHECK ("seq" >= 1),
    CONSTRAINT "live_request_audit_event_check" CHECK (
      "event" IN ('opened', 'answered', 'delivered', 'undelivered', 'terminal', 'expired')
    ),
    CONSTRAINT "live_request_audit_risk_check" CHECK ("risk" IN ('normal', 'high')),
    CONSTRAINT "live_request_audit_latency_ms_check" CHECK ("latency_ms" IS NULL OR "latency_ms" >= 0),
    CONSTRAINT "live_request_audit_input_hash_check" CHECK ("input_hash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "live_request_audit_phrase_hash_check" CHECK ("phrase_hash" IS NULL OR "phrase_hash" ~ '^[0-9a-f]{64}$')
);

-- CreateTable: web push subscriptions (owner only). endpoint is validated against SSRF by the application.
CREATE TABLE public."live_push_subscriptions" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "endpoint" TEXT NOT NULL,
    "keys" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_ok_at" TIMESTAMP(3),

    CONSTRAINT "live_push_subscriptions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "live_push_subscriptions_endpoint_check" CHECK (char_length("endpoint") BETWEEN 1 AND 2048),
    CONSTRAINT "live_push_subscriptions_keys_check" CHECK (jsonb_typeof("keys") = 'object')
);

-- CreateIndex
CREATE INDEX "live_requests_run_id_state_idx" ON public."live_requests"("run_id", "state");

CREATE INDEX "live_requests_expires_at_idx" ON public."live_requests"("expires_at");

CREATE INDEX "live_requests_tenant_id_user_id_created_at_idx" ON public."live_requests"("tenant_id", "user_id", "created_at");

-- Partial index the datamodel cannot express (like the other partial indexes of db/migrations): only rows that may still hold
-- a request text, so the sweeper's 24 h backstops (nullStaleTexts, stripStaleDecisionTexts) never rescan clean history.
-- Keep the predicate equal to LIVE_STALE_TEXT_PREDICATE in live-requests.repository.ts.
CREATE INDEX "live_requests_stale_text_idx" ON public."live_requests"("created_at")
  WHERE "phrase" IS NOT NULL OR "questions" IS NOT NULL OR jsonb_exists("decision", 'message') OR "decision"::text LIKE '%"other"%';

CREATE INDEX "live_request_audit_request_id_idx" ON public."live_request_audit"("request_id");

CREATE UNIQUE INDEX "live_request_audit_run_id_seq_key" ON public."live_request_audit"("run_id", "seq");

CREATE UNIQUE INDEX "live_push_subscriptions_user_id_endpoint_key" ON public."live_push_subscriptions"("user_id", "endpoint");

-- AddForeignKey
ALTER TABLE public."live_requests" ADD CONSTRAINT "live_requests_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES public."agent_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Audit guard (D-13). UPDATE is never allowed. DELETE is allowed only while the transaction-local setting
-- allye.live_requests_retention is 'on', which only live_requests_retention_delete_run sets (and clears again before it returns).
-- TRUNCATE is never allowed. The trigger is not SECURITY DEFINER; it only reads the setting.
CREATE OR REPLACE FUNCTION public.live_request_audit_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF coalesce(current_setting('allye.live_requests_retention', true), '') = 'on' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'live_request_audit is append-only: DELETE only through live_requests_retention_delete_run'
      USING ERRCODE = '42501';
  END IF;
  RAISE EXCEPTION 'live_request_audit is append-only: % is not allowed', TG_OP
    USING ERRCODE = '42501';
END
$fn$;

CREATE TRIGGER "live_request_audit_no_update" BEFORE UPDATE ON public."live_request_audit"
    FOR EACH ROW EXECUTE FUNCTION public.live_request_audit_guard();

CREATE TRIGGER "live_request_audit_delete_guard" BEFORE DELETE ON public."live_request_audit"
    FOR EACH ROW EXECUTE FUNCTION public.live_request_audit_guard();

CREATE TRIGGER "live_request_audit_no_truncate" BEFORE TRUNCATE ON public."live_request_audit"
    FOR EACH STATEMENT EXECUTE FUNCTION public.live_request_audit_guard();

-- Retention and run-cascade function (AC-16): deletes the run's audit rows and requests. SECURITY DEFINER with a pinned
-- search_path. The setting is switched on only around the audit DELETE and switched off again right after, so nothing else in
-- the caller's transaction inherits it (an error rolls the setting back with the statement). Returns the number of audit rows deleted. run_id is TEXT (agent_runs.id is TEXT).
CREATE OR REPLACE FUNCTION public.live_requests_retention_delete_run(p_run_id text) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  deleted integer;
BEGIN
  PERFORM set_config('allye.live_requests_retention', 'on', true);
  DELETE FROM public.live_request_audit WHERE run_id = p_run_id;
  GET DIAGNOSTICS deleted = ROW_COUNT;
  PERFORM set_config('allye.live_requests_retention', 'off', true);
  DELETE FROM public.live_requests WHERE run_id = p_run_id;
  RETURN deleted;
END
$fn$;

REVOKE ALL ON FUNCTION public.live_requests_retention_delete_run(text) FROM PUBLIC;

REVOKE ALL ON FUNCTION public.live_request_audit_guard() FROM PUBLIC;

-- RLS with NO policy and no privilege for the PostgREST roles (as ALY-193 D-02/D-25): the API connects as the
-- table owner and is unaffected; this only closes the PostgREST door.
ALTER TABLE public."live_requests" ENABLE ROW LEVEL SECURITY;

ALTER TABLE public."live_request_audit" ENABLE ROW LEVEL SECURITY;

ALTER TABLE public."live_push_subscriptions" ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.live_requests FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON TABLE public.live_request_audit FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON TABLE public.live_push_subscriptions FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON FUNCTION public.live_requests_retention_delete_run(text) FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON FUNCTION public.live_request_audit_guard() FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;

-- D-13: DELETE and TRUNCATE on the audit table are not granted to anyone but its owner (PUBLIC and the Supabase service role
-- lose them; anon / authenticated lose everything above). Functions' EXECUTE for service_role is revoked too.
REVOKE DELETE, TRUNCATE ON TABLE public."live_request_audit" FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    REVOKE DELETE, TRUNCATE ON TABLE public.live_request_audit FROM service_role;
    REVOKE ALL ON FUNCTION public.live_requests_retention_delete_run(text) FROM service_role;
    REVOKE ALL ON FUNCTION public.live_request_audit_guard() FROM service_role;
  END IF;
END
$$;
