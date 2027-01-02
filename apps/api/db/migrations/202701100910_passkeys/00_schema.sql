-- 202701100910_passkeys / 00_schema.sql: phase pre (own transaction, before the deploy).
-- allye:lock-timeout=5s
-- ALY-404: a new, empty table for the passkeys of a person, and auth_bridge_entry also holds the short-lived passkey requests
-- (passkey_challenge). Additive: the rule only gets wider, so the build being replaced keeps working. No row is written.

-- Stops when the rule is another one than that of 202701040900_sign_in_code, also on a second run. A database made from
-- prisma/schema.prisma alone has no rule yet (Prisma cannot express it) and gets it here.
DO $$
DECLARE
  found text := (SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c
                  WHERE c.conrelid = to_regclass('public.auth_bridge_entry') AND c.conname = 'auth_bridge_entry_kind_check'
                    AND c.contype = 'c');
BEGIN
  IF found <> 'CHECK ((kind = ANY (ARRAY[''link_invite''::text, ''link_signup''::text, ''link_recovery''::text, ''link_access''::text, ''mfa_ticket''::text, ''oauth_state''::text, ''oauth_code''::text, ''mail_cap''::text, ''mfa_lock''::text, ''social_intent''::text, ''sign_in_code''::text, ''confirm_code''::text, ''code_limit''::text])))' THEN
    RAISE EXCEPTION 'passkeys precondition failed: auth_bridge_entry_kind_check is not the expected old rule: %', found;
  END IF;
END
$$;

ALTER TABLE public."auth_bridge_entry" DROP CONSTRAINT IF EXISTS "auth_bridge_entry_kind_check";
ALTER TABLE public."auth_bridge_entry" ADD CONSTRAINT "auth_bridge_entry_kind_check" CHECK (
  "kind" IN ('link_invite', 'link_signup', 'link_recovery', 'link_access', 'mfa_ticket', 'oauth_state', 'oauth_code',
             'mail_cap', 'mfa_lock', 'social_intent', 'sign_in_code', 'confirm_code', 'code_limit', 'passkey_challenge')
);

CREATE TABLE public."passkeys" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "rp_id" TEXT NOT NULL,
    "credential_id" TEXT NOT NULL,
    "public_key" BYTEA NOT NULL,
    "counter" BIGINT NOT NULL,
    "transports" TEXT[],
    "device_type" TEXT NOT NULL,
    "backed_up" BOOLEAN NOT NULL,
    "name" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_used_at" TIMESTAMP(3),

    CONSTRAINT "passkeys_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "passkeys_credential_id_key" ON public."passkeys"("credential_id");
CREATE INDEX "passkeys_user_id_rp_id_idx" ON public."passkeys"("user_id", "rp_id");
ALTER TABLE public."passkeys" ADD CONSTRAINT "passkeys_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES public."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- RLS with NO policy and no privilege for the PostgREST roles: the API connects as the table owner and is
-- unaffected; this only closes the PostgREST door.
ALTER TABLE public."passkeys" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public."passkeys" FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public."passkeys" FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON public."passkeys" FROM authenticated;
  END IF;
END
$$;
