import { randomBytes } from 'node:crypto';
import {
  AuthzMatrixApp,
  AuthzSeed,
  MatrixPrincipal,
  PrincipalDeps,
  PrincipalKind,
  assertCasesExecuted,
  cleanupAuthzSeed,
  createAuthzMatrixApp,
  describeDb,
  principalFor,
  registerMatrixCase,
  seedAuthzTenants,
  withEnv,
} from './authz-matrix.harness.js';

/**
 * AC-11 declaration (scanned statically by ALY-95.2): the case ids this file registers. Keep it one plain
 * string-literal array; the last test asserts executed == declared.
 */
const DECLARED_CASE_IDS: readonly string[] = [
  'team-header-memories:GET /api/memories',
  'team-header-embeddings:POST /api/embeddings/index/memories',
  'team-header-projects:POST /api/projects',
];
import { errorKeyOf } from './known-gaps.js';

/*
 * ALY-95.7 (AC-03, D-06, D-07): X-Team-Id / ?teamId naming a team the principal does not belong to. CI-ONLY: every
 * case needs the disposable loopback database (describeDb skips locally; a skipped run is not evidence). Expected
 * values are derived from the code, not observed: auth.guard.ts memberTeamIdOrAbsent (`req.headers['x-team-id'] ||
 * req.query.teamId`, header wins, falsy = absent, anything not in teamIds is "not a member"),
 * team-header.guard.ts isMemoryRoute, environments.ts getTeamHeaderMode (warn = warn, unset/empty/enforce,
 * any other value = enforce), mcp-delegation.guard.ts + mcp-request-boundary.ts readSingleHeader +
 * mcp-delegation.service.ts resolveGrant.
 *
 * Every seeded principal belongs to exactly ONE team, so "absent / ignored header" resolves to that team.
 * "own" = the principal's team; "same-tenant" = the other team of the principal's tenant; "other-tenant" = team
 * T1 of tenant B.
 *
 * Variants (the header unless noted):
 *   other-tenant team                     rejected (not a member)
 *   same-tenant non-member team           rejected
 *   member + non-member in ONE value      "own,same-tenant": one string, not a member id -> rejected
 *   duplicated header                     two header lines; Node joins them to "own, same-tenant" -> rejected
 *   array value                           ?teamId=a&teamId=b with no header (an array is never in teamIds) -> rejected
 *   ?teamId=<other-tenant team>           no header; query fallback -> rejected
 *   empty header                          "" is falsy -> absent (NOT rejected)
 *   whitespace header                     the HTTP parser strips surrounding whitespace -> "" -> absent (NOT rejected)
 *   ?teamId=                              empty query value is falsy -> absent (NOT rejected)
 *
 * (1) Memory routes, JWT and PAT, mode x variant. Rejected variants:
 *       enforce / unknown value (=enforce)  403 memories.team_header_rejected, nothing read or written
 *       warn                                the header is ignored: GET /api/memories answers 200 with the caller's own
 *                                           rows and no row of the named team; POST /api/embeddings/index/memories
 *                                           answers 201 {indexed:0} (it only touches the caller's own rows) and every
 *                                           seeded memory row is byte-identical afterwards (DB re-read).
 *     Not-rejected variants behave like the own team in every mode. POST /api/memories/save (the route that adds the
 *     TEAM_HEADER_IGNORED warning) needs a live embedding provider and is not driven here.
 *
 * (2) Non-memory write, POST /api/projects (JWT, PAT), every mode: the mode does not apply. A rejected variant answers
 *     403 TEAM_HEADER_REJECTED (auth.guard.ts, writesInNamedTeam) and no project is written in any team, so a write
 *     never lands in another team than the one it names.
 *
 * (3) MCP delegation (D-06), GET /api/memories and POST /api/projects (both on the delegation allowlist), every
 *     mode (the mode never reaches a delegated request). A named team outside the grant owner's teams, a
 *     duplicated, empty or whitespace header -> 403 MCP_FORBIDDEN (resolveGrant / readSingleHeader), no row written.
 *     The query variants carry no header: the MCP guard ignores ?teamId, the request runs in the owner's own team.
 *
 *   case id (domain:METHOD /api path)              principals
 *   memories:GET /api/memories                     jwt, pat, mcp
 *   embeddings:POST /api/embeddings/index/memories jwt, pat
 *   projects:POST /api/projects                    jwt, pat, mcp
 */


