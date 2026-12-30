-- 202610222341_hook_credentials / 00_schema.sql: phase pre (own transaction, before the deploy).
-- allye:lock-timeout=5s
-- ALY-193.1 (D-12, D-17, D-25, NFR-03): hook pairings and hook credentials. New tables only, so the build
-- being replaced never sees them; no existing table is touched, no backfill.
-- Columns, indexes and foreign keys are the output of `prisma migrate diff` for HookPairing / HookCredential
-- (drift gate), names and actions are Prisma's. What Prisma cannot express lives only here and is ignored by
-- the drift gate: the named CHECKs, row level security and the revokes. On the CI test database (prisma db
-- push) src/test/integration/access/hook-credentials-apply.cjs applies those three from this file.
-- mcp_grant_id has no foreign key (D-17): oauth_grants is rebuilt by the OAuth v2 SQL on the CI database;
-- the grant cascade is the application's (OAuthGrantRepository.revoke).
-- No DB default on id or created_at: the application generates ids and gives the time (D-11).

DO $$
DECLARE
  existing text;
BEGIN
  IF to_regclass('public.users') IS NULL OR to_regclass('public.tenants') IS NULL THEN
    RAISE EXCEPTION 'hook_credentials precondition failed: public.users or public.tenants is missing';
  END IF;
  SELECT string_agg(c.relname, ', ') INTO existing
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relname IN ('hook_pairings', 'hook_credentials');
  IF existing IS NOT NULL THEN
    RAISE EXCEPTION 'hook_credentials drift guard: relations already exist: %', existing;
  END IF;
END
$$;

-- CreateTable: a pending pairing (5 minutes, single use). Only the SHA-256 hex of the pairing code is stored.
CREATE TABLE public."hook_pairings" (
    "id" TEXT NOT NULL,
    "code_hash" CHAR(64) NOT NULL,
    "challenge" CHAR(64) NOT NULL,
    "user_id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "mcp_grant_id" TEXT NOT NULL,
    "oauth_client_id" TEXT NOT NULL,
    "oauth_client_name" VARCHAR(200) NOT NULL,
    "device_name" VARCHAR(64) NOT NULL,
    "client_kind" VARCHAR(16) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "consumed_at" TIMESTAMP(3),

    CONSTRAINT "hook_pairings_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "hook_pairings_client_kind_check" CHECK ("client_kind" IN ('claude-code'))
);

-- CreateTable: the credential (`alyh_` bearer). Only the SHA-256 hex of the token is stored (D-12).
-- scopes is nullable TEXT[] as Prisma emits it; the CHECK makes it non-null, non-empty and within D-02.
CREATE TABLE public."hook_credentials" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "mcp_grant_id" TEXT NOT NULL,
    "pairing_id" TEXT NOT NULL,
    "oauth_client_id" TEXT NOT NULL,
    "oauth_client_name" VARCHAR(200) NOT NULL,
    "device_name" VARCHAR(64) NOT NULL,
    "client_kind" VARCHAR(16) NOT NULL,
    "scopes" TEXT[],
    "token_hash" CHAR(64) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "absolute_expires_at" TIMESTAMP(3) NOT NULL,
    "last_used_at" TIMESTAMP(3),
    "revoked_at" TIMESTAMP(3),
    "revoked_by" TEXT,
    "revoke_reason" VARCHAR(32),

    CONSTRAINT "hook_credentials_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "hook_credentials_scopes_check" CHECK (
      "scopes" IS NOT NULL AND cardinality("scopes") > 0
      AND "scopes" <@ ARRAY['memories:preferences:read', 'agent_runs:write']::text[]
    ),
    CONSTRAINT "hook_credentials_expiry_order_check" CHECK ("expires_at" <= "absolute_expires_at"),
    CONSTRAINT "hook_credentials_revoke_reason_check" CHECK (
      "revoke_reason" IS NULL OR "revoke_reason" IN ('user', 'user_deleted', 'grant_revoked', 'limit')
    ),
    CONSTRAINT "hook_credentials_client_kind_check" CHECK ("client_kind" IN ('claude-code'))
);

-- CreateIndex
CREATE UNIQUE INDEX "hook_pairings_code_hash_key" ON public."hook_pairings"("code_hash");

CREATE UNIQUE INDEX "hook_credentials_pairing_id_key" ON public."hook_credentials"("pairing_id");

CREATE UNIQUE INDEX "hook_credentials_token_hash_key" ON public."hook_credentials"("token_hash");

CREATE INDEX "hook_credentials_user_id_tenant_id_idx" ON public."hook_credentials"("user_id", "tenant_id");

CREATE INDEX "hook_credentials_mcp_grant_id_idx" ON public."hook_credentials"("mcp_grant_id");

-- AddForeignKey
ALTER TABLE public."hook_pairings" ADD CONSTRAINT "hook_pairings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES public."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE public."hook_pairings" ADD CONSTRAINT "hook_pairings_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES public."tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE public."hook_credentials" ADD CONSTRAINT "hook_credentials_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES public."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE public."hook_credentials" ADD CONSTRAINT "hook_credentials_revoked_by_fkey" FOREIGN KEY ("revoked_by") REFERENCES public."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE public."hook_credentials" ADD CONSTRAINT "hook_credentials_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES public."tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE public."hook_credentials" ADD CONSTRAINT "hook_credentials_pairing_id_fkey" FOREIGN KEY ("pairing_id") REFERENCES public."hook_pairings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- RLS with NO policy and no privilege for the PostgREST roles (D-25): the API connects as the table owner
-- and is unaffected; this only closes the PostgREST door.
ALTER TABLE public."hook_pairings" ENABLE ROW LEVEL SECURITY;

ALTER TABLE public."hook_credentials" ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.hook_pairings FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON TABLE public.hook_credentials FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;
