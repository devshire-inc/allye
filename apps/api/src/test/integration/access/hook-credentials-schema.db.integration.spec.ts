import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Client } from 'pg';
import { describeDb } from '../modules/projects/projects-db.harness.js';

/**
 * ALY-193.1 (D-12, D-17, D-25, NFR-03): schema of hook_pairings / hook_credentials.
 * The first block reads the migration folder only (runs everywhere). The describeDb block needs the
 * disposable CI database (`prisma db push` schema, which has no CHECK): the helper applies the CHECKs,
 * RLS and revokes parsed from 00_schema.sql, then every CHECK is probed in its own rolled-back transaction.
 * ALY-351 (D-01, D-10): the helper ends both client kind rules at the wide, validated ones of 202612291800_hook_client_kinds.
 */

interface ApplyResult {
  present: boolean;
  changed: number;
  steps: string[];
  error?: string;
}

interface HookCredentialsApplyModule {
  MIGRATION: string;
  migrationFiles(): { schema: string; verify: string; down: string; readme: string };
  parseSchema(text: string): {
    checks: Array<{ table: string; name: string; sql: string }>;
    rls: string[];
    tables: string[];
    indexes: string[];
    foreignKeys: string[];
    revoke: string | null;
  };
  applyHookCredentials(): Promise<ApplyResult>;
  applyInTransaction(client: Client): Promise<ApplyResult>;
  verifyHookCredentials(): Promise<string | null>;
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const helper = require('./hook-credentials-apply.cjs') as HookCredentialsApplyModule;

const EXPECTED_CHECKS: Record<string, string> = {
  hook_pairings_client_kind_check: 'hook_pairings',
  hook_credentials_scopes_check: 'hook_credentials',
  hook_credentials_expiry_order_check: 'hook_credentials',
  hook_credentials_revoke_reason_check: 'hook_credentials',
  hook_credentials_client_kind_check: 'hook_credentials',
};
const TABLES = ['hook_pairings', 'hook_credentials'];

const files = helper.migrationFiles();
const folder = path.dirname(files.schema);
const read = (file: string): string => fs.readFileSync(file, 'utf8');

describe('hook credentials migration folder (no database)', () => {
  it('holds exactly 00_schema.sql, down.sql, verify.sql and README.md (pre only, no post file)', () => {
    const entries = fs.readdirSync(folder).sort();
    expect(entries).toEqual(['00_schema.sql', 'README.md', 'down.sql', 'verify.sql']);
    expect(entries.filter((name) => name.endsWith('.post.sql'))).toEqual([]);
  });

  it('declares exactly the five named CHECKs, on their tables', () => {
    const parsed = helper.parseSchema(read(files.schema));
    const declared = Object.fromEntries(parsed.checks.map((check) => [check.name, check.table]));
    expect(declared).toEqual(EXPECTED_CHECKS);
    const inFile = [...read(files.schema).matchAll(/CONSTRAINT "(\w+)" CHECK/g)].map((m) => m[1]).sort();
    expect(inFile).toEqual(Object.keys(EXPECTED_CHECKS).sort());
  });

  it('creates both tables, enables RLS on both and revokes anon/authenticated (pg_roles guarded)', () => {
    const parsed = helper.parseSchema(read(files.schema));
    expect(parsed.tables.sort()).toEqual([...TABLES].sort());
    expect(parsed.rls.sort()).toEqual([...TABLES].sort());
    expect(parsed.revoke).toMatch(/pg_roles/);
    expect(parsed.revoke).toMatch(/'anon', 'authenticated'/);
    for (const table of TABLES) expect(parsed.revoke).toContain(`public.${table}`);
    expect(parsed.indexes.sort()).toEqual(
      [
        'hook_credentials_mcp_grant_id_idx',
        'hook_credentials_pairing_id_key',
        'hook_credentials_token_hash_key',
        'hook_credentials_user_id_tenant_id_idx',
        'hook_pairings_code_hash_key',
      ].sort(),
    );
    expect(parsed.foreignKeys.sort()).toEqual(
      [
        'hook_credentials_pairing_id_fkey',
        'hook_credentials_revoked_by_fkey',
        'hook_credentials_tenant_id_fkey',
        'hook_credentials_user_id_fkey',
        'hook_pairings_tenant_id_fkey',
        'hook_pairings_user_id_fkey',
      ].sort(),
    );
    expect(read(files.schema)).not.toMatch(/mcp_grant_id[^\n]*REFERENCES/);
    expect(read(files.schema)).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/im);
  });

  it('verify.sql names every CHECK and checks RLS, policies and grants on both tables', () => {
    const verify = read(files.verify);
    for (const name of Object.keys(EXPECTED_CHECKS)) expect(verify).toContain(`'${name}'`);
    expect(verify).toMatch(/contype = 'c'/);
    expect(verify).toMatch(/convalidated/);
    expect(verify).toMatch(/relrowsecurity/);
    expect(verify).toMatch(/pg_policies/);
    expect(verify).toMatch(/has_table_privilege/);
    expect(verify).toMatch(/has_any_column_privilege/);
    expect(verify).toMatch(/'anon', 'authenticated'/);
    for (const table of TABLES) expect(verify).toContain(`'${table}'`);
    expect(verify).toMatch(/RAISE EXCEPTION/);
  });

  it('down.sql drops the credentials before the pairings', () => {
    const down = read(files.down);
    const credentials = down.indexOf('DROP TABLE IF EXISTS public."hook_credentials"');
    const pairings = down.indexOf('DROP TABLE IF EXISTS public."hook_pairings"');
    expect(credentials).toBeGreaterThanOrEqual(0);
    expect(pairings).toBeGreaterThan(credentials);
  });
});

