-- 202610230412_agent_runs / 00_schema.sql: phase pre (own transaction, before the deploy).
-- allye:lock-timeout=5s
-- ALY-201.1 (AC-15, BR-08, NFR-03, D-01): agent runs, their subagents and a short history, reported by paired
-- hooks (metadata only). New tables only, so the build being replaced never sees them; no existing table is
-- touched, no backfill.
-- Columns, indexes and foreign keys are the output of `prisma migrate diff` for AgentRun / AgentSubagent /
-- AgentRunEvent (drift gate), names and actions are Prisma's. What Prisma cannot express lives only here and is
-- ignored by the drift gate: the named CHECKs, row level security and the revokes. On the CI test database
-- (prisma db push) src/test/integration/agent-runs/agent-runs-apply.cjs applies those three from this file.
-- event_window_started_at / event_window_count: the durable hourly event counter of a run (BR-07, ALY-201.4),
-- read and written under the run's row lock; the application writes both on create.
-- No DB default on id or the timestamps: the application generates ids and gives the time.
-- Retention (BR-08, enforced by the application sweeper, not here): ended runs and their subagents are deleted
-- 7 days after ended_at; history rows after 24 hours and beyond the latest 200 per user.

DO $$
DECLARE
  existing text;
BEGIN
  IF to_regclass('public.users') IS NULL OR to_regclass('public.tenants') IS NULL
     OR to_regclass('public.hook_credentials') IS NULL OR to_regclass('public.specs') IS NULL
     OR to_regclass('public.tasks') IS NULL THEN
    RAISE EXCEPTION 'agent_runs precondition failed: public.users, tenants, hook_credentials, specs or tasks is missing';
  END IF;
  SELECT string_agg(c.relname, ', ') INTO existing
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relname IN ('agent_runs', 'agent_subagents', 'agent_run_events');
  IF existing IS NOT NULL THEN
    RAISE EXCEPTION 'agent_runs drift guard: relations already exist: %', existing;
  END IF;
END
$$;