const MODES: Array<{ label: string; value: string | undefined; enforcing: boolean }> = [
  { label: 'unset', value: undefined, enforcing: true },
  { label: 'warn', value: 'warn', enforcing: false },
  { label: 'enforce', value: 'enforce', enforcing: true },
  { label: 'unknown (bogus, fails closed to enforce)', value: 'bogus', enforcing: true },
];

type HeaderValue = string | string[];

interface TeamIds {
  own: string;
  sameTenant: string;
  otherTenant: string;
}

interface Variant {
  name: string;
  /** Replaces x-team-id (undefined: the header is removed). */
  header: (ids: TeamIds) => HeaderValue | undefined;
  query: (ids: TeamIds) => string;
  /** The named team is not the caller's (memory routes: enforce 403, warn ignores). */
  rejected: boolean;
  /** MCP: the delegation guard refuses (header problems), otherwise the request runs in the owner's team. */
  mcpRefused: boolean;
}

const VARIANTS: Variant[] = [
  { name: 'other-tenant team', header: (t) => t.otherTenant, query: () => '', rejected: true, mcpRefused: true },
  { name: 'same-tenant non-member team', header: (t) => t.sameTenant, query: () => '', rejected: true, mcpRefused: true },
  { name: 'member + non-member in one value', header: (t) => `${t.own},${t.sameTenant}`, query: () => '', rejected: true, mcpRefused: true },
  { name: 'duplicated header', header: (t) => [t.own, t.sameTenant], query: () => '', rejected: true, mcpRefused: true },
  {
    name: 'array value (?teamId twice)',
    header: () => undefined,
    query: (t) => `teamId=${t.sameTenant}&teamId=${t.otherTenant}`,
    rejected: true,
    mcpRefused: false,
  },
  { name: '?teamId=<other-tenant team>', header: () => undefined, query: (t) => `teamId=${t.otherTenant}`, rejected: true, mcpRefused: false },
  { name: 'empty header', header: () => '', query: () => '', rejected: false, mcpRefused: true },
  { name: 'whitespace header', header: () => '   ', query: () => '', rejected: false, mcpRefused: true },
  { name: '?teamId= (empty)', header: () => undefined, query: () => 'teamId=', rejected: false, mcpRefused: false },
];

function tag(): string {
  return randomBytes(4).toString('hex');
}

function projectKey(): string {
  return `Z${randomBytes(4).toString('hex').toUpperCase().slice(0, 7)}`;
}

/** `error.message.code` of the global filter's body. */
function errorCode(res: { body: any }): unknown {
  return res.body?.error?.message?.code;
}

/** The response envelope echoes the request url (with its query string) as `path`: never a leak, so it is blanked. */
function textOf(res: { body: unknown }): string {
  return JSON.stringify(res.body ?? null).replace(/"path":"[^"]*"/g, '"path":""');
}

const PINNED_ENV = ['TEAM_HEADER_MODE', 'MEMORY_SCOPE_ENFORCEMENT', 'SUPABASE_SERVICE_ROLE_KEY'] as const;
const savedEnv: Partial<Record<(typeof PINNED_ENV)[number], string | undefined>> = {};

/** Defaults pinned for the whole file (D-07); each test overrides TEAM_HEADER_MODE through withEnv. */
function pinEnv(): void {
  for (const name of PINNED_ENV) savedEnv[name] = process.env[name];
  delete process.env.TEAM_HEADER_MODE;
  // The memory scope guard is not under test: off removes a second source of 403.
  process.env.MEMORY_SCOPE_ENFORCEMENT = 'off';
  process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'authz-matrix-placeholder-not-a-secret';
}

