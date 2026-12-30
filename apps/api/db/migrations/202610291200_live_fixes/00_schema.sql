-- 202610291200_live_fixes / 00_schema.sql: phase pre (own transaction, before the deploy).
-- allye:lock-timeout=5s
-- ALY-262 (AC-03, AC-04, AC-09, AC-10, AC-11, AC-12, AC-13, AC-16, BR-03, D-06, D-11, D-15, D-16, D-18, D-19): storage of the
-- Live fixes. Additive only, so the build being replaced keeps working: nullable columns and NOT NULL columns with a
-- constant default (metadata-only, no rewrite), one new unique index and named CHECKs. Columns and the index are the
-- output of `prisma migrate diff` (drift gate); what Prisma cannot express (the named CHECKs) lives only here and is
-- ignored by the gate. On the CI test database (prisma db push) src/test/integration/agent-runs/agent-runs-apply.cjs
-- applies the CHECKs from this file.
-- Column names are a cross-slice contract: agent_subagents(segment, activity, phase), agent_runs(activity, label,
-- label_source, cwd_base, state_flips, pr_number).
-- The old unique index agent_subagents_run_id_client_agent_id_key stays: the new (run_id, client_agent_id, segment) index
-- is created first and the DROP of the old one is a post file of a later slice, once no build depends on it.
-- agent_run_events_kind_check is not touched. agent_subagents_outcome_code_check already allows ready and approved.
-- Texts (activity, label, cwd_base) live and die with their run; the Detailed Live off transaction nulls them.
-- The CHECKs are added NOT VALID and then VALIDATEd in this one transaction; lock_timeout above bounds the wait for the
-- table lock. The tables are small (ended runs and history are swept).

DO $$
DECLARE
  existing text;
BEGIN
  IF to_regclass('public.agent_runs') IS NULL OR to_regclass('public.agent_subagents') IS NULL THEN
    RAISE EXCEPTION 'live_fixes precondition failed: public.agent_runs or public.agent_subagents is missing';
  END IF;
  SELECT string_agg(table_name || '.' || column_name, ', ') INTO existing
    FROM information_schema.columns
   WHERE table_schema = 'public'
     AND ((table_name = 'agent_subagents' AND column_name IN ('segment', 'activity', 'phase'))
          OR (table_name = 'agent_runs' AND column_name IN ('activity', 'label', 'label_source', 'cwd_base', 'state_flips', 'pr_number')));
  IF existing IS NOT NULL THEN
    RAISE EXCEPTION 'live_fixes drift guard: columns already exist: %', existing;
  END IF;
  IF to_regclass('public.agent_subagents_run_id_client_agent_id_segment_key') IS NOT NULL THEN
    RAISE EXCEPTION 'live_fixes drift guard: index agent_subagents_run_id_client_agent_id_segment_key already exists';
  END IF;
END
$$;

-- AlterTable: the step segment, its trail and its stop phase (all nullable or constant-defaulted: the old build never writes them).
ALTER TABLE public."agent_subagents"
    ADD COLUMN "segment" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "activity" JSONB,
    ADD COLUMN "phase" TEXT;

-- AlterTable: the run-level trail, the session label, the state flips counter and the PR number.
ALTER TABLE public."agent_runs"
    ADD COLUMN "activity" JSONB,
    ADD COLUMN "label" TEXT,
    ADD COLUMN "label_source" TEXT,
    ADD COLUMN "cwd_base" TEXT,
    ADD COLUMN "state_flips" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "pr_number" INTEGER;

-- CreateIndex: the widened key of a step segment. Created before the old key is dropped (a later slice, post file).
CREATE UNIQUE INDEX "agent_subagents_run_id_client_agent_id_segment_key" ON public."agent_subagents"("run_id", "client_agent_id", "segment");

-- Named CHECKs (NOT VALID, then VALIDATE in this transaction).
ALTER TABLE public."agent_subagents" ADD CONSTRAINT "agent_subagents_segment_check" CHECK (
    "segment" BETWEEN 0 AND 7
) NOT VALID;

ALTER TABLE public."agent_subagents" VALIDATE CONSTRAINT "agent_subagents_segment_check";

ALTER TABLE public."agent_subagents" ADD CONSTRAINT "agent_subagents_phase_check" CHECK (
    "phase" IS NULL OR "phase" IN ('stage', 'publish')
) NOT VALID;

ALTER TABLE public."agent_subagents" VALIDATE CONSTRAINT "agent_subagents_phase_check";

ALTER TABLE public."agent_runs" ADD CONSTRAINT "agent_runs_label_check" CHECK (
    "label" IS NULL OR char_length("label") <= 60
) NOT VALID;

ALTER TABLE public."agent_runs" VALIDATE CONSTRAINT "agent_runs_label_check";

ALTER TABLE public."agent_runs" ADD CONSTRAINT "agent_runs_label_source_check" CHECK (
    "label_source" IS NULL OR "label_source" IN ('explicit', 'ai')
) NOT VALID;

ALTER TABLE public."agent_runs" VALIDATE CONSTRAINT "agent_runs_label_source_check";

ALTER TABLE public."agent_runs" ADD CONSTRAINT "agent_runs_cwd_base_check" CHECK (
    "cwd_base" IS NULL OR char_length("cwd_base") <= 100
) NOT VALID;

ALTER TABLE public."agent_runs" VALIDATE CONSTRAINT "agent_runs_cwd_base_check";

ALTER TABLE public."agent_runs" ADD CONSTRAINT "agent_runs_state_flips_check" CHECK (
    "state_flips" >= 0
) NOT VALID;

ALTER TABLE public."agent_runs" VALIDATE CONSTRAINT "agent_runs_state_flips_check";

ALTER TABLE public."agent_runs" ADD CONSTRAINT "agent_runs_pr_number_check" CHECK (
    "pr_number" IS NULL OR "pr_number" BETWEEN 1 AND 9999999
) NOT VALID;

ALTER TABLE public."agent_runs" VALIDATE CONSTRAINT "agent_runs_pr_number_check";
