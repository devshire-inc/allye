import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { AppModule } from '../../../../app.module.js';
import {
  AuthzMatrixApp,
  AuthzSeed,
  CASE_ID_PATTERN,
  PrincipalDeps,
  ac11Violations,
  assertCasesExecuted,
  assertDisposableDatabase,
  applyProductionGlobals,
  cleanupAuthzSeed,
  compileMatrixModule,
  createAuthzMatrixApp,
  createRemovablePrincipal,
  describeDb,
  executedMatrixCaseIds,
  loadInventoryCoverageIds,
  matrixGlobalProviders,
  principalFor,
  registerMatrixCase,
  removeTeamMemberRow,
  removeTenantUserRow,
  resetMatrixCases,
  seedAuthzTenants,
  suspendUser,
  withEnv,
} from './authz-matrix.harness.js';

/**
 * ALY-95.4: the real-guard authorization matrix harness. The describe blocks without a database run everywhere
 * (parity with production registrations, env pinning, AC-11 guard logic); the DB smoke block is CI-ONLY
 * (describeDb: skipped locally without OAUTH_DATABASE_URL, a skipped run is not evidence).
 */

type ProviderLike = { provide?: unknown; useClass?: { name: string }; useExisting?: { name: string } };

function tokenName(token: unknown): string {
  if (token === APP_GUARD) return 'APP_GUARD';
  if (token === APP_INTERCEPTOR) return 'APP_INTERCEPTOR';
  if (token === APP_FILTER) return 'APP_FILTER';
  return String(token);
}

/** `APP_GUARD:McpDelegationGuard`-style signatures of the global providers, in registration order. */
function globalSignatures(providers: unknown[]): string[] {
  return (providers as ProviderLike[])
    .filter((p) => p && typeof p === 'object' && [APP_GUARD, APP_INTERCEPTOR, APP_FILTER].includes(p.provide as never))
    .map((p) => `${tokenName(p.provide)}:${p.useClass ? `class ${p.useClass.name}` : `existing ${p.useExisting?.name}`}`);
}