function restoreEnv(): void {
  for (const name of PINNED_ENV) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
}

describeDb('X-Team-Id matrix: JWT, PAT and MCP delegation (AC-03, CI-only)', () => {
  jest.setTimeout(300_000);
  let matrix: AuthzMatrixApp;
  let seed: AuthzSeed;
  let deps: PrincipalDeps;

  /** Titles of the seeded memories, searched in response bodies. */
  const marks = { own: '', team: '', sameTenant: '', otherTenant: '' };
  let memoryIds: string[] = [];

  function idsOf(principal: MatrixPrincipal): TeamIds {
    return {
      own: principal.teamId,
      sameTenant: principal.teamId === seed.A.teams.T1 ? seed.A.teams.T2 : seed.A.teams.T1,
      otherTenant: seed.B.teams.T1,
    };
  }

  function send(method: 'get' | 'post', path: string, principal: MatrixPrincipal, variant: Variant, body?: Record<string, unknown>) {
    const ids = idsOf(principal);
    const headers: Record<string, HeaderValue> = { ...principal.headers };
    const header = variant.header(ids);
    if (header === undefined) delete headers['x-team-id'];
    else headers['x-team-id'] = header;
    const query = variant.query(ids);
    const url = query ? `${path}${path.includes('?') ? '&' : '?'}${query}` : path;
    const agent = matrix.http();
    const req = method === 'get' ? agent.get(url) : agent.post(url);
    req.set(headers as Record<string, string>);
    return body === undefined ? req : req.send(body);
  }

  async function memorySnapshot(): Promise<unknown> {
    return matrix.prisma.memory.findMany({
      where: { id: { in: memoryIds } },
      orderBy: { id: 'asc' },
      select: { id: true, user_id: true, team_id: true, tenant_id: true, title: true, content: true, updated_at: true, embedded_at: true, archived_at: true },
    });
  }

  async function foreignProjectCount(ids: TeamIds): Promise<number> {
    return matrix.prisma.project.count({ where: { team_id: { in: [ids.sameTenant, ids.otherTenant] } } });
  }

  beforeAll(async () => {
    pinEnv();
    matrix = await createAuthzMatrixApp();
    deps = { prisma: matrix.prisma, jwt: matrix.jwt };
    seed = await seedAuthzTenants(matrix.prisma);

    const t = tag();
    marks.own = `th-own-${t}`;
    marks.team = `th-team-${t}`;
    marks.sameTenant = `th-same-tenant-${t}`;
    marks.otherTenant = `th-other-tenant-${t}`;
    const make = (userId: string, tenantId: string, teamId: string, scope: 'personal' | 'team', title: string) =>
      matrix.prisma.memory
        .create({ data: { user_id: userId, tenant_id: tenantId, team_id: teamId, scope, title, content: `${title} content` }, select: { id: true } })
        .then((row) => row.id);
    memoryIds = [
      // Principal A/T1 admin: a personal row and a team row of its own team T1 (include_team=true returns both).
      await make(seed.A.users['T1:admin'], seed.A.tenantId, seed.A.teams.T1, 'personal', marks.own),
      await make(seed.A.users['T1:admin'], seed.A.tenantId, seed.A.teams.T1, 'team', marks.team),
      // Rows of teams the principal does not belong to: same tenant (T2) and tenant B.
      await make(seed.A.users['T2:admin'], seed.A.tenantId, seed.A.teams.T2, 'team', marks.sameTenant),
      await make(seed.B.users['T1:admin'], seed.B.tenantId, seed.B.teams.T1, 'team', marks.otherTenant),
    ];
  });

  afterAll(async () => {
    try {
      await cleanupAuthzSeed(matrix?.prisma, seed);
    } finally {
      try {
        await matrix?.close();
      } finally {
        restoreEnv();
      }
    }
  });

  // -------------------------------------------------------------------------------------------------------
  describe('team-header-memories:GET /api/memories (JWT, PAT)', () => {
    const CASE = 'team-header-memories:GET /api/memories';
    const TABLE = (['jwt', 'pat'] as PrincipalKind[]).flatMap((kind) => MODES.map((mode) => [kind, mode.label, mode] as const));

    it.each(TABLE)('%s, TEAM_HEADER_MODE=%s', async (kind, _label, mode) => {
      const principal = await principalFor(deps, seed, 'A', 'T1', 'admin', kind);
      await withEnv({ TEAM_HEADER_MODE: mode.value }, async () => {
        const before = await memorySnapshot();
        for (const variant of VARIANTS) {
          const res = await send('get', '/api/memories?include_team=true', principal, variant);
          const at = [mode.label, kind, variant.name];
          if (variant.rejected && mode.enforcing) {
            expect([at, res.status]).toEqual([at, 403]);
            expect([at, errorKeyOf(res.body)]).toEqual([at, 'memories.team_header_rejected']);
          } else {
            // warn (header ignored) or a header that is not a team id at all: the caller's own team data.
            expect([at, res.status]).toEqual([at, 200]);
            const text = textOf(res);
            expect([at, text.includes(marks.own)]).toEqual([at, true]);
            expect([at, text.includes(marks.team)]).toEqual([at, true]);
          }
          const text = textOf(res);
          expect([at, text.includes(marks.sameTenant)]).toEqual([at, false]);
          expect([at, text.includes(marks.otherTenant)]).toEqual([at, false]);
        }
        expect(await memorySnapshot()).toEqual(before);
      });
      registerMatrixCase(CASE);
    });
  });

  // -------------------------------------------------------------------------------------------------------
  describe('team-header-embeddings:POST /api/embeddings/index/memories (JWT, PAT)', () => {
    const CASE = 'team-header-embeddings:POST /api/embeddings/index/memories';
    const TABLE = (['jwt', 'pat'] as PrincipalKind[]).flatMap((kind) => MODES.map((mode) => [kind, mode.label, mode] as const));

    // A/T2 member owns no memory row, so an accepted call indexes nothing; the seeded rows must stay as they are.
    it.each(TABLE)('%s, TEAM_HEADER_MODE=%s', async (kind, _label, mode) => {
      const principal = await principalFor(deps, seed, 'A', 'T2', 'member', kind);
      await withEnv({ TEAM_HEADER_MODE: mode.value }, async () => {
        const before = await memorySnapshot();
        for (const variant of VARIANTS) {
          const res = await send('post', '/api/embeddings/index/memories', principal, variant);
          const at = [mode.label, kind, variant.name];
          if (variant.rejected && mode.enforcing) {
            expect([at, res.status]).toEqual([at, 403]);
            expect([at, errorKeyOf(res.body)]).toEqual([at, 'memories.team_header_rejected']);
          } else {
            expect([at, res.status]).toEqual([at, 201]);
            expect([at, /"indexed":\s*0/.test(textOf(res))]).toEqual([at, true]);
          }
          expect([at, await memorySnapshot()]).toEqual([at, before]);
        }
      });
      registerMatrixCase(CASE);
    });
  });

  // -------------------------------------------------------------------------------------------------------
  describe('team-header-projects:POST /api/projects (JWT, PAT): a write that names a foreign team is refused', () => {
    const CASE = 'team-header-projects:POST /api/projects';
    const TABLE = (['jwt', 'pat'] as PrincipalKind[]).flatMap((kind) => MODES.map((mode) => [kind, mode.label, mode] as const));

    it.each(TABLE)('%s, TEAM_HEADER_MODE=%s', async (kind, _label, mode) => {
      const principal = await principalFor(deps, seed, 'A', 'T1', 'admin', kind);
      const ids = idsOf(principal);
      await withEnv({ TEAM_HEADER_MODE: mode.value }, async () => {
        for (const variant of VARIANTS) {
          const at = [mode.label, kind, variant.name];
          const foreignBefore = await foreignProjectCount(ids);
          const name = `th ${tag()}`;
          const res = await send('post', '/api/projects', principal, variant, { name, key: projectKey() });
          if (variant.rejected) {
            // In every mode: the mode applies to memory routes only.
            expect([at, res.status]).toEqual([at, 403]);
            expect([at, errorCode(res)]).toEqual([at, 'TEAM_HEADER_REJECTED']);
          } else {
            expect([at, res.status]).toEqual([at, 201]);
          }
          const rows = await matrix.prisma.project.findMany({ where: { name }, select: { team_id: true } });
          expect([at, rows]).toEqual([at, variant.rejected ? [] : [{ team_id: ids.own }]]);
          const text = textOf(res);
          expect([at, text.includes(ids.sameTenant) || text.includes(ids.otherTenant)]).toEqual([at, false]);
          expect([at, await foreignProjectCount(ids)]).toEqual([at, foreignBefore]);
        }
      });
      registerMatrixCase(CASE);
    });
  });

  // -------------------------------------------------------------------------------------------------------
  describe('MCP delegation (D-06): GET /api/memories and POST /api/projects', () => {
    const TABLE = MODES.map((mode) => [mode.label, mode] as const);

    it.each(TABLE)('team-header-memories:GET /api/memories, TEAM_HEADER_MODE=%s', async (_label, mode) => {
      const principal = await principalFor(deps, seed, 'A', 'T1', 'admin', 'mcp');
      await withEnv({ TEAM_HEADER_MODE: mode.value }, async () => {
        const before = await memorySnapshot();
        for (const variant of VARIANTS) {
          const res = await send('get', '/api/memories?include_team=true', principal, variant);
          const at = [mode.label, 'mcp', variant.name];
          const text = textOf(res);
          if (variant.mcpRefused) {
            expect([at, res.status]).toEqual([at, 403]);
            expect([at, errorCode(res)]).toEqual([at, 'MCP_FORBIDDEN']);
            expect([at, text.includes(marks.own)]).toEqual([at, false]);
          } else {
            // No team header at all: ?teamId is not read by the delegation guard, the owner's own team answers.
            expect([at, res.status]).toEqual([at, 200]);
            expect([at, text.includes(marks.own)]).toEqual([at, true]);
          }
          expect([at, text.includes(marks.sameTenant)]).toEqual([at, false]);
          expect([at, text.includes(marks.otherTenant)]).toEqual([at, false]);
        }
        expect(await memorySnapshot()).toEqual(before);
      });
      registerMatrixCase('team-header-memories:GET /api/memories');
    });

    it.each(TABLE)('team-header-projects:POST /api/projects, TEAM_HEADER_MODE=%s', async (_label, mode) => {
      const principal = await principalFor(deps, seed, 'A', 'T1', 'admin', 'mcp');
      const ids = idsOf(principal);
      await withEnv({ TEAM_HEADER_MODE: mode.value }, async () => {
        for (const variant of VARIANTS) {
          const at = [mode.label, 'mcp', variant.name];
          const foreignBefore = await foreignProjectCount(ids);
          const name = `th mcp ${tag()}`;
          const res = await send('post', '/api/projects', principal, variant, { name, key: projectKey() });
          const row = await matrix.prisma.project.findFirst({ where: { tenant_id: seed.A.tenantId, name }, select: { team_id: true } });
          if (variant.mcpRefused) {
            expect([at, res.status]).toEqual([at, 403]);
            expect([at, errorCode(res)]).toEqual([at, 'MCP_FORBIDDEN']);
            expect([at, row]).toEqual([at, null]);
          } else {
            expect([at, res.status]).toEqual([at, 201]);
            expect([at, row?.team_id]).toEqual([at, ids.own]);
          }
          expect([at, await foreignProjectCount(ids)]).toEqual([at, foreignBefore]);
        }
      });
      registerMatrixCase('team-header-projects:POST /api/projects');
    });
  });

  it('AC-11: executed case ids equal the declared case ids', () => {
    assertCasesExecuted(DECLARED_CASE_IDS);
  });
});
