import {
  type AuthzMatrixApp,
  type AuthzSeed,
  cleanupAuthzSeed,
  createAuthzMatrixApp,
  describeDb,
  type MatrixPrincipal,
  type MatrixRole,
  principalFor,
  type PrincipalKind,
  seedAuthzTenants,
} from '../authz-matrix/authz-matrix.harness.js';

const ENDPOINTS = ['/', '/pets', '/a/b/c', '/a b/ç', '/a/b/'];

/**
 * PATCH /api/api-catalog/:id/endpoints/:method/{*path}: the only wildcard route. Its text is also the key of the PAT
 * scope table and of the team header table, so an HTTP request with several segments must reach both rules.
 */
describeDb('endpoint update through the wildcard route', () => {
  let matrix: AuthzMatrixApp;
  let seed: AuthzSeed;
  let specId: string;
  let versionId: string;

  const who = (role: MatrixRole, kind: PrincipalKind): Promise<MatrixPrincipal> =>
    principalFor(matrix, seed, 'A', 'T1', role, kind);
  const patch = (path: string, headers: Record<string, string>) =>
    matrix.http().patch(`/api/api-catalog/${specId}/endpoints/patch${path}`).set(headers).send({ summary: 'changed' });
  /** The endpoints of the stored document that the request changed. */
  const changed = async () => {
    const version = await matrix.prisma.apiVersion.findUniqueOrThrow({ where: { id: versionId } });
    const { paths } = version.openapi_spec as { paths: Record<string, { patch: { summary: string } }> };
    return Object.keys(paths).filter((path) => paths[path].patch.summary === 'changed');
  };

  beforeAll(async () => {
    matrix = await createAuthzMatrixApp();
    seed = await seedAuthzTenants(matrix.prisma);
  });
  afterAll(async () => {
    if (matrix) await cleanupAuthzSeed(matrix.prisma, seed);
    await matrix?.close();
  });

  beforeEach(async () => {
    const created_by = seed.A.users['T1:admin'];
    const title = `wildcard-${Math.random().toString(36).slice(2)}`;
    const spec = await matrix.prisma.apiSpecification.create({
      data: { tenant_id: seed.A.tenantId, team_id: seed.A.teams.T1, slug: title, title, original_title: title, lifecycle_status: 'published', created_by },
    });
    const paths = Object.fromEntries(ENDPOINTS.map((path) => [path, { patch: { summary: 'before', responses: {} } }]));
    const version = await matrix.prisma.apiVersion.create({
      data: { specification_id: spec.id, version: '1.0.0', openapi_spec: { openapi: '3.1.0', paths }, openapi_version: 'v3_1', created_by },
    });
    await matrix.prisma.apiSpecification.update({ where: { id: spec.id }, data: { current_version_id: version.id } });
    specId = spec.id;
    versionId = version.id;
  });

  it.each([
    ['/', '/'],
    ['/pets', '/pets'],
    ['/a/b/c', '/a/b/c'],
    ['/a%2Fb%2Fc', '/a/b/c'],
    ['/a%20b/%C3%A7', '/a b/ç'],
    ['/a/b/', '/a/b/'],
  ])('%s changes the endpoint "%s" and no other', async (path, endpoint) => {
    await patch(path, (await who('admin', 'jwt')).headers).expect(200);
    expect(await changed()).toEqual([endpoint]);
  });

  it('names the whole path of an endpoint that does not exist', async () => {
    const res = await patch('/nope/deep/er', (await who('admin', 'jwt')).headers).expect(404);
    expect(res.body.error.message.message).toBe('Endpoint PATCH /nope/deep/er não encontrado');
  });

  it('accepts a token with the scope write:api-catalog and refuses one with only read:api-catalog', async () => {
    const pat = await who('admin', 'pat');
    await patch('/a/b/c', pat.headers).expect(200);
    expect(await changed()).toEqual(['/a/b/c']);

    await matrix.prisma.authPat.updateMany({ where: { user_id: pat.userId }, data: { scopes: JSON.stringify(['read:api-catalog']) } });
    const res = await patch('/pets', pat.headers).expect(403);
    expect(res.body.error.message).toMatchObject({ code: 'PAT_SCOPE_REQUIRED' });
    expect(await changed()).toEqual(['/a/b/c']);
  });

  it('refuses an X-Team-Id that is not a team of the caller', async () => {
    const admin = await who('admin', 'jwt');
    const res = await patch('/a/b/c', admin.with({ 'x-team-id': seed.A.teams.T2 })).expect(403);
    expect(res.body.error.message).toMatchObject({ code: 'TEAM_HEADER_REJECTED' });
  });

  it('refuses a person without the permission, an MCP delegation and a request without a credential', async () => {
    await patch('/a/b/c', (await who('member', 'jwt')).headers).expect(403);
    await patch('/a/b/c', (await who('admin', 'mcp')).headers).expect(403);
    await patch('/a/b/c', {}).expect(401);
    expect(await changed()).toEqual([]);
  });
});
