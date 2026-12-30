import { randomBytes } from 'node:crypto';
import { ClientModule, ModuleAction } from '@prisma/client';
import { isMcpDelegationRouteAllowed } from '../../../../access/permissions/mcp-delegation-routes.js';
import {
  AuthzMatrixApp,
  AuthzSeed,
  MatrixPrincipal,
  PrincipalDeps,
  PrincipalKind,
  assertCasesExecuted,
  cleanupAuthzSeed,
  clearAllUserContext,
  createAuthzMatrixApp,
  createRemovablePrincipal,
  describeDb,
  principalFor,
  registerMatrixCase,
  removeTeamMemberRow,
  removeTenantUserRow,
  seedAuthzTenants,
  suspendUser,
  withEnv,
} from './authz-matrix.harness.js';

/**
 * AC-11 declaration (scanned statically by ALY-95.2): the case ids this file registers. Keep it one plain
 * string-literal array; the last test asserts executed == declared.
 */
const DECLARED_CASE_IDS: readonly string[] = [
  'bfla-projects:POST /api/projects',
  'bfla-projects:PATCH /api/projects/:id',
  'bfla-epics:POST /api/epics',
  'bfla-epics:PATCH /api/epics/:id',
  'bfla-specs:POST /api/specs',
  'bfla-specs:PATCH /api/specs/:id',
  'bfla-tasks:POST /api/tasks',
  'bfla-tasks:PATCH /api/tasks/:id',
  'bfla-tasks:DELETE /api/tasks/:id/dependencies/:dependsOnTaskId',
  'bfla-teams:PATCH /api/teams/:id',
  'bfla-access-groups:PATCH /api/access-groups/:id',
];

/*
 * ALY-95.6 (AC-02, BR-03): role/verb (BFLA) and removed-member matrix. CI-ONLY: every case needs the disposable
 * loopback database (describeDb skips locally; a skipped run is not evidence). Expected statuses below are derived
 * from the code (permissions.guard.ts:40-70, auth.guard.ts:291-375, identity-context.ts, mcp-delegation.service.ts,
 * project-access.service.ts), not observed locally.
 *
 * Seed: tenant A, team T1. "member" = access group with `select` only on every module; "admin" = every action.
 * Fixtures (project, epic, spec, task x2) are created through the API as the T1 admin.
 *
 * (1) Select-only member, mutating verb, route with a permission requirement. Expected for every route below:
 *     JWT / PAT -> 403 MISSING_PERMISSION; MCP (only routes on the delegation allowlist) -> 403 MCP_FORBIDDEN.
 *     No route here is "hidden by policy": the member belongs to the object's team, so there is no 404 in this part.
 *     The DB snapshot (fields or row count) is re-read and must equal the one taken before the call.
 *     Positive control: the T1 admin (JWT, PAT and, on allowlisted routes, MCP) gets the success status and the
 *     snapshot CHANGES.
 *
 *   case id (domain:METHOD /api path)                          permission              control
 *   projects:POST   /api/projects                              projects:insert         201
 *   projects:PATCH  /api/projects/:id                          projects:update         200
 *   epics:POST      /api/epics                                 projects:insert         201
 *   epics:PATCH     /api/epics/:id                             projects:update         200
 *   specs:POST      /api/specs                                 projects:insert         201
 *   specs:PATCH     /api/specs/:id                             projects:update         200
 *   tasks:POST      /api/tasks                                 projects:insert         201
 *   tasks:PATCH     /api/tasks/:id                             projects:update         200
 *   tasks:DELETE    /api/tasks/:id/dependencies/:dependsOnTaskId  projects:update      200 (dependency row removed)
 *   teams:PATCH     /api/teams/:id                             access_management:insert 200 (JWT, PAT only)
 *   access-groups:PATCH /api/access-groups/:id                 access_management:insert 200 (JWT only: password check since
 *                                                             ALY-300, and no token scope opens it: a PAT gets 403, admin included)
 *   kb, skills, api-catalog, comments: not in this file (kb and skills authorize by policy, api-catalog needs a
 *   catalog fixture, comments use a custom permission decorator); BOLA/other matrices and the inventory account for them.
 *
 * (2) Removed principals, route projects:PATCH /api/projects/:id. The principal is a fresh member of team T1 moved
 *     to a group with projects select+update (no manage), so before the removal the call succeeds (control, 200).
 *     JWT, PAT and MCP grant are minted BEFORE the removal; afterwards the same call must give exactly:
 *
 *   removal                      JWT  PAT  MCP   why
 *   tenant_users row deleted     401  401  403   loadIdentityContext membership_inactive; MCP_FORBIDDEN (no membership)
 *   user suspended               401  401  401   USER_INACTIVE; MCP_GRANT_INVALID
 *   team_members row deleted     404  404  403   PROJECT_NOT_FOUND (not a member, no manage); MCP_FORBIDDEN (X-Team-Id outside teams)
 *   The project row (name, description) is re-read after each refused call and must equal the control's value.
 *   The MCP grant case is included: seedMcpGrant/mintMcpServiceBearer make it cheap on an allowlisted route.
 *
 * (3) Fail-closed permission lookup, route projects:PATCH /api/projects/:id: the PermissionsGuard lookup
 *     (prisma.accessGroupPermission.findMany) is made to reject with a jest spy; JWT and PAT -> 503, MCP -> 503
 *     MCP_AUTH_UNAVAILABLE; the row is unchanged; once the spy is restored the same call succeeds (200).
 *     The AuthGuard identity reads use prisma.user, so only the permission lookup is affected.
 */