-- CreateTable: one row per agent session (unique per tenant, user, agent kind and the plugin's SHA-256 hash).
-- short_id is fixed at creation. gates is the complete current set of self-reported gates.
CREATE TABLE public."agent_runs" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "hook_credential_id" TEXT NOT NULL,
    "agent_kind" VARCHAR(16) NOT NULL,
    "client_session_hash" CHAR(64) NOT NULL,
    "short_id" VARCHAR(8) NOT NULL,
    "role" VARCHAR(16),
    "bridge_mode" VARCHAR(16),
    "state" VARCHAR(16) NOT NULL,
    "state_since" TIMESTAMP(3) NOT NULL,
    "started_at" TIMESTAMP(3) NOT NULL,
    "last_event_at" TIMESTAMP(3) NOT NULL,
    "received_at" TIMESTAMP(3) NOT NULL,
    "ended_at" TIMESTAMP(3),
    "end_reason" VARCHAR(24),
    "current_tool" VARCHAR(64),
    "note_code" VARCHAR(48),
    "project_id" TEXT,
    "spec_id" TEXT,
    "task_id" TEXT,
    "team_id" TEXT,
    "binding_source" VARCHAR(16),
    "gates" JSONB NOT NULL,
    "last_seq" BIGINT NOT NULL,
    "event_window_started_at" TIMESTAMP(3) NOT NULL,
    "event_window_count" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agent_runs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "agent_runs_agent_kind_check" CHECK ("agent_kind" IN ('claude-code', 'codex', 'opencode', 'pi', 'omp')),
    CONSTRAINT "agent_runs_client_session_hash_check" CHECK ("client_session_hash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "agent_runs_short_id_check" CHECK ("short_id" ~ '^[0-9a-f]{4,8}$'),
    CONSTRAINT "agent_runs_role_check" CHECK ("role" IS NULL OR "role" IN ('bridge', 'session')),
    CONSTRAINT "agent_runs_bridge_mode_check" CHECK (
      "bridge_mode" IS NULL
      OR "bridge_mode" IN ('launch', 'mission', 'blueprint', 'dispatch', 'repair', 'optimize', 'shield', 'inspect', 'survey')
    ),
    CONSTRAINT "agent_runs_state_check" CHECK (
      "state" IN ('started', 'working', 'waiting_input', 'idle', 'error', 'ended')
    ),
    CONSTRAINT "agent_runs_end_reason_check" CHECK (
      "end_reason" IS NULL
      OR "end_reason" IN ('clear', 'resume', 'logout', 'prompt_input_exit', 'live_off', 'other', 'expired', 'revoked', 'superseded')
    ),
    CONSTRAINT "agent_runs_current_tool_check" CHECK (
      "current_tool" IS NULL OR "current_tool" ~ '^(allye:[a-z_]{1,40}|[A-Za-z][A-Za-z0-9_]{0,31})$'
    ),
    CONSTRAINT "agent_runs_note_code_check" CHECK ("note_code" IS NULL OR "note_code" ~ '^[a-z][a-z_]{0,47}$'),
    CONSTRAINT "agent_runs_binding_source_check" CHECK (
      "binding_source" IS NULL OR "binding_source" IN ('skill', 'mcp', 'env', 'branch')
    ),
    CONSTRAINT "agent_runs_gates_check" CHECK (
      jsonb_typeof("gates") = 'array'
      AND "gates" <@ '["SHIELD_CLEAR", "WATCHER_APPROVED", "MISSION_COMPLETE", "CI_PENDING"]'::jsonb
    ),
    CONSTRAINT "agent_runs_project_id_check" CHECK ("project_id" IS NULL OR "project_id" ~ '^[A-Za-z0-9_-]{1,64}$'),
    CONSTRAINT "agent_runs_team_id_check" CHECK ("team_id" IS NULL OR "team_id" ~ '^[A-Za-z0-9_-]{1,64}$'),
    CONSTRAINT "agent_runs_last_seq_check" CHECK ("last_seq" >= 0),
    CONSTRAINT "agent_runs_event_window_count_check" CHECK ("event_window_count" >= 0)
);

-- CreateTable: a subagent of a run (unique per run and client agent id). role comes from the closed mapping of
-- the agent type, null when unknown.
CREATE TABLE public."agent_subagents" (
    "id" TEXT NOT NULL,
    "run_id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "client_agent_id" VARCHAR(64) NOT NULL,
    "agent_type" VARCHAR(64) NOT NULL,
    "role" VARCHAR(16),
    "task_id" TEXT,
    "state" VARCHAR(16) NOT NULL,
    "outcome" VARCHAR(16),
    "outcome_code" VARCHAR(48),
    "started_at" TIMESTAMP(3) NOT NULL,
    "ended_at" TIMESTAMP(3),
    "last_tool" VARCHAR(64),
    "last_event_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agent_subagents_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "agent_subagents_client_agent_id_check" CHECK ("client_agent_id" ~ '^[A-Za-z0-9_-]{1,64}$'),
    CONSTRAINT "agent_subagents_agent_type_check" CHECK ("agent_type" ~ '^[A-Za-z0-9:_-]{1,64}$'),
    CONSTRAINT "agent_subagents_task_id_check" CHECK ("task_id" IS NULL OR "task_id" ~ '^[A-Za-z0-9_-]{1,64}$'),
    CONSTRAINT "agent_subagents_role_check" CHECK (
      "role" IS NULL
      OR "role" IN ('mothership', 'armorer', 'recon', 'architect', 'strategist', 'pilot', 'copilot', 'medic', 'shield', 'optimizer', 'watcher', 'navigator', 'dispatcher')
    ),
    CONSTRAINT "agent_subagents_state_check" CHECK ("state" IN ('running', 'ended', 'lost')),
    CONSTRAINT "agent_subagents_outcome_check" CHECK (
      "outcome" IS NULL OR "outcome" IN ('pass', 'fail', 'blocked', 'unknown')
    ),
    CONSTRAINT "agent_subagents_outcome_code_check" CHECK ("outcome_code" IS NULL OR "outcome_code" ~ '^[a-z][a-z_]{0,47}$'),
    CONSTRAINT "agent_subagents_last_tool_check" CHECK (
      "last_tool" IS NULL OR "last_tool" ~ '^(allye:[a-z_]{1,40}|[A-Za-z][A-Za-z0-9_]{0,31})$'
    )
);

-- CreateTable: history of a run (state, subagent start and stop, bind and gates only). payload is bounded here:
-- a JSON object of at most 2048 characters whose values are scalars (no nested object or array) and whose strings
-- are at most 64 characters. The key allowlist is the application's (ALY-201.4); the database cannot express it.
CREATE TABLE public."agent_run_events" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "run_id" TEXT NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "payload" JSONB NOT NULL,
    "occurred_at" TIMESTAMP(3) NOT NULL,
    "received_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agent_run_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "agent_run_events_kind_check" CHECK ("kind" IN ('state', 'sub_start', 'sub_stop', 'bind', 'gates')),
    CONSTRAINT "agent_run_events_payload_check" CHECK (
      jsonb_typeof("payload") = 'object'
      AND octet_length("payload"::text) <= 2048
      AND NOT jsonb_path_exists("payload", 'strict $.* ? (@.type() == "object" || @.type() == "array" || (@.type() == "string" && @ like_regex "^.{65,}$"))')
    )
);

