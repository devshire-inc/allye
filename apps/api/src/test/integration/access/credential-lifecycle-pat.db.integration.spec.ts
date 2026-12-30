import {
  AuthzMatrixApp,
  AuthzSeed,
  PrincipalDeps,
  cleanupAuthzSeed,
  createAuthzMatrixApp,
  createRemovablePrincipal,
  seedAuthzTenants,
} from '../modules/authz-matrix/authz-matrix.harness.js';
import { describeDb } from './hook-credentials-db.harness.js';

/**
 * ALY-99 AC-03: a revoked (deleted) and an expired personal token are each denied on the NEXT request, through the
 * real guard path. CI-only: skipped locally without OAUTH_DATABASE_URL; a skipped run is never evidence. Only the
 * src/test/setup.ts throwaway environment is needed. Small on purpose: credential-lifecycle-denial.db.integration
 * already holds the same two cases next to the other channels; this file isolates them with a fresh principal each.
 */
const DENIED_STATUSES = [401, 403, 404];

describeDb('personal token lifecycle on PostgreSQL (ALY-99 AC-03)', () => {
  let matrix: AuthzMatrixApp;
  let seed: AuthzSeed;
  let deps: PrincipalDeps;

  beforeAll(async () => {
    matrix = await createAuthzMatrixApp();
    deps = { prisma: matrix.prisma, jwt: matrix.jwt };
    seed = await seedAuthzTenants(matrix.prisma);
  }, 180_000);

  afterAll(async () => {
    try {
      await cleanupAuthzSeed(matrix?.prisma, seed);
    } finally {
      await matrix?.close();
    }
  });

  it.each(['revoked', 'expired'] as const)('a %s personal token is denied on the next request', async (state) => {
    const principal = await createRemovablePrincipal(deps, seed, 'A', 'T1', 'member', 'pat');
    const list = () => matrix.http().get('/api/projects').set(principal.headers);
    expect((await list()).status).toBe(200);

    if (state === 'revoked') {
      await matrix.prisma.authPat.deleteMany({ where: { user_id: principal.userId } });
    } else {
      await matrix.prisma.authPat.updateMany({
        where: { user_id: principal.userId },
        data: { expires_at: new Date(Date.now() - 1000) },
      });
    }

    expect(DENIED_STATUSES).toContain((await list()).status);
  });
});