type Verb = 'post' | 'patch' | 'delete';

interface Fixtures {
  projectId: string;
  epicId: string;
  specId: string;
  taskId: string;
  dependencyTaskId: string;
  teamId: string;
  groupId: string;
  /** Group with projects select+update (no manage), used by the removed-principal cases. */
  updateGroupId: string;
}

interface BflaCase {
  /** Case id registered for AC-11. */
  id: string;
  verb: Verb;
  /** Registered route template, as the MCP allowlist spells it. */
  route: string;
  url: () => string;
  body: (tag: string) => Record<string, unknown> | undefined;
  snapshot: () => Promise<unknown>;
  success: number;
  /** @RequireSudo route: a PAT is refused by AuthGuard before any permission is looked at. */
  sudo?: boolean;
  prepare?: () => Promise<void>;
}


function tag(): string {
  return randomBytes(4).toString('hex');
}

function projectKey(): string {
  return `Z${randomBytes(4).toString('hex').toUpperCase().slice(0, 7)}`;
}

function send(matrix: AuthzMatrixApp, verb: Verb, url: string, headers: Record<string, string>, body?: Record<string, unknown>) {
  const agent = matrix.http();
  const req = verb === 'post' ? agent.post(url) : verb === 'patch' ? agent.patch(url) : agent.delete(url);
  req.set(headers);
  return body === undefined ? req : req.send(body);
}

/** The id inside the response envelope, however many `data` levels it has. */
function idOf(body: any): string {
  let node = body;
  for (let depth = 0; depth < 4 && node && typeof node === 'object'; depth += 1) {
    if (typeof node.id === 'string') return node.id;
    node = node.data;
  }
  throw new Error(`authz-matrix bfla: no id in response ${JSON.stringify(body).slice(0, 200)}`);
}

/** `error.message.code` of the global filter's body. */
function errorCode(res: { body: any }): unknown {
  return res.body?.error?.message?.code;
}

