-- 202610281200_live_timeline / 00_schema.sql: phase pre (own transaction, before the deploy).
-- allye:lock-timeout=5s
-- ALY-257.1 (AC-13, AC-15, AC-21, D-02, D-04, D-06, D-09, D-12, D-22): Live timeline storage. Additive only, so the
-- build being replaced keeps working: nullable columns on agent_subagents, a defaulted column on user_settings, one new
-- table, and the event kind CHECK widened with 'task' (every value the old build writes is still allowed).
-- Columns, the new table, its index and foreign keys are the output of `prisma migrate diff` (drift gate). What Prisma
-- cannot express lives only here and is ignored by the gate: the named CHECKs, row level security and the revokes. On
-- the CI test database (prisma db push) src/test/integration/agent-runs/agent-runs-apply.cjs applies those from this file.
-- Column names are a cross-slice contract (C1): description, summary, attempt, next_step, checks_ok, checks_run,
-- find_critical, find_high, find_medium, find_low, find_info, gate (agent_subagents); detailed_live (user_settings);
-- agent_run_specs(run_id, spec_id, first_seen_at, last_seen_at).
-- Texts (description, summary) are scrubbed by the application and at most 140 code points (VARCHAR counts characters);
-- they live and die with their run (cascade from agent_subagents). Retention (30 days, 1000 rows per run) is the
-- application sweeper's, not here.
-- The kind CHECK is dropped and re-added NOT VALID, then VALIDATEd, in this one transaction; lock_timeout above bounds
-- the wait for the table lock, and agent_run_events is small (ended runs and history are swept).
-- Backfill: agent_run_specs gets the bound spec of every open run (ended_at IS NULL). A run bound by the old build
-- after this file ran is missing its row; the bound spec still comes first from agent_runs.spec_id, and the new build
-- writes the row on the next event of that run.

DO $$
DECLARE
  existing text;
BEGIN
  IF to_regclass('public.agent_runs') IS NULL OR to_regclass('public.agent_subagents') IS NULL
     OR to_regclass('public.agent_run_events') IS NULL OR to_regclass('public.specs') IS NULL
     OR to_regclass('public.user_settings') IS NULL THEN
    RAISE EXCEPTION 'live_timeline precondition failed: public.agent_runs, agent_subagents, agent_run_events, specs or user_settings is missing';
  END IF;
  IF to_regclass('public.agent_run_specs') IS NOT NULL THEN
    RAISE EXCEPTION 'live_timeline drift guard: public.agent_run_specs already exists';
  END IF;
  SELECT string_agg(table_name || '.' || column_name, ', ') INTO existing
    FROM information_schema.columns
   WHERE table_schema = 'public'
     AND ((table_name = 'agent_subagents' AND column_name IN ('description', 'summary', 'attempt', 'next_step', 'checks_ok', 'checks_run', 'find_critical', 'find_high', 'find_medium', 'find_low', 'find_info', 'gate'))
          OR (table_name = 'user_settings' AND column_name = 'detailed_live'));
  IF existing IS NOT NULL THEN
    RAISE EXCEPTION 'live_timeline drift guard: columns already exist: %', existing;
  END IF;
END
$$;

-- AlterTable: crew-step texts and chips on the subagent row (all nullable: the old build never writes them).
ALTER TABLE public."agent_subagents"
    ADD COLUMN "description" VARCHAR(140),
    ADD COLUMN "summary" VARCHAR(140),
    ADD COLUMN "attempt" INTEGER,
    ADD COLUMN "next_step" VARCHAR(24),
    ADD COLUMN "checks_ok" INTEGER,
    ADD COLUMN "checks_run" INTEGER,
    ADD COLUMN "find_critical" INTEGER,
    ADD COLUMN "find_high" INTEGER,
    ADD COLUMN "find_medium" INTEGER,
    ADD COLUMN "find_low" INTEGER,
    ADD COLUMN "find_info" INTEGER,
    ADD COLUMN "gate" VARCHAR(24);

-- AlterTable: Detailed Live preference of the user (D-04, D-22); the constant default is metadata-only.
ALTER TABLE public."user_settings" ADD COLUMN "detailed_live" BOOLEAN NOT NULL DEFAULT true;

