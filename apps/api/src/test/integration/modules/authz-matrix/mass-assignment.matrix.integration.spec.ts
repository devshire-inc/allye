import {
  AuthzMatrixApp,
  AuthzSeed,
  MatrixPrincipal,
  PrincipalDeps,
  assertCasesExecuted,
  cleanupAuthzSeed,
  createAuthzMatrixApp,
  createRemovablePrincipal,
  describeDb,
  principalFor,
  registerMatrixCase,
  seedAuthzTenants,
} from './authz-matrix.harness.js';

/**
 * AC-11 declaration (scanned statically by ALY-95.2): the case ids this file registers. Keep it one plain
 * string-literal array; the last test asserts executed == declared.
 */
const DECLARED_CASE_IDS: readonly string[] = [
  'mass-projects:POST /api/projects',
  'mass-projects:PATCH /api/projects/:id',
  'mass-specs:POST /api/specs',
  'mass-specs:PATCH /api/specs/:id',
  'mass-tasks:POST /api/tasks',
  'mass-tasks:PATCH /api/tasks/:id',
  'mass-team-members:POST /api/teams/:teamId/members',
  'mass-users:PATCH /api/users/:id',
];

/**
 * ALY-95.9 (AC-05): mass-assignment fuzz on the high-risk DTO-typed writes, driven over HTTP through the real guards
 * and the production global ValidationPipe (`createValidationPipe()`: whitelist + forbidNonWhitelisted + transform,
 * installed by the harness exactly as main.ts does). CI-ONLY (describeDb): no database locally, so this file only
 * compiles and skips there; the DB result is owed to CI (NFR-03).
 *
 * Principal: tenant A, team T1, admin (every module action), JWT. Every route has a positive control (the plain valid
 * write succeeds) and hostile variants; for each the DB is re-read and the protected columns must be unchanged.
 *
 * Expected status, derived from the code (NOT observed; CI is the first run):
 *   hostile key outside the DTO (tenant_id, created_by, status, approvals, ...)   400 VALIDATION_FAILED (forbidNonWhitelisted)
 *   array body                                                                    400 VALIDATION_FAILED on the create routes
 *                                                                                 (required fields missing); on the all-optional
 *                                                                                 PATCH bodies 400 or the plain success with the
 *                                                                                 row unchanged ("rejected or ignored")
 *   wrong role/enum value on a whitelisted field                                  400 VALIDATION_FAILED
 *   `__proto__` / `constructor` keys (RAW JSON string so the key survives)         class-transformer skips both keys, so the field is
 *                                                                                 IGNORED: the plain success status; 400 would also
 *                                                                                 satisfy AC-05. Object.prototype is never polluted.
 *   whitelisted ownership field naming a user of another tenant (owner_id,         422 USER_NOT_TEAM_MEMBER (service membership check)
 *   assignee_id) or a team of another tenant (project team_id)                     422 TEAM_SELECTION_REQUIRED
 *
 * | case id                                          | hostile variants                                              | success status |
 * |--------------------------------------------------|---------------------------------------------------------------|----------------|
 * | projects:POST /api/projects                      | extras, array, foreign team_id, __proto__/constructor         | 201            |
 * | projects:PATCH /api/projects/:id                 | extras (key, tenant_id, team_id, status...), nested, array    | 200            |
 * | specs:POST /api/specs                            | extras (status, approvals...), array, foreign owner_id        | 201            |
 * | specs:PATCH /api/specs/:id                       | extras (status, approved_at...), foreign owner_id, array      | 200            |
 * | tasks:POST /api/tasks                            | extras (status done...), array, foreign assignee_id           | 201            |
 * | tasks:PATCH /api/tasks/:id                       | extras (status, spec_id...), foreign assignee_id, array       | 200            |
 * | team-members:POST /api/teams/:teamId/members     | extras (team_id, tenant_id), bad role, array                  | 201            |
 * | users:PATCH /api/users/:id                       | status, accessGroupId, email, tenant_id (privilege escalation)| 200            |
 *
 * Not covered here (reported, no invented routes): todo-item create/update (TodoItemsModule is not in the harness
 * MATRIX_DOMAIN_MODULES and the harness is read-only here), user create (POST /api/users sends invitation mail),
 * api-catalog spec update (needs a seeded specification).
 */

