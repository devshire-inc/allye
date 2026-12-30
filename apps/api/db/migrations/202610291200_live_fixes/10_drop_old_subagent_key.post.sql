-- 202610291200_live_fixes / 10_drop_old_subagent_key.post.sql: phase post (after the new build answers /health).
-- allye:lock-timeout=5s
-- allye:statement-timeout=1min
--
-- ALY-262.7 (AC-09, D-05, D-16): the contract step of the widened step key. 00_schema.sql (pre) created the unique index
-- agent_subagents_run_id_client_agent_id_segment_key on (run_id, client_agent_id, segment) and kept the old
-- agent_subagents_run_id_client_agent_id_key on (run_id, client_agent_id), because the build being replaced still inserts
-- with segment 0 against the old key. Once the new build is live no build depends on the old key, and it MUST go: a
-- resumed agent opens segment 1 for the same (run_id, client_agent_id), which the old key would refuse.
--
-- Refuses when the widened key is not there (never leave the table with no uniqueness at all). Idempotent: DROP INDEX
-- IF EXISTS. Prisma side: @@unique([run_id, client_agent_id]) is removed from the model, so the final state is the
-- triple only and the drift gate stays quiet.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
                  WHERE i.indrelid = 'public.agent_subagents'::regclass
                    AND ic.relname = 'agent_subagents_run_id_client_agent_id_segment_key'
                    AND i.indisvalid AND i.indisunique) THEN
    RAISE EXCEPTION 'live_fixes post precondition failed: the unique index agent_subagents_run_id_client_agent_id_segment_key is missing or invalid';
  END IF;
END
$$;

DROP INDEX IF EXISTS public."agent_subagents_run_id_client_agent_id_key";