describeDb('hook credentials schema (real database, CI-only)', () => {
  let client: Client;

  beforeAll(async () => {
    const result = await helper.applyHookCredentials();
    if (!result.present) throw new Error(`hook credentials objects could not be applied: ${result.error ?? 'unknown error'}`);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { testDatabaseUrl } = require('../../../../scripts/oauth-v2/fixtures.cjs');
    client = new Client({ connectionString: testDatabaseUrl() });
    await client.connect();
  }, 180_000);

  afterAll(async () => {
    await client?.end().catch(() => undefined);
  });

  /** Runs `fn` in a transaction that is always rolled back (seeds included). */
  async function inRolledBackTx(fn: (seed: { userId: string; tenantId: string }) => Promise<void>): Promise<void> {
    await client.query('BEGIN');
    try {
      const run = randomUUID();
      const userId = `hook-schema-user-${run}`;
      const tenantId = `hook-schema-tenant-${run}`;
      const planId = `hook-schema-plan-${run}`;
      await client.query(`INSERT INTO users(id,email,name,type) VALUES($1,$2,'Hook Schema','enterprise')`, [
        userId,
        `hook-schema-${run}@example.invalid`,
      ]);
      await client.query(`INSERT INTO bko_plans(id,name,type) VALUES($1,$2,'free')`, [planId, `hook schema plan ${run}`]);
      await client.query(`INSERT INTO tenants(id,user_id,name,type,plan_id) VALUES($1,$2,'Hook Schema','enterprise',$3)`, [
        tenantId,
        userId,
        planId,
      ]);
      await fn({ userId, tenantId });
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
    }
  }

  const hex64 = (): string => (randomUUID() + randomUUID()).replace(/-/g, '').slice(0, 64);

  async function insertPairing(seed: { userId: string; tenantId: string }, clientKind = 'claude-code'): Promise<string> {
    const id = randomUUID();
    await client.query(
      `INSERT INTO hook_pairings(id,code_hash,challenge,user_id,tenant_id,mcp_grant_id,oauth_client_id,oauth_client_name,
         device_name,client_kind,created_at,expires_at)
       VALUES($1,$2,$3,$4,$5,$6,'client-1','Claude Code','laptop',$7,$8,$9)`,
      [id, hex64(), hex64(), seed.userId, seed.tenantId, randomUUID(), clientKind, new Date('2026-10-01T00:00:00Z'), new Date('2026-10-01T00:05:00Z')],
    );
    return id;
  }

  async function insertCredential(
    seed: { userId: string; tenantId: string },
    overrides: { scopes?: string[] | null; expiresAt?: Date; absoluteExpiresAt?: Date; revokeReason?: string | null; clientKind?: string } = {},
  ): Promise<void> {
    const pairingId = await insertPairing(seed);
    await client.query(
      `INSERT INTO hook_credentials(id,user_id,tenant_id,mcp_grant_id,pairing_id,oauth_client_id,oauth_client_name,device_name,
         client_kind,scopes,token_hash,created_at,expires_at,absolute_expires_at,revoked_at,revoke_reason)
       VALUES($1,$2,$3,$4,$5,'client-1','Claude Code','laptop',$6,$7::text[],$8,$9,$10,$11,$12,$13)`,
      [
        randomUUID(),
        seed.userId,
        seed.tenantId,
        randomUUID(),
        pairingId,
        overrides.clientKind ?? 'claude-code',
        overrides.scopes === undefined ? ['memories:preferences:read', 'agent_runs:write'] : overrides.scopes,
        hex64(),
        new Date('2026-10-01T00:00:00Z'),
        overrides.expiresAt ?? new Date('2026-10-31T00:00:00Z'),
        overrides.absoluteExpiresAt ?? new Date('2026-12-30T00:00:00Z'),
        overrides.revokeReason ? new Date('2026-10-02T00:00:00Z') : null,
        overrides.revokeReason ?? null,
      ],
    );
  }

  async function expectCheckViolation(constraint: string, fn: () => Promise<void>): Promise<void> {
    await expect(fn()).rejects.toMatchObject({ code: '23514', constraint });
  }

  it('applies the CHECKs, RLS and revokes; a second apply changes nothing; verify.sql passes', async () => {
    const second = await helper.applyHookCredentials();
    expect(second).toMatchObject({ present: true, changed: 0 });
    await expect(helper.verifyHookCredentials()).resolves.toBeNull();
  });

  it.each([
    ['NULL', null],
    ['empty', []],
    ['an unknown scope', ['admin']],
    ['a NULL element', ['memories:preferences:read', null as unknown as string]],
  ])('rejects scopes that are %s', async (_label, scopes) => {
    await inRolledBackTx(async (seed) => {
      await expectCheckViolation('hook_credentials_scopes_check', () => insertCredential(seed, { scopes }));
    });
  });

  it.each([
    ['one scope', ['memories:preferences:read']],
    ['both scopes', ['memories:preferences:read', 'agent_runs:write']],
  ])('accepts %s', async (_label, scopes) => {
    await inRolledBackTx(async (seed) => {
      await expect(insertCredential(seed, { scopes })).resolves.toBeUndefined();
    });
  });

  it('rejects expires_at after absolute_expires_at and accepts them equal', async () => {
    await inRolledBackTx(async (seed) => {
      await expectCheckViolation('hook_credentials_expiry_order_check', () =>
        insertCredential(seed, { expiresAt: new Date('2027-01-02T00:00:00Z'), absoluteExpiresAt: new Date('2027-01-01T00:00:00Z') }),
      );
    });
    await inRolledBackTx(async (seed) => {
      const at = new Date('2027-01-01T00:00:00Z');
      await expect(insertCredential(seed, { expiresAt: at, absoluteExpiresAt: at })).resolves.toBeUndefined();
    });
  });

  it('rejects an unknown revoke_reason', async () => {
    await inRolledBackTx(async (seed) => {
      await expectCheckViolation('hook_credentials_revoke_reason_check', () => insertCredential(seed, { revokeReason: 'other' }));
    });
  });

  it.each([null, 'user', 'user_deleted', 'grant_revoked', 'limit'])('accepts revoke_reason %p', async (revokeReason) => {
    await inRolledBackTx(async (seed) => {
      await expect(insertCredential(seed, { revokeReason })).resolves.toBeUndefined();
    });
  });

  it.each(['cursor', 'pi', 'omp', 'Codex'])('rejects client_kind %s on both tables (BR-01)', async (kind) => {
    await inRolledBackTx(async (seed) => {
      await expectCheckViolation('hook_pairings_client_kind_check', () => insertPairing(seed, kind).then(() => undefined));
    });
    await inRolledBackTx(async (seed) => {
      await expectCheckViolation('hook_credentials_client_kind_check', () => insertCredential(seed, { clientKind: kind }));
    });
  });

  it.each(['claude-code', 'codex', 'opencode'])('accepts client_kind %s on both tables (D-01)', async (kind) => {
    await inRolledBackTx(async (seed) => {
      await expect(insertPairing(seed, kind)).resolves.toEqual(expect.any(String));
      await expect(insertCredential(seed, { clientKind: kind })).resolves.toBeUndefined();
    });
  });

  describe('the helper decides by the text of the client kind rules (ALY-351)', () => {
    const KIND_CHECKS = ['hook_credentials_client_kind_check', 'hook_pairings_client_kind_check'];
    const WIDE = `CHECK (((client_kind)::text = ANY ((ARRAY['claude-code'::character varying, 'codex'::character varying, 'opencode'::character varying])::text[])))`;

    /** Both rules replaced by `check` (null: no rule) in a transaction that is always rolled back. */
    async function startingFrom(check: string | null, fn: () => Promise<void>): Promise<void> {
      await client.query('BEGIN');
      try {
        // The lock order of the pairing exchange and the migration, so parallel workers on one database cannot deadlock.
        await client.query('LOCK TABLE public.hook_pairings, public.hook_credentials IN ACCESS EXCLUSIVE MODE');
        for (const name of KIND_CHECKS) {
          await client.query(`ALTER TABLE public."${EXPECTED_CHECKS[name]}" DROP CONSTRAINT "${name}"`);
          if (check) await client.query(`ALTER TABLE public."${EXPECTED_CHECKS[name]}" ADD CONSTRAINT "${name}" ${check}`);
        }
        await fn();
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
      }
    }

    it.each([
      ['no rule', null, 2],
      ['the narrow rule', `CHECK ("client_kind" IN ('claude-code'))`, 2],
      ['the narrow rule, not validated', `CHECK ("client_kind" IN ('claude-code')) NOT VALID`, 2],
      ['the wide rule, not validated', `CHECK ("client_kind" IN ('claude-code', 'codex', 'opencode')) NOT VALID`, 2],
      ['the wide rule', `CHECK ("client_kind" IN ('claude-code', 'codex', 'opencode'))`, 0],
    ])('from %s it ends at the validated wide rule, and a second apply changes nothing', async (_label, check, changed) => {
      await startingFrom(check, async () => {
        await expect(helper.applyInTransaction(client)).resolves.toMatchObject({ present: true, changed });
        const { rows } = await client.query(
          `SELECT conname, convalidated, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = ANY($1) ORDER BY conname`,
          [KIND_CHECKS],
        );
        expect(rows).toEqual(KIND_CHECKS.map((conname) => ({ conname, convalidated: true, def: WIDE })));
        await expect(helper.applyInTransaction(client)).resolves.toMatchObject({ present: true, changed: 0 });
      });
    });

    it('refuses a rule it does not know', async () => {
      await startingFrom(`CHECK ("client_kind" IN ('claude-code', 'codex', 'opencode', 'pi'))`, async () => {
        await expect(helper.applyInTransaction(client)).rejects.toThrow(/unexpected rule hook_\w+_client_kind_check/);
      });
    });
  });

  async function verifyFailsAfter(mutation: string, message: RegExp): Promise<void> {
    await client.query('BEGIN');
    try {
      await client.query(mutation);
      await expect(client.query(read(files.verify))).rejects.toThrow(message);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
    }
  }

  it.each(Object.entries(EXPECTED_CHECKS))('verify.sql raises when %s is missing', async (name, table) => {
    await verifyFailsAfter(
      `ALTER TABLE public."${table}" DROP CONSTRAINT "${name}"`,
      new RegExp(`hook_credentials verify: missing or not validated CHECK constraints: ${name}$`),
    );
  });

  it.each(TABLES)('verify.sql raises when row level security is off on %s', async (table) => {
    await verifyFailsAfter(
      `ALTER TABLE public."${table}" DISABLE ROW LEVEL SECURITY`,
      new RegExp(`hook_credentials verify: row level security is not enabled on: ${table}$`),
    );
  });

  it('verify.sql raises while anon/authenticated hold privileges and passes after the REVOKE block of 00_schema.sql', async () => {
    const revoke = helper.parseSchema(read(files.schema)).revoke;
    if (!revoke) throw new Error('00_schema.sql has no REVOKE block');
    await client.query('BEGIN');
    try {
      // CREATE ROLE is cluster-wide but transactional: the ROLLBACK below removes roles created here.
      const { rows } = await client.query<{ rolname: string }>(
        `SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated')`,
      );
      const present = new Set(rows.map((r) => r.rolname));
      for (const role of ['anon', 'authenticated']) if (!present.has(role)) await client.query(`CREATE ROLE ${role} NOLOGIN`);
      await client.query('GRANT SELECT, INSERT ON public.hook_pairings, public.hook_credentials TO anon, authenticated');
      await client.query('GRANT SELECT (id) ON public.hook_credentials TO anon');
      await client.query('SAVEPOINT after_grant'); // a RAISE aborts the transaction; keep the grants, drop the abort
      await expect(client.query(read(files.verify))).rejects.toThrow(
        /hook_credentials verify: PostgREST roles still hold privileges: .*anon on hook_pairings/,
      );
      await client.query('ROLLBACK TO SAVEPOINT after_grant');
      // column-level grant alone (has_any_column_privilege branch)
      await client.query('REVOKE SELECT, INSERT ON public.hook_pairings, public.hook_credentials FROM anon, authenticated');
      await client.query('GRANT SELECT (id) ON public.hook_credentials TO anon');
      await client.query('SAVEPOINT after_column_grant');
      await expect(client.query(read(files.verify))).rejects.toThrow(
        /hook_credentials verify: PostgREST roles still hold privileges: anon on hook_credentials$/,
      );
      await client.query('ROLLBACK TO SAVEPOINT after_column_grant');
      await client.query('GRANT SELECT, INSERT ON public.hook_pairings, public.hook_credentials TO anon, authenticated');
      await client.query(revoke);
      await expect(client.query(read(files.verify))).resolves.toBeDefined();
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
    }
  });
});