describeDb('BFLA matrix: role/verb and removed members (AC-02, CI-only)', () => {
  jest.setTimeout(300_000);
  let matrix: AuthzMatrixApp;
  let seed: AuthzSeed;
  let deps: PrincipalDeps;
  let f: Fixtures;
  let cases: BflaCase[];

  async function createAs(admin: MatrixPrincipal, url: string, body: Record<string, unknown>): Promise<string> {
    const res = await send(matrix, 'post', url, admin.headers, body);
    if (res.status !== 201) throw new Error(`authz-matrix bfla: fixture ${url} answered ${res.status}`);
    return idOf(res.body);
  }

  function buildCases(): BflaCase[] {
    const prisma = matrix.prisma;
    const projectsCreate = (n: string) => ({ name: `bfla ${n}`, key: projectKey() });
    return [
      {
        id: 'bfla-projects:POST /api/projects',
        verb: 'post',
        route: '/api/projects',
        url: () => '/api/projects',
        body: projectsCreate,
        snapshot: () => prisma.project.count({ where: { tenant_id: seed.A.tenantId } }),
        success: 201,
      },
      {
        id: 'bfla-projects:PATCH /api/projects/:id',
        verb: 'patch',
        route: '/api/projects/:id',
        url: () => `/api/projects/${f.projectId}`,
        body: (n) => ({ name: `bfla patched ${n}` }),
        snapshot: () => prisma.project.findUniqueOrThrow({ where: { id: f.projectId }, select: { name: true, description: true } }),
        success: 200,
      },
      {
        id: 'bfla-epics:POST /api/epics',
        verb: 'post',
        route: '/api/epics',
        url: () => '/api/epics',
        body: (n) => ({ project_id: f.projectId, title: `bfla epic ${n}` }),
        snapshot: () => prisma.epic.count({ where: { project_id: f.projectId } }),
        success: 201,
      },
      {
        id: 'bfla-epics:PATCH /api/epics/:id',
        verb: 'patch',
        route: '/api/epics/:id',
        url: () => `/api/epics/${f.epicId}`,
        body: (n) => ({ title: `bfla epic patched ${n}` }),
        snapshot: () => prisma.epic.findUniqueOrThrow({ where: { id: f.epicId }, select: { title: true, description: true } }),
        success: 200,
      },
      {
        id: 'bfla-specs:POST /api/specs',
        verb: 'post',
        route: '/api/specs',
        url: () => '/api/specs',
        body: (n) => ({ project_id: f.projectId, title: `bfla spec ${n}` }),
        snapshot: () => prisma.spec.count({ where: { project_id: f.projectId } }),
        success: 201,
      },
      {
        id: 'bfla-specs:PATCH /api/specs/:id',
        verb: 'patch',
        route: '/api/specs/:id',
        url: () => `/api/specs/${f.specId}`,
        body: (n) => ({ title: `bfla spec patched ${n}` }),
        snapshot: async () => ({
          spec: await prisma.spec.findUniqueOrThrow({ where: { id: f.specId }, select: { title: true } }),
          versions: await prisma.specVersion.count({ where: { spec_id: f.specId } }),
        }),
        success: 200,
      },
      {
        id: 'bfla-tasks:POST /api/tasks',
        verb: 'post',
        route: '/api/tasks',
        url: () => '/api/tasks',
        body: (n) => ({ spec_id: f.specId, title: `bfla task ${n}` }),
        snapshot: () => prisma.task.count({ where: { spec_id: f.specId } }),
        success: 201,
      },
      {
        id: 'bfla-tasks:PATCH /api/tasks/:id',
        verb: 'patch',
        route: '/api/tasks/:id',
        url: () => `/api/tasks/${f.taskId}`,
        body: (n) => ({ title: `bfla task patched ${n}` }),
        snapshot: () => prisma.task.findUniqueOrThrow({ where: { id: f.taskId }, select: { title: true, notes: true } }),
        success: 200,
      },
      {
        id: 'bfla-tasks:DELETE /api/tasks/:id/dependencies/:dependsOnTaskId',
        verb: 'delete',
        route: '/api/tasks/:id/dependencies/:dependsOnTaskId',
        url: () => `/api/tasks/${f.taskId}/dependencies/${f.dependencyTaskId}`,
        body: () => undefined,
        // the link is recreated before every attempt so a success always has something to remove
        prepare: async () => {
          await prisma.taskDependency.createMany({
            data: [{ task_id: f.taskId, depends_on_task_id: f.dependencyTaskId }],
            skipDuplicates: true,
          });
        },
        snapshot: () => prisma.taskDependency.count({ where: { task_id: f.taskId } }),
        success: 200,
      },
      {
        id: 'bfla-teams:PATCH /api/teams/:id',
        verb: 'patch',
        route: '/api/teams/:id',
        url: () => `/api/teams/${f.teamId}`,
        body: (n) => ({ description: `bfla team ${n}` }),
        snapshot: () => prisma.team.findUniqueOrThrow({ where: { id: f.teamId }, select: { name: true, description: true } }),
        success: 200,
      },
      {
        id: 'bfla-access-groups:PATCH /api/access-groups/:id',
        verb: 'patch',
        route: '/api/access-groups/:id',
        url: () => `/api/access-groups/${f.groupId}`,
        body: (n) => ({ description: `bfla group ${n}` }),
        snapshot: () => prisma.accessGroup.findUniqueOrThrow({ where: { id: f.groupId }, select: { name: true, description: true } }),
        success: 200,
        sudo: true,
      },
    ];
  }

  function kindsFor(c: BflaCase): PrincipalKind[] {
    const mcp = isMcpDelegationRouteAllowed({ method: c.verb.toUpperCase(), route: c.route });
    return mcp ? ['jwt', 'pat', 'mcp'] : ['jwt', 'pat'];
  }

  async function moveToGroup(principal: MatrixPrincipal, groupId: string): Promise<void> {
    const tenantUser = await matrix.prisma.tenantUser.findFirstOrThrow({
      where: { tenant_id: principal.tenantId, user_id: principal.userId },
      select: { id: true },
    });
    await matrix.prisma.tenantUserAccessGroup.deleteMany({ where: { user_id: tenantUser.id } });
    await matrix.prisma.tenantUserAccessGroup.create({ data: { user_id: tenantUser.id, group_id: groupId } });
    clearAllUserContext();
  }

  const projectRow = () =>
    matrix.prisma.project.findUniqueOrThrow({ where: { id: f.projectId }, select: { name: true, description: true } });

  beforeAll(async () => {
    matrix = await createAuthzMatrixApp();
    deps = { prisma: matrix.prisma, jwt: matrix.jwt };
    seed = await seedAuthzTenants(matrix.prisma);
    const admin = await principalFor(deps, seed, 'A', 'T1', 'admin', 'jwt');
    const projectId = await createAs(admin, '/api/projects', { name: `bfla project ${tag()}`, key: projectKey() });
    const epicId = await createAs(admin, '/api/epics', { project_id: projectId, title: 'bfla epic' });
    const specId = await createAs(admin, '/api/specs', { project_id: projectId, title: 'bfla spec' });
    const taskId = await createAs(admin, '/api/tasks', { spec_id: specId, title: 'bfla task' });
    const dependencyTaskId = await createAs(admin, '/api/tasks', { spec_id: specId, title: 'bfla dependency task' });
    const group = await matrix.prisma.accessGroup.create({
      data: { tenant_id: seed.A.tenantId, name: `${seed.prefix}-bfla-target`, description: 'bfla original' },
    });
    const updateGroup = await matrix.prisma.accessGroup.create({
      data: {
        tenant_id: seed.A.tenantId,
        name: `${seed.prefix}-projects-update`,
        group_permissions: {
          create: [ModuleAction.select, ModuleAction.update].map((action) => ({ module: ClientModule.projects, action })),
        },
      },
    });
    f = { projectId, epicId, specId, taskId, dependencyTaskId, teamId: seed.A.teams.T1, groupId: group.id, updateGroupId: updateGroup.id };
    cases = buildCases();
  });

  afterAll(async () => {
    try {
      await cleanupAuthzSeed(matrix?.prisma, seed);
    } finally {
      await matrix?.close();
    }
  });

  describe('select-only member is refused (403) and the admin control succeeds', () => {
    it.each([
      'bfla-projects:POST /api/projects',
      'bfla-projects:PATCH /api/projects/:id',
      'bfla-epics:POST /api/epics',
      'bfla-epics:PATCH /api/epics/:id',
      'bfla-specs:POST /api/specs',
      'bfla-specs:PATCH /api/specs/:id',
      'bfla-tasks:POST /api/tasks',
      'bfla-tasks:PATCH /api/tasks/:id',
      'bfla-tasks:DELETE /api/tasks/:id/dependencies/:dependsOnTaskId',
      'bfla-teams:PATCH /api/teams/:id',
      'bfla-access-groups:PATCH /api/access-groups/:id',
    ])('%s', async (caseId) => {
      const c = cases.find((candidate) => candidate.id === caseId)!;
      expect(c).toBeDefined();
      for (const kind of kindsFor(c)) {
        const member = await principalFor(deps, seed, 'A', 'T1', 'member', kind);
        await c.prepare?.();
        const before = await c.snapshot();
        const denied = await send(matrix, c.verb, c.url(), member.headers, c.body(`denied-${kind}-${tag()}`));
        expect([kind, denied.status]).toEqual([kind, 403]);
        const refusal = kind === 'mcp' ? 'MCP_FORBIDDEN' : c.sudo && kind === 'pat' ? 'PAT_SCOPE_REQUIRED' : 'MISSING_PERMISSION';
        expect([kind, errorCode(denied)]).toEqual([kind, refusal]);
        expect(await c.snapshot()).toEqual(before);
      }
      for (const kind of kindsFor(c)) {
        const admin = await principalFor(deps, seed, 'A', 'T1', 'admin', kind);
        await c.prepare?.();
        const before = await c.snapshot();
        const ok = await send(matrix, c.verb, c.url(), admin.headers, c.body(`control-${kind}-${tag()}`));
        if (c.sudo && kind === 'pat') {
          expect([kind, ok.status, errorCode(ok)]).toEqual([kind, 403, 'PAT_SCOPE_REQUIRED']);
          expect(await c.snapshot()).toEqual(before);
          continue;
        }
        expect([kind, ok.status]).toEqual([kind, c.success]);
        expect(await c.snapshot()).not.toEqual(before);
      }
      registerMatrixCase(c.id);
    });
  });

  describe('credentials minted before the removal (projects:PATCH /api/projects/:id)', () => {
    const ROUTE_ID = 'bfla-projects:PATCH /api/projects/:id';

    interface RemovalRow {
      removal: string;
      apply: (prisma: AuthzMatrixApp['prisma'], principal: MatrixPrincipal) => Promise<void>;
      expected: Partial<Record<PrincipalKind, number>>;
      codes: Partial<Record<PrincipalKind, string>>;
    }

    const ROWS: RemovalRow[] = [
      {
        removal: 'tenant_users row deleted',
        apply: removeTenantUserRow,
        expected: { jwt: 401, pat: 401, mcp: 403 },
        codes: { mcp: 'MCP_FORBIDDEN' },
      },
      {
        removal: 'user suspended',
        apply: suspendUser,
        expected: { jwt: 401, pat: 401, mcp: 401 },
        codes: { mcp: 'MCP_GRANT_INVALID' },
      },
      {
        removal: 'team_members row deleted',
        apply: removeTeamMemberRow,
        expected: { jwt: 404, pat: 404, mcp: 403 },
        codes: { jwt: 'PROJECT_NOT_FOUND', pat: 'PROJECT_NOT_FOUND', mcp: 'MCP_FORBIDDEN' },
      },
    ];

    const TABLE = ROWS.flatMap((row) =>
      (Object.keys(row.expected) as PrincipalKind[]).map((kind) => [row.removal, kind, row] as const),
    );

    it.each(TABLE)('%s, %s', async (_removal, kind, row) => {
      const principal = await createRemovablePrincipal(deps, seed, 'A', 'T1', 'member', kind);
      await moveToGroup(principal, f.updateGroupId);

      const controlName = `bfla control ${tag()}`;
      const control = await send(matrix, 'patch', `/api/projects/${f.projectId}`, principal.headers, { name: controlName });
      expect(control.status).toBe(200);
      const before = await projectRow();
      expect(before.name).toBe(controlName);

      await row.apply(matrix.prisma, principal);

      const after = await send(matrix, 'patch', `/api/projects/${f.projectId}`, principal.headers, { name: `bfla after ${tag()}` });
      expect(after.status).toBe(row.expected[kind]);
      const code = row.codes[kind];
      if (code !== undefined) expect(errorCode(after)).toBe(code);
      expect(await projectRow()).toEqual(before);
      registerMatrixCase(ROUTE_ID);
    });
  });

  describe('permission lookup failure is fail-closed (PermissionsGuard, projects:PATCH /api/projects/:id)', () => {
    it.each(['jwt', 'pat', 'mcp'] as PrincipalKind[])('%s: 503, nothing changes, recovers once the lookup works', async (kind) => {
      const admin = await principalFor(deps, seed, 'A', 'T1', 'admin', kind);
      const before = await projectRow();
      const spy = jest
        .spyOn(matrix.prisma.accessGroupPermission, 'findMany')
        .mockRejectedValue(new Error('simulated permission lookup failure'));
      try {
        const res = await send(matrix, 'patch', `/api/projects/${f.projectId}`, admin.headers, { name: `bfla unavailable ${tag()}` });
        expect([kind, res.status]).toEqual([kind, 503]);
        if (kind === 'mcp') expect(errorCode(res)).toBe('MCP_AUTH_UNAVAILABLE');
        expect(await projectRow()).toEqual(before);
      } finally {
        spy.mockRestore();
      }
      const recovered = await send(matrix, 'patch', `/api/projects/${f.projectId}`, admin.headers, { name: `bfla recovered ${tag()}` });
      expect([kind, recovered.status]).toEqual([kind, 200]);
      expect(await projectRow()).not.toEqual(before);
      registerMatrixCase('bfla-projects:PATCH /api/projects/:id');
    });
  });

  it('AC-11: executed case ids equal the declared case ids', () => {
    assertCasesExecuted(DECLARED_CASE_IDS);
  });
});