-- CreateIndex
CREATE INDEX "agent_runs_tenant_id_user_id_ended_at_idx" ON public."agent_runs"("tenant_id", "user_id", "ended_at");

CREATE INDEX "agent_runs_state_received_at_idx" ON public."agent_runs"("state", "received_at");

CREATE INDEX "agent_runs_spec_id_idx" ON public."agent_runs"("spec_id");

CREATE UNIQUE INDEX "agent_runs_tenant_id_user_id_agent_kind_client_session_hash_key" ON public."agent_runs"("tenant_id", "user_id", "agent_kind", "client_session_hash");

CREATE UNIQUE INDEX "agent_subagents_run_id_client_agent_id_key" ON public."agent_subagents"("run_id", "client_agent_id");

CREATE INDEX "agent_run_events_user_id_received_at_idx" ON public."agent_run_events"("user_id", "received_at");

CREATE INDEX "agent_run_events_tenant_id_user_id_received_at_idx" ON public."agent_run_events"("tenant_id", "user_id", "received_at");

CREATE INDEX "agent_run_events_run_id_received_at_idx" ON public."agent_run_events"("run_id", "received_at");

-- AddForeignKey
ALTER TABLE public."agent_runs" ADD CONSTRAINT "agent_runs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES public."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE public."agent_runs" ADD CONSTRAINT "agent_runs_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES public."tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE public."agent_runs" ADD CONSTRAINT "agent_runs_hook_credential_id_fkey" FOREIGN KEY ("hook_credential_id") REFERENCES public."hook_credentials"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE public."agent_runs" ADD CONSTRAINT "agent_runs_spec_id_fkey" FOREIGN KEY ("spec_id") REFERENCES public."specs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE public."agent_runs" ADD CONSTRAINT "agent_runs_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES public."tasks"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE public."agent_subagents" ADD CONSTRAINT "agent_subagents_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES public."agent_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE public."agent_run_events" ADD CONSTRAINT "agent_run_events_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES public."agent_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- RLS with NO policy and no privilege for the PostgREST roles (as ALY-193 D-02/D-25): the API connects as the
-- table owner and is unaffected; this only closes the PostgREST door.
ALTER TABLE public."agent_runs" ENABLE ROW LEVEL SECURITY;

ALTER TABLE public."agent_subagents" ENABLE ROW LEVEL SECURITY;

ALTER TABLE public."agent_run_events" ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.agent_runs FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON TABLE public.agent_subagents FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON TABLE public.agent_run_events FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;