describe('authz matrix harness parity with production (D-04)', () => {
  it('registers the same APP_GUARD / APP_INTERCEPTOR / APP_FILTER providers as AppModule, in the same order', () => {
    const production = globalSignatures(Reflect.getMetadata('providers', AppModule) ?? []);
    expect(production.length).toBeGreaterThanOrEqual(6);
    expect(globalSignatures(matrixGlobalProviders())).toEqual(production);
  });

  it('applies the pipe, interceptor, filters and /api prefix that main.ts registers', () => {
    const calls: string[] = [];
    const name = (value: object) => value.constructor.name;
    applyProductionGlobals({
      set: () => calls.push('set'),
      use: () => calls.push('use'),
      useGlobalPipes: (...pipes: object[]) => calls.push(...pipes.map((p) => `pipe ${name(p)}`)),
      useGlobalInterceptors: (...items: object[]) => calls.push(...items.map((i) => `interceptor ${name(i)}`)),
      useGlobalFilters: (...items: object[]) => calls.push(...items.map((f) => `filter ${name(f)}`)),
      setGlobalPrefix: (prefix: string) => calls.push(`prefix ${prefix}`),
    });
    const main = readFileSync(join(__dirname, '../../../../main.ts'), 'utf8');
    const fromMain = [
      ...(main.match(/useGlobalPipes\(createValidationPipe\(\)\)/) ? ['pipe ValidationPipe'] : []),
      ...[...main.matchAll(/useGlobalInterceptors\(new (\w+)\(\)\)/g)].map((m) => `interceptor ${m[1]}`),
      ...[...main.matchAll(/useGlobalFilters\((.*)\);/g)].flatMap((m) =>
        [...m[1].matchAll(/new (\w+)\(\)/g)].map((f) => `filter ${f[1]}`),
      ),
      ...[...main.matchAll(/setGlobalPrefix\("(\w+)"/g)].map((m) => `prefix ${m[1]}`),
    ];
    expect(calls.filter((c) => c !== 'use' && c !== 'set')).toEqual(fromMain);
    expect(calls).toEqual(expect.arrayContaining(['use', 'set']));
    expect(main).toContain('applyRequestDefaults(app);');
  });

  it('never replaces the auth, permission, tenant or team guards', () => {
    const source = readFileSync(join(__dirname, 'authz-matrix.harness.ts'), 'utf8');
    expect(source).not.toMatch(/overrideGuard\s*\(/);
    expect(source).not.toMatch(/overrideProvider\(\s*(AuthGuard|PermissionsGuard|TenantSecurityGuard|TeamScopeGuard|JwtService|PatService)\b/);
  });

  it('resolves the module graph of the domain modules under test (no database connection, no init)', async () => {
    const before = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const moduleRef = await compileMatrixModule();
    expect(moduleRef).toBeDefined();
    expect(process.env.SUPABASE_SERVICE_ROLE_KEY).toBe(before);
    await moduleRef.close();
  });
});

describe('authz matrix harness helpers', () => {
  it('withEnv sets, unsets and restores variables even when the callback throws', async () => {
    process.env.AUTHZ_MATRIX_ENV_A = 'before';
    delete process.env.AUTHZ_MATRIX_ENV_B;
    await expect(
      withEnv({ AUTHZ_MATRIX_ENV_A: undefined, AUTHZ_MATRIX_ENV_B: 'enforce' }, () => {
        expect(process.env.AUTHZ_MATRIX_ENV_A).toBeUndefined();
        expect(process.env.AUTHZ_MATRIX_ENV_B).toBe('enforce');
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(process.env.AUTHZ_MATRIX_ENV_A).toBe('before');
    expect(process.env.AUTHZ_MATRIX_ENV_B).toBeUndefined();
    delete process.env.AUTHZ_MATRIX_ENV_A;
  });

  it('aborts unless the database is loopback and named *_oauth_test', () => {
    const check = (url: string | undefined, oauth: string | null = url ?? null) => () => assertDisposableDatabase(url, oauth);
    const ok = 'postgresql://u:p@127.0.0.1:5432/x_oauth_test';
    expect(check(ok)).not.toThrow();
    expect(check('postgresql://u:p@[::1]:5432/x_oauth_test?schema=public&connection_limit=2')).not.toThrow();
    expect(check('postgresql://u:p@db.example.com:5432/x_oauth_test')).toThrow(/refusing/);
    expect(check('postgresql://u:p@127.0.0.1:5432/production')).toThrow(/refusing/);
    expect(check('')).toThrow(/DATABASE_URL/);
    expect(check(ok, null)).toThrow(/OAUTH_DATABASE_URL/);
    expect(check(ok, 'postgresql://u:p@127.0.0.1:5432/y_oauth_test')).toThrow(/OAUTH_DATABASE_URL/);
  });

  it.each([
    ['host override', 'postgresql://u:p@127.0.0.1/x_oauth_test?host=db.remote.example'],
    ['hostaddr override', 'postgresql://u:p@127.0.0.1/x_oauth_test?hostaddr=10.0.0.5'],
    ['service override', 'postgresql://u:p@127.0.0.1/x_oauth_test?service=prod'],
    ['userinfo containing @', 'postgresql://u:p@evil.example@127.0.0.1/x_oauth_test'],
    ['extra path segment', 'postgresql://u:p@127.0.0.1/db_oauth_test/extra'],
  ])('refuses a URL with a %s', (_name, url) => {
    expect(() => assertDisposableDatabase(url, url)).toThrow(/refusing/);
  });

  it('accepts only <domain>:<METHOD> /api/... case ids and records them once', () => {
    resetMatrixCases();
    expect(CASE_ID_PATTERN.test('projects:GET /api/projects/:id')).toBe(true);
    expect(CASE_ID_PATTERN.test('projects:GET /projects/:id')).toBe(false);
    expect(CASE_ID_PATTERN.test('GET /api/projects')).toBe(false);
    expect(() => registerMatrixCase('bad id')).toThrow(/does not match/);
    registerMatrixCase('projects:GET /api/projects/:id');
    registerMatrixCase('projects:GET /api/projects/:id');
    expect(executedMatrixCaseIds()).toEqual(['projects:GET /api/projects/:id']);
    resetMatrixCases();
  });
});

describe('authz matrix AC-11 guard', () => {
  const a = 'projects:GET /api/projects';
  const b = 'projects:GET /api/projects/:id';

  it('outside CI only checks executed == declared', () => {
    expect(ac11Violations({ ci: false, executed: [], declared: [], inventory: null })).toEqual([]);
    expect(ac11Violations({ ci: false, executed: [a], declared: [a], inventory: null })).toEqual([]);
  });

  it('names a declared id that did not execute and an executed id that is not declared (any mode)', () => {
    expect(ac11Violations({ ci: false, executed: [a], declared: [a, b], inventory: null }).join()).toMatch(/did not execute: projects:GET \/api\/projects\/:id/);
    expect(ac11Violations({ ci: false, executed: [a, b], declared: [a], inventory: null }).join()).toMatch(/not declared: projects:GET \/api\/projects\/:id/);
  });

  it('under CI fails when zero cases ran', () => {
    expect(ac11Violations({ ci: true, executed: [], declared: [], inventory: [] }).join()).toMatch(/zero matrix cases/);
  });

  it('under CI fails when the inventory is missing', () => {
    expect(ac11Violations({ ci: true, executed: [a], declared: [a], inventory: null }).join()).toMatch(/inventory not found/);
  });

  it('under CI fails when a declared id is not an inventory coverageId, passes when all are', () => {
    expect(ac11Violations({ ci: true, executed: [a, b], declared: [a, b], inventory: [a, b, 'specs:GET /api/specs'] })).toEqual([]);
    expect(ac11Violations({ ci: true, executed: [a, b], declared: [a, b], inventory: [a] }).join()).toMatch(/not an inventory coverageId: projects:GET \/api\/projects\/:id/);
  });

  it('under CI fails on a malformed declared id', () => {
    const bad = 'projects:GET /projects/no-prefix';
    expect(ac11Violations({ ci: true, executed: [bad], declared: [bad], inventory: [bad] }).join()).toMatch(/do not match/);
  });

  it('accepts labelled domains such as bfla-projects', () => {
    expect(CASE_ID_PATTERN.test('bfla-projects:PATCH /api/projects/:id')).toBe(true);
  });

  describe('inventory reading and assertCasesExecuted', () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'authz-inventory-'));
      resetMatrixCases();
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
      resetMatrixCases();
    });

    it('is null while the inventory file does not exist', () => {
      expect(loadInventoryCoverageIds(join(dir, 'missing.json'))).toBeNull();
    });

    it('collects coverageId and coverageIds anywhere, ignores null and non-strings', () => {
      const path = join(dir, 'inventory.json');
      writeFileSync(path, JSON.stringify([{ coverageId: b }, { coverageId: null }, { routes: [{ coverageIds: [a, null, 3] }] }]));
      expect(loadInventoryCoverageIds(path)).toEqual([a, b]);
      writeFileSync(path, JSON.stringify([{ coverageId: null }]));
      expect(loadInventoryCoverageIds(path)).toEqual([]);
    });

    it('assertCasesExecuted passes locally with null coverage ids and throws under CI until the inventory names the ids', () => {
      const path = join(dir, 'inventory.json');
      writeFileSync(path, JSON.stringify([{ key: a, coverageId: null }]));
      registerMatrixCase(a);
      expect(() => assertCasesExecuted([a], { ci: false, inventoryPath: path })).not.toThrow();
      expect(() => assertCasesExecuted([a], { ci: true, inventoryPath: path })).toThrow(/not an inventory coverageId/);
      writeFileSync(path, JSON.stringify([{ key: a, coverageId: a }]));
      expect(() => assertCasesExecuted([a], { ci: true, inventoryPath: path })).not.toThrow();
    });
  });
});

describeDb('authz matrix harness smoke on PostgreSQL (CI-only)', () => {
  jest.setTimeout(120_000);
  let matrix: AuthzMatrixApp;
  let seed: AuthzSeed;
  let deps: PrincipalDeps;

  beforeAll(async () => {
    matrix = await createAuthzMatrixApp();
    deps = { prisma: matrix.prisma, jwt: matrix.jwt };
    seed = await seedAuthzTenants(matrix.prisma);
  });

  afterAll(async () => {
    try {
      await cleanupAuthzSeed(matrix?.prisma, seed);
    } finally {
      await matrix?.close();
    }
  });

  it('serves the real guards: no credential is a 401, an admin JWT and PAT are not', async () => {
    expect((await matrix.http().get('/api/projects')).status).toBe(401);
    for (const kind of ['jwt', 'pat'] as const) {
      const admin = await principalFor(deps, seed, 'A', 'T1', 'admin', kind);
      const res = await matrix.http().get('/api/projects').set(admin.headers);
      expect(res.status).toBe(200);
    }
    registerMatrixCase('projects:GET /api/projects');
  });

  it('refuses a credential minted before the tenant_users row or the user were removed; a removed team_members row keeps the credential valid', async () => {
    // Pinned from CI (run 40064571272): the guard refuses on tenant membership and user status. Losing only the
    // team_members row leaves an active tenant member with no team, so the credential still authenticates (200).
    const cases = [
      { remove: removeTenantUserRow, statuses: [401, 403] },
      { remove: removeTeamMemberRow, statuses: [200] },
      { remove: suspendUser, statuses: [401, 403] },
    ];
    for (const { remove, statuses } of cases) {
      const member = await createRemovablePrincipal(deps, seed, 'A', 'T1', 'member', 'jwt');
      expect((await matrix.http().get('/api/projects').set(member.headers)).status).toBe(200);
      await remove(matrix.prisma, member);
      const after = await matrix.http().get('/api/projects').set(member.headers);
      expect({ remove: remove.name, allowed: statuses.includes(after.status), status: after.status }).toEqual({
        remove: remove.name,
        allowed: true,
        status: after.status,
      });
    }
    expect(executedMatrixCaseIds().length).toBeGreaterThan(0);
  });
});
