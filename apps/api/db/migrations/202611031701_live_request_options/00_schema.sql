-- 202611031701_live_request_options / 00_schema.sql: phase pre (own transaction, before the deploy).
-- allye:lock-timeout=5s
-- ALY-289.1 (AC-21, AC-17, AC-19, D-02): storage of the permission options of a request and of the option chosen on
-- an answer. Additive only, so the build being replaced keeps working: nullable columns and one NOT NULL column with a
-- constant default (metadata-only, no rewrite) and named CHECKs. Columns are the output of `prisma migrate diff` (drift
-- gate); what Prisma cannot express (the named CHECKs) lives only here and is ignored by the gate. On the CI test database
-- (prisma db push) src/test/integration/agent-runs/agent-runs-apply.cjs applies the CHECKs from this file.
-- No UPDATE, no backfill, no trigger change and no new index. 202610301200_live_requests is not touched: the audit guard
-- triggers stay as they are (a column added to the audit table does not fire them).
-- Option ids and scopes are closed sets of constants, metadata and not display text: they hold no command, path or label, so
-- they live and die with the run through retention and are not part of the Detailed Live text columns.
-- live_requests.options is written once, at insert (the ids offered by the hook); options_partial says the terminal shows
-- something the hook does not offer. live_request_audit.auth_time is the deciding token's auth_time (epoch seconds); it is
-- never served on any wire shape.
-- NULL-safety: a CHECK that evaluates to NULL passes, so the pair check spells out both-or-neither with IS NULL / IS NOT NULL
-- terms (a half pair never reaches the pair list). "event" is NOT NULL, so the event and auth_time checks cannot yield NULL.
-- The CHECKs are added NOT VALID and then VALIDATEd in this one transaction; lock_timeout above bounds the wait for the
-- table lock. The tables are small (ended runs and history are swept).

DO $$
DECLARE
  existing text;
BEGIN
  IF to_regclass('public.live_requests') IS NULL OR to_regclass('public.live_request_audit') IS NULL THEN
    RAISE EXCEPTION 'live_request_options precondition failed: public.live_requests or public.live_request_audit is missing';
  END IF;
  SELECT string_agg(table_name || '.' || column_name, ', ') INTO existing
    FROM information_schema.columns
   WHERE table_schema = 'public'
     AND ((table_name = 'live_requests' AND column_name IN ('options', 'options_partial'))
          OR (table_name = 'live_request_audit' AND column_name IN ('option_id', 'option_scope', 'auth_time')));
  IF existing IS NOT NULL THEN
    RAISE EXCEPTION 'live_request_options drift guard: columns already exist: %', existing;
  END IF;
END
$$;

-- AlterTable: the options the hook offered for this request (ids only) and the partial flag.
ALTER TABLE public."live_requests"
    ADD COLUMN "options" JSONB,
    ADD COLUMN "options_partial" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable: the option chosen on an answer, and the deciding token's auth_time.
ALTER TABLE public."live_request_audit"
    ADD COLUMN "option_id" VARCHAR(32),
    ADD COLUMN "option_scope" VARCHAR(16),
    ADD COLUMN "auth_time" BIGINT;

-- Named CHECKs (NOT VALID, then VALIDATE in this transaction).
ALTER TABLE public."live_requests" ADD CONSTRAINT "live_requests_options_check" CHECK (
    "options" IS NULL OR jsonb_typeof("options") = 'array'
) NOT VALID;

ALTER TABLE public."live_requests" VALIDATE CONSTRAINT "live_requests_options_check";

ALTER TABLE public."live_request_audit" ADD CONSTRAINT "live_request_audit_option_id_check" CHECK (
    "option_id" IS NULL OR "option_id" IN ('allow_once', 'allow_edits_session', 'allow_session', 'allow_folder', 'allow_always', 'switch_auto', 'deny')
) NOT VALID;

ALTER TABLE public."live_request_audit" VALIDATE CONSTRAINT "live_request_audit_option_id_check";

ALTER TABLE public."live_request_audit" ADD CONSTRAINT "live_request_audit_option_scope_check" CHECK (
    "option_scope" IS NULL OR "option_scope" IN ('once', 'session', 'folder', 'persistent', 'mode')
) NOT VALID;

ALTER TABLE public."live_request_audit" VALIDATE CONSTRAINT "live_request_audit_option_scope_check";

ALTER TABLE public."live_request_audit" ADD CONSTRAINT "live_request_audit_option_pair_check" CHECK (
    ("option_id" IS NULL AND "option_scope" IS NULL)
    OR ("option_id" IS NOT NULL AND "option_scope" IS NOT NULL AND (
        ("option_id" = 'allow_once' AND "option_scope" = 'once')
        OR ("option_id" = 'allow_edits_session' AND "option_scope" = 'mode')
        OR ("option_id" = 'allow_session' AND "option_scope" = 'session')
        OR ("option_id" = 'allow_folder' AND "option_scope" = 'folder')
        OR ("option_id" = 'allow_always' AND "option_scope" = 'persistent')
        OR ("option_id" = 'switch_auto' AND "option_scope" = 'mode')
        OR ("option_id" = 'deny' AND "option_scope" = 'once')
    ))
) NOT VALID;

ALTER TABLE public."live_request_audit" VALIDATE CONSTRAINT "live_request_audit_option_pair_check";

ALTER TABLE public."live_request_audit" ADD CONSTRAINT "live_request_audit_option_event_check" CHECK (
    "event" = 'answered' OR ("option_id" IS NULL AND "option_scope" IS NULL)
) NOT VALID;

ALTER TABLE public."live_request_audit" VALIDATE CONSTRAINT "live_request_audit_option_event_check";

ALTER TABLE public."live_request_audit" ADD CONSTRAINT "live_request_audit_auth_time_check" CHECK (
    "auth_time" IS NULL OR ("auth_time" > 0 AND "event" = 'answered')
) NOT VALID;

ALTER TABLE public."live_request_audit" VALIDATE CONSTRAINT "live_request_audit_auth_time_check";
