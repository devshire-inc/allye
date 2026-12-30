-- 202612291800_hook_client_kinds: manual rollback only, never run by CI. Emergencies only: the wider rules can stay after
-- an app rollback (ALY-351 D-11). Stops, and changes nothing, while a row of another kind than claude-code exists in one
-- of the two tables, also a used, expired or revoked one. It deletes no row: that would sign devices out.
LOCK TABLE public."hook_pairings", public."hook_credentials" IN ACCESS EXCLUSIVE MODE;

DO $$
DECLARE
  pairings bigint := (SELECT count(*) FROM public."hook_pairings" WHERE "client_kind" <> 'claude-code');
  credentials bigint := (SELECT count(*) FROM public."hook_credentials" WHERE "client_kind" <> 'claude-code');
BEGIN
  IF pairings + credentials > 0 THEN
    RAISE EXCEPTION 'hook_client_kinds down: rows of a kind other than claude-code exist (hook_pairings: %, hook_credentials: %); nothing changed', pairings, credentials;
  END IF;
END
$$;

ALTER TABLE public."hook_pairings" DROP CONSTRAINT "hook_pairings_client_kind_check";
ALTER TABLE public."hook_pairings" ADD CONSTRAINT "hook_pairings_client_kind_check" CHECK ("client_kind" IN ('claude-code'));

ALTER TABLE public."hook_credentials" DROP CONSTRAINT "hook_credentials_client_kind_check";
ALTER TABLE public."hook_credentials" ADD CONSTRAINT "hook_credentials_client_kind_check" CHECK ("client_kind" IN ('claude-code'));