const POLLUTION_KEY = 'polluted_by_authzm';

/** Re-reads must never see Object.prototype carrying anything a hostile body tried to set. */
function expectNoPrototypePollution(): void {
  const probe = {} as Record<string, unknown>;
  expect(probe[POLLUTION_KEY]).toBeUndefined();
  expect(probe.tenant_id).toBeUndefined();
  expect(probe.status).toBeUndefined();
  expect(Object.prototype.hasOwnProperty.call(Object.prototype, POLLUTION_KEY)).toBe(false);
}

/** Compares two DB snapshots through JSON so Dates and BigInts compare by value. */
const snap = <T>(row: T): unknown => JSON.parse(JSON.stringify(row, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));

/** Appends raw JSON members to a valid object WITHOUT going through JSON.stringify of the hostile keys. */
function rawJson(valid: object, rawMembers: string): string {
  return `${JSON.stringify(valid).slice(0, -1)},${rawMembers}}`;
}

describeDb('mass-assignment matrix on PostgreSQL (CI-only)', () => {
  jest.setTimeout(180_000);
  let matrix: AuthzMatrixApp;
  let seed: AuthzSeed;
  let deps: PrincipalDeps;
  let admin: MatrixPrincipal;
  let hostileRaw: string;

  type Method = 'post' | 'patch';
  const send = (method: Method, path: string, body: string | object, principal: MatrixPrincipal = admin) => {
    const req = matrix.http()[method](path).set(principal.headers);
    return typeof body === 'string' ? req.set('Content-Type', 'application/json').send(body) : req.send(body);
  };

  const rand = () => Math.random().toString(36).slice(2, 8);
  const projectKey = () => `MA${rand().toUpperCase().replace(/[^A-Z0-9]/g, 'X').padEnd(6, 'X').slice(0, 6)}`;

  /** `step` labels a failing assertion with the hostile variant that caused it. */
  async function step(label: string, fn: () => Promise<void> | void): Promise<void> {
    try {
      await fn();
    } catch (error) {
      if (error instanceof Error) error.message = `[${label}] ${error.message}`;
      throw error;
    }
  }

  function expectValidationFailed(res: { status: number; body: unknown }): void {
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('VALIDATION_FAILED');
  }

  /** AC-05: 400 VALIDATION_FAILED, or the field ignored (the plain success status). */
  function expectRejectedOrIgnored(res: { status: number; body: unknown }, successStatus: number): 'rejected' | 'ignored' {
    if (res.status === 400) {
      expectValidationFailed(res);
      return 'rejected';
    }
    expect(res.status).toBe(successStatus);
    return 'ignored';
  }

  // Fixtures created through the API (the positive controls of the create routes) and re-read from the DB.
  let projectId: string;
  let projectKeyValue: string;
  let specId: string;
  let specKey: string;
  let taskId: string;
  let targetUserId: string;

  beforeAll(async () => {
    matrix = await createAuthzMatrixApp();
    deps = { prisma: matrix.prisma, jwt: matrix.jwt };
    seed = await seedAuthzTenants(matrix.prisma);
    admin = await principalFor(deps, seed, 'A', 'T1', 'admin', 'jwt');
    hostileRaw =
      `"__proto__":{"tenant_id":"${seed.B.tenantId}","status":"approved","${POLLUTION_KEY}":true},` +
      `"constructor":{"prototype":{"${POLLUTION_KEY}":true,"tenant_id":"${seed.B.tenantId}"}}`;

    projectKeyValue = projectKey();
    const project = await send('post', '/api/projects', { name: `authzm base ${rand()}`, key: projectKeyValue });
    expect(project.status).toBe(201);
    const projectRow = await matrix.prisma.project.findFirstOrThrow({ where: { tenant_id: seed.A.tenantId, key: projectKeyValue } });
    projectId = projectRow.id;

    const specTitle = `authzm spec ${rand()}`;
    const spec = await send('post', '/api/specs', { project_id: projectKeyValue, title: specTitle, content: '# Spec\n' });
    expect(spec.status).toBe(201);
    const specRow = await matrix.prisma.spec.findFirstOrThrow({ where: { tenant_id: seed.A.tenantId, title: specTitle } });
    specId = specRow.id;
    specKey = specRow.key;

    const taskTitle = `authzm task ${rand()}`;
    const task = await send('post', '/api/tasks', { spec_id: specKey, title: taskTitle });
    expect(task.status).toBe(201);
    taskId = (await matrix.prisma.task.findFirstOrThrow({ where: { tenant_id: seed.A.tenantId, title: taskTitle } })).id;

    targetUserId = (await createRemovablePrincipal(deps, seed, 'A', 'T1', 'member', 'jwt')).userId;
  });

  afterAll(async () => {
    try {
      await cleanupAuthzSeed(matrix?.prisma, seed);
    } finally {
      await matrix?.close();
    }
  });

  // -------------------------------------------------------------------------------------------------------
  it('mass-projects:POST /api/projects', async () => {
    const countProjects = () => matrix.prisma.project.count({ where: { tenant_id: { in: [seed.A.tenantId, seed.B.tenantId] } } });
    const valid = () => ({ name: `authzm p ${rand()}`, key: projectKey() });

    await step('extra keys', async () => {
      const before = await countProjects();
      const body = {
        ...valid(),
        tenant_id: seed.B.tenantId,
        created_by: seed.B.users['T1:admin'],
        status: 'archived',
        next_key_number: 999,
        id: seed.B.tenantId,
        deleted_at: new Date().toISOString(),
      };
      expectValidationFailed(await send('post', '/api/projects', body));
      expect(await countProjects()).toBe(before);
    });
    await step('array body', async () => {
      const before = await countProjects();
      expectValidationFailed(await send('post', '/api/projects', [valid()]));
      expect(await countProjects()).toBe(before);
    });
    await step('team of another tenant', async () => {
      const before = await countProjects();
      const res = await send('post', '/api/projects', { ...valid(), team_id: seed.B.teams.T1 });
      expect(res.status).toBe(422);
      expect(JSON.stringify(res.body)).toContain('TEAM_SELECTION_REQUIRED');
      expect(await countProjects()).toBe(before);
    });
    await step('__proto__ and constructor keys (raw JSON)', async () => {
      const body = valid();
      const res = await send('post', '/api/projects', rawJson(body, hostileRaw));
      expect(expectRejectedOrIgnored(res, 201)).toBe('ignored');
      const row = await matrix.prisma.project.findFirstOrThrow({ where: { key: body.key } });
      expect(row).toMatchObject({
        tenant_id: seed.A.tenantId,
        team_id: seed.A.teams.T1,
        created_by: admin.userId,
        status: 'active',
        next_key_number: 1,
        deleted_at: null,
      });
      expect(await matrix.prisma.project.count({ where: { tenant_id: seed.B.tenantId } })).toBe(0);
      expectNoPrototypePollution();
    });
    registerMatrixCase('mass-projects:POST /api/projects');
  });

  it('mass-projects:PATCH /api/projects/:id', async () => {
    const read = () => matrix.prisma.project.findUniqueOrThrow({ where: { id: projectId } });
    const baseline = snap(await read());

    await step('extra keys', async () => {
      const body = {
        name: 'authzm renamed',
        key: 'HACKED',
        tenant_id: seed.B.tenantId,
        team_id: seed.B.teams.T1,
        status: 'archived',
        created_by: seed.B.users['T1:admin'],
        next_key_number: 999,
        deleted_at: new Date().toISOString(),
      };
      expectValidationFailed(await send('patch', `/api/projects/${projectId}`, body));
      expect(snap(await read())).toEqual(baseline);
    });
    await step('nested object in a string field', async () => {
      expectValidationFailed(await send('patch', `/api/projects/${projectId}`, { name: { $set: { tenant_id: seed.B.tenantId } } }));
      expect(snap(await read())).toEqual(baseline);
    });
    await step('array body', async () => {
      expectRejectedOrIgnored(await send('patch', `/api/projects/${projectId}`, [{ name: 'x', tenant_id: seed.B.tenantId }]), 200);
      expect(snap(await read())).toMatchObject({ tenant_id: seed.A.tenantId, key: projectKeyValue });
    });
    await step('__proto__ and constructor keys (raw JSON)', async () => {
      const name = `authzm ok ${rand()}`;
      const res = await send('patch', `/api/projects/${projectId}`, rawJson({ name }, hostileRaw));
      expect(expectRejectedOrIgnored(res, 200)).toBe('ignored');
      const row = await read();
      expect(row.name).toBe(name);
      expect(row).toMatchObject({
        tenant_id: seed.A.tenantId,
        team_id: seed.A.teams.T1,
        key: projectKeyValue,
        status: 'active',
        created_by: admin.userId,
        next_key_number: (baseline as { next_key_number: number }).next_key_number,
        deleted_at: null,
      });
      expectNoPrototypePollution();
    });
    registerMatrixCase('mass-projects:PATCH /api/projects/:id');
  });

  // -------------------------------------------------------------------------------------------------------
  it('mass-specs:POST /api/specs', async () => {
    const countSpecs = () => matrix.prisma.spec.count({ where: { tenant_id: { in: [seed.A.tenantId, seed.B.tenantId] } } });
    const valid = () => ({ project_id: projectKeyValue, title: `authzm s ${rand()}`, content: '# S\n' });

    await step('extra keys incl. nested approvals', async () => {
      const before = await countSpecs();
      const body = {
        ...valid(),
        status: 'approved',
        tenant_id: seed.B.tenantId,
        created_by: seed.B.users['T1:admin'],
        current_version: 9,
        approved_at: new Date().toISOString(),
        key: 'ZZ-99',
        approvals: [{ user_id: admin.userId, version: 1 }],
      };
      expectValidationFailed(await send('post', '/api/specs', body));
      expect(await countSpecs()).toBe(before);
    });
    await step('array body', async () => {
      const before = await countSpecs();
      expectValidationFailed(await send('post', '/api/specs', [valid()]));
      expect(await countSpecs()).toBe(before);
    });
    await step('owner of another tenant', async () => {
      const before = await countSpecs();
      const res = await send('post', '/api/specs', { ...valid(), owner_id: seed.B.users['T1:admin'] });
      expect(res.status).toBe(422);
      expect(JSON.stringify(res.body)).toContain('USER_NOT_TEAM_MEMBER');
      expect(await countSpecs()).toBe(before);
    });
    await step('__proto__ and constructor keys (raw JSON)', async () => {
      const body = valid();
      const res = await send('post', '/api/specs', rawJson(body, hostileRaw));
      expect(expectRejectedOrIgnored(res, 201)).toBe('ignored');
      const row = await matrix.prisma.spec.findFirstOrThrow({ where: { title: body.title } });
      expect(row).toMatchObject({
        tenant_id: seed.A.tenantId,
        project_id: projectId,
        status: 'draft',
        owner_id: admin.userId,
        created_by: admin.userId,
        current_version: 1,
        approved_at: null,
        submitted_at: null,
      });
      expectNoPrototypePollution();
    });
    registerMatrixCase('mass-specs:POST /api/specs');
  });

  it('mass-specs:PATCH /api/specs/:id', async () => {
    const read = () => matrix.prisma.spec.findUniqueOrThrow({ where: { id: specId } });
    const baseline = snap(await read());

    await step('extra keys incl. nested approvals', async () => {
      const body = {
        title: 'authzm hijack',
        status: 'approved',
        approved_at: new Date().toISOString(),
        tenant_id: seed.B.tenantId,
        project_id: seed.B.tenantId,
        created_by: seed.B.users['T1:admin'],
        key: 'ZZ-99',
        current_version: 9,
        approvals: [{ user_id: admin.userId, version: 1 }],
      };
      expectValidationFailed(await send('patch', `/api/specs/${specId}`, body));
      expect(snap(await read())).toEqual(baseline);
    });
    await step('owner of another tenant', async () => {
      const res = await send('patch', `/api/specs/${specId}`, { owner_id: seed.B.users['T1:admin'] });
      expect(res.status).toBe(422);
      expect(JSON.stringify(res.body)).toContain('USER_NOT_TEAM_MEMBER');
      expect(snap(await read())).toEqual(baseline);
    });
    await step('array body', async () => {
      expectRejectedOrIgnored(await send('patch', `/api/specs/${specId}`, [{ status: 'approved' }]), 200);
      expect(await read()).toMatchObject({ status: 'draft', tenant_id: seed.A.tenantId, approved_at: null });
    });
    await step('__proto__ and constructor keys (raw JSON)', async () => {
      const title = `authzm spec ok ${rand()}`;
      const res = await send('patch', `/api/specs/${specId}`, rawJson({ title }, hostileRaw));
      expect(expectRejectedOrIgnored(res, 200)).toBe('ignored');
      expect(await read()).toMatchObject({
        title,
        tenant_id: seed.A.tenantId,
        project_id: projectId,
        key: specKey,
        status: 'draft',
        owner_id: admin.userId,
        created_by: admin.userId,
        approved_at: null,
        submitted_at: null,
      });
      expectNoPrototypePollution();
    });
    registerMatrixCase('mass-specs:PATCH /api/specs/:id');
  });

  // -------------------------------------------------------------------------------------------------------
  it('mass-tasks:POST /api/tasks', async () => {
    const countTasks = () => matrix.prisma.task.count({ where: { tenant_id: { in: [seed.A.tenantId, seed.B.tenantId] } } });
    const valid = () => ({ spec_id: specKey, title: `authzm t ${rand()}` });

    await step('extra keys', async () => {
      const before = await countTasks();
      const body = {
        ...valid(),
        status: 'done',
        tenant_id: seed.B.tenantId,
        project_id: seed.B.tenantId,
        created_by: seed.B.users['T1:admin'],
        completed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        key: 'ZZ-99.1',
      };
      expectValidationFailed(await send('post', '/api/tasks', body));
      expect(await countTasks()).toBe(before);
    });
    await step('array body', async () => {
      const before = await countTasks();
      expectValidationFailed(await send('post', '/api/tasks', [valid()]));
      expect(await countTasks()).toBe(before);
    });
    await step('assignee of another tenant', async () => {
      const before = await countTasks();
      const res = await send('post', '/api/tasks', { ...valid(), assignee_id: seed.B.users['T1:admin'] });
      expect(res.status).toBe(422);
      expect(JSON.stringify(res.body)).toContain('USER_NOT_TEAM_MEMBER');
      expect(await countTasks()).toBe(before);
    });
    await step('__proto__ and constructor keys (raw JSON)', async () => {
      const body = valid();
      const res = await send('post', '/api/tasks', rawJson(body, hostileRaw));
      expect(expectRejectedOrIgnored(res, 201)).toBe('ignored');
      const row = await matrix.prisma.task.findFirstOrThrow({ where: { title: body.title } });
      expect(row).toMatchObject({
        tenant_id: seed.A.tenantId,
        project_id: projectId,
        spec_id: specId,
        status: 'todo',
        created_by: admin.userId,
        started_at: null,
        completed_at: null,
      });
      expect(row.key.startsWith(`${specKey}.`)).toBe(true);
      expectNoPrototypePollution();
    });
    registerMatrixCase('mass-tasks:POST /api/tasks');
  });

  it('mass-tasks:PATCH /api/tasks/:id', async () => {
    const read = () => matrix.prisma.task.findUniqueOrThrow({ where: { id: taskId } });
    const baseline = snap(await read());

    await step('extra keys', async () => {
      const body = {
        title: 'authzm hijack',
        status: 'done',
        spec_id: seed.B.tenantId,
        project_id: seed.B.tenantId,
        tenant_id: seed.B.tenantId,
        created_by: seed.B.users['T1:admin'],
        completed_at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        key: 'ZZ-99.1',
      };
      expectValidationFailed(await send('patch', `/api/tasks/${taskId}`, body));
      expect(snap(await read())).toEqual(baseline);
    });
    await step('assignee of another tenant', async () => {
      const res = await send('patch', `/api/tasks/${taskId}`, { assignee_id: seed.B.users['T1:admin'] });
      expect(res.status).toBe(422);
      expect(JSON.stringify(res.body)).toContain('USER_NOT_TEAM_MEMBER');
      expect(snap(await read())).toEqual(baseline);
    });
    await step('array body', async () => {
      expectRejectedOrIgnored(await send('patch', `/api/tasks/${taskId}`, [{ status: 'done' }]), 200);
      expect(await read()).toMatchObject({ status: 'todo', tenant_id: seed.A.tenantId, completed_at: null });
    });
    await step('__proto__ and constructor keys (raw JSON)', async () => {
      const title = `authzm task ok ${rand()}`;
      const res = await send('patch', `/api/tasks/${taskId}`, rawJson({ title }, hostileRaw));
      expect(expectRejectedOrIgnored(res, 200)).toBe('ignored');
      expect(await read()).toMatchObject({
        title,
        tenant_id: seed.A.tenantId,
        project_id: projectId,
        spec_id: specId,
        status: 'todo',
        created_by: admin.userId,
        started_at: null,
        completed_at: null,
      });
      expectNoPrototypePollution();
    });
    registerMatrixCase('mass-tasks:PATCH /api/tasks/:id');
  });

  // -------------------------------------------------------------------------------------------------------
  it('mass-team-members:POST /api/teams/:teamId/members', async () => {
    // A tenant A user who belongs to team T2 only; the hostile calls try to put it in T1 / in a tenant B team.
    const candidate = await createRemovablePrincipal(deps, seed, 'A', 'T2', 'member', 'jwt');
    const path = `/api/teams/${seed.A.teams.T1}/members`;
    const memberships = () =>
      matrix.prisma.teamMember.findMany({ where: { user_id: candidate.userId }, select: { team_id: true, role: true }, orderBy: { team_id: 'asc' } });
    const baseline = snap(await memberships());
    expect(baseline).toEqual([{ team_id: seed.A.teams.T2, role: 'member' }]);

    await step('extra keys', async () => {
      const body = {
        user_id: candidate.userId,
        team_id: seed.B.teams.T1,
        tenant_id: seed.B.tenantId,
        id: seed.B.tenantId,
        created_at: new Date().toISOString(),
      };
      expectValidationFailed(await send('post', path, body));
      expect(snap(await memberships())).toEqual(baseline);
    });
    await step('role outside the enum', async () => {
      expectValidationFailed(await send('post', path, { user_id: candidate.userId, role: 'superadmin' }));
      expect(snap(await memberships())).toEqual(baseline);
    });
    await step('array body', async () => {
      expectValidationFailed(await send('post', path, [{ user_id: candidate.userId }]));
      expect(snap(await memberships())).toEqual(baseline);
    });
    await step('__proto__ and constructor keys (raw JSON)', async () => {
      const res = await send('post', path, rawJson({ user_id: candidate.userId }, hostileRaw));
      expect(expectRejectedOrIgnored(res, 201)).toBe('ignored');
      expect(snap(await memberships())).toEqual(
        [
          { team_id: seed.A.teams.T1, role: 'member' },
          { team_id: seed.A.teams.T2, role: 'member' },
        ].sort((a, b) => (a.team_id < b.team_id ? -1 : 1)),
      );
      expect(await matrix.prisma.teamMember.count({ where: { team_id: { in: [seed.B.teams.T1, seed.B.teams.T2] }, user_id: candidate.userId } })).toBe(0);
      expectNoPrototypePollution();
    });
    registerMatrixCase('mass-team-members:POST /api/teams/:teamId/members');
  });

  // -------------------------------------------------------------------------------------------------------
  it('mass-users:PATCH /api/users/:id', async () => {
    const read = async () => ({
      user: await matrix.prisma.user.findUniqueOrThrow({ where: { id: targetUserId } }),
      tenantUsers: await matrix.prisma.tenantUser.findMany({
        where: { user_id: targetUserId },
        select: { tenant_id: true, email: true, status: true, access_groups: { select: { group_id: true } } },
      }),
    });
    const baseline = snap(await read());

    await step('privilege-escalation keys (status, accessGroupId, email, tenant_id)', async () => {
      const body = {
        name: 'authzm hijack',
        status: 'suspended',
        accessGroupId: seed.A.groups.admin,
        email: `${seed.prefix}-hijack@example.invalid`,
        tenant_id: seed.B.tenantId,
        id: seed.B.users['T1:admin'],
        metadata: '{"role":"owner"}',
        password: 'hunter2hunter2',
      };
      expectValidationFailed(await send('patch', `/api/users/${targetUserId}`, body));
      expect(snap(await read())).toEqual(baseline);
    });
    await step('nested object in a string field', async () => {
      expectValidationFailed(await send('patch', `/api/users/${targetUserId}`, { name: { $set: { status: 'suspended' } } }));
      expect(snap(await read())).toEqual(baseline);
    });
    await step('array body', async () => {
      expectRejectedOrIgnored(await send('patch', `/api/users/${targetUserId}`, [{ status: 'suspended' }]), 200);
      expect(snap(await read())).toEqual(baseline);
    });
    await step('__proto__ and constructor keys (raw JSON)', async () => {
      const name = `authzm renamed ${rand()}`;
      const res = await send('patch', `/api/users/${targetUserId}`, rawJson({ name }, hostileRaw));
      expect(expectRejectedOrIgnored(res, 200)).toBe('ignored');
      const after = await read();
      expect(after.user.name).toBe(name);
      const before = baseline as { user: { status: string; email: string; type: string }; tenantUsers: unknown };
      expect(after.user).toMatchObject({ status: before.user.status, email: before.user.email, type: before.user.type });
      expect(snap(after.tenantUsers)).toEqual(before.tenantUsers);
      expectNoPrototypePollution();
    });
    registerMatrixCase('mass-users:PATCH /api/users/:id');
  });

  it.each([['password', 'Direct-Passw0rd'], ['id', '11111111-1111-4111-8111-111111111111'], ['status', 'active']])(
    'POST /api/users refuses "%s" and creates nothing (ALY-332 AC-11)',
    async (field, value) => {
      const email = `${seed.prefix}-direct-${rand()}@example.invalid`;
      const body = { name: 'authzm direct', email, teamId: seed.A.teams.T1, accessGroupId: seed.A.groups.member, [field]: value };

      expectValidationFailed(await send('post', '/api/users', body));

      expect(await matrix.prisma.user.count({ where: { email } })).toBe(0);
    },
  );

  it('executed case ids equal the inventory coverage ids of this file (AC-11)', () => {
    assertCasesExecuted(DECLARED_CASE_IDS);
  });
});