-- CreateTable: the specs a session worked on (D-12). No eviction; last_seen_at is written at most once per 60 s.
CREATE TABLE public."agent_run_specs" (
    "run_id" TEXT NOT NULL,
    "spec_id" TEXT NOT NULL,
    "first_seen_at" TIMESTAMP(3) NOT NULL,
    "last_seen_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agent_run_specs_pkey" PRIMARY KEY ("run_id", "spec_id")
);

-- CreateIndex
CREATE INDEX "agent_run_specs_spec_id_idx" ON public."agent_run_specs"("spec_id");

-- AddForeignKey
ALTER TABLE public."agent_run_specs" ADD CONSTRAINT "agent_run_specs_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES public."agent_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE public."agent_run_specs" ADD CONSTRAINT "agent_run_specs_spec_id_fkey" FOREIGN KEY ("spec_id") REFERENCES public."specs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Widen the history kind CHECK with 'task' (AC-13): drop, re-add NOT VALID, VALIDATE, same transaction.
-- IF EXISTS: a prisma db push database (migrate check, CI) has no CHECK yet; the result is the same either way.
ALTER TABLE public."agent_run_events" DROP CONSTRAINT IF EXISTS "agent_run_events_kind_check";

ALTER TABLE public."agent_run_events" ADD CONSTRAINT "agent_run_events_kind_check" CHECK (
    "kind" IN ('state', 'sub_start', 'sub_stop', 'bind', 'gates', 'task')
) NOT VALID;

ALTER TABLE public."agent_run_events" VALIDATE CONSTRAINT "agent_run_events_kind_check";

-- Named CHECKs of the new chip columns (D-02): ranges, closed vocabularies, checks and findings all-or-nothing.
ALTER TABLE public."agent_subagents" ADD CONSTRAINT "agent_subagents_attempt_check" CHECK (
    "attempt" IS NULL OR "attempt" BETWEEN 0 AND 2
) NOT VALID;

ALTER TABLE public."agent_subagents" VALIDATE CONSTRAINT "agent_subagents_attempt_check";

ALTER TABLE public."agent_subagents" ADD CONSTRAINT "agent_subagents_next_step_check" CHECK (
    "next_step" IS NULL OR "next_step" IN ('reviewers', 'pilot_correction', 'mothership', 'watcher', 'done')
) NOT VALID;

ALTER TABLE public."agent_subagents" VALIDATE CONSTRAINT "agent_subagents_next_step_check";

ALTER TABLE public."agent_subagents" ADD CONSTRAINT "agent_subagents_checks_check" CHECK (
    ("checks_ok" IS NULL AND "checks_run" IS NULL)
    OR ("checks_ok" BETWEEN 0 AND 99 AND "checks_run" BETWEEN 0 AND 99)
) NOT VALID;

ALTER TABLE public."agent_subagents" VALIDATE CONSTRAINT "agent_subagents_checks_check";

ALTER TABLE public."agent_subagents" ADD CONSTRAINT "agent_subagents_findings_check" CHECK (
    ("find_critical" IS NULL AND "find_high" IS NULL AND "find_medium" IS NULL AND "find_low" IS NULL AND "find_info" IS NULL)
    OR ("find_critical" BETWEEN 0 AND 99 AND "find_high" BETWEEN 0 AND 99 AND "find_medium" BETWEEN 0 AND 99
        AND "find_low" BETWEEN 0 AND 99 AND "find_info" BETWEEN 0 AND 99)
) NOT VALID;

ALTER TABLE public."agent_subagents" VALIDATE CONSTRAINT "agent_subagents_findings_check";

ALTER TABLE public."agent_subagents" ADD CONSTRAINT "agent_subagents_gate_check" CHECK (
    "gate" IS NULL OR "gate" IN ('SHIELD_CLEAR', 'WATCHER_APPROVED')
) NOT VALID;

ALTER TABLE public."agent_subagents" VALIDATE CONSTRAINT "agent_subagents_gate_check";

-- RLS with NO policy and no privilege for the PostgREST roles (as agent_runs): the API connects as the table owner.
ALTER TABLE public."agent_run_specs" ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.agent_run_specs FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;

-- Backfill (AC-15): the bound spec of every open run; idempotent.
INSERT INTO public."agent_run_specs" ("run_id", "spec_id", "first_seen_at", "last_seen_at")
SELECT r."id", r."spec_id", r."started_at", r."last_event_at"
  FROM public."agent_runs" r
 WHERE r."ended_at" IS NULL AND r."spec_id" IS NOT NULL
ON CONFLICT ("run_id", "spec_id") DO NOTHING;
