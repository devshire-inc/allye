import { randomBytes } from 'node:crypto';
import { ExecutionContext } from '@nestjs/common';
import { HookCredentialAuthService } from '../../../access/hook-credentials/hook-credential-auth.service.js';
import { HookCredentialAuthRepository } from '../../../access/hook-credentials/infrastructure/hook-credential-auth.repository.js';
import { HookCredentialGuard, type HookRequest } from '../../../access/permissions/guards/hook-credential.guard.js';
import { LoggerService } from '../../../common/logging/logger.service.js';
import { STREAM_REVALIDATE_MS } from '../../../modules/events/events.controller.js';
import { MemoriesController } from '../../../modules/memories/memories.controller.js';
import { timeMsAsync, recordMetric } from '../../test-metrics.js';
import {
  AuthzMatrixApp,
  AuthzSeed,
  MatrixPrincipal,
  PrincipalDeps,
  PrincipalKind,
  cleanupAuthzSeed,
  createAuthzMatrixApp,
  createRemovablePrincipal,
  principalFor,
  seedAuthzTenants,
} from '../modules/authz-matrix/authz-matrix.harness.js';
import {
  cleanupHookSeeds,
  createHookSeedTracker,
  describeDb,
  seedCredentialWithToken,
  seedGrant,
  seedUserTenantMembership,
  type HookSeedTracker,
} from './hook-credentials-db.harness.js';

/**
 * ALY-99 AC-01 / AC-03 (D-01, D-04, BR-01, NFR-01): a removed or deactivated member is denied on the NEXT request,
 * on every credential channel, through the real guard path. CI-only: skipped locally without OAUTH_DATABASE_URL,
 * failed in CI without it; a skipped run is never evidence.
 *
 * Environment: every harness used here (describeDb in projects-db.harness, hook-credentials-db.harness,
 * authz-matrix.harness) gates on OAUTH_DATABASE_URL; assertDisposableDatabase / testDatabaseUrl() require it to equal
 * DATABASE_URL and to be a loopback *_oauth_test database. Only src/test/setup.ts throwaway variables are needed.
 *
 * Every removal is a DIRECT database write that bypasses the process-local invalidateUserContext, so the user
 * context cache (JWT, PAT) is warm when the member is removed: it models a request landing on another replica
 * (D-04). Elapsed time is only RECORDED (ALY-54: never asserted); the assertions are the deny outcomes.
 */

type Removal = 'deactivated' | 'tenant removal' | 'team removal';
const HTTP_KINDS: PrincipalKind[] = ['jwt', 'pat', 'mcp'];
const DENIED_STATUSES = [401, 403, 404];

describeDb('credential lifecycle denial on PostgreSQL (ALY-99 AC-01, AC-03, D-01, D-04)', () => {
  let matrix: AuthzMatrixApp;
  let seed: AuthzSeed;
  let deps: PrincipalDeps;
  let tracker: HookSeedTracker;
  let hookGuard: HookCredentialGuard;
  let projectId: string;

  beforeAll(async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const helper = require('./hook-credentials-apply.cjs') as { applyHookCredentials(): Promise<{ present: boolean; error?: string }> };
    const applied = await helper.applyHookCredentials();
    if (!applied.present) throw new Error(`hook credentials objects could not be applied: ${applied.error ?? 'unknown error'}`);
    matrix = await createAuthzMatrixApp();
    deps = { prisma: matrix.prisma, jwt: matrix.jwt };
    seed = await seedAuthzTenants(matrix.prisma);
    tracker = createHookSeedTracker();
    // A project of team T1: the entity route that tells a removed team member apart (the list answers 200, empty).
    const admin = await principalFor(deps, seed, 'A', 'T1', 'admin', 'jwt');
    const created = await matrix
      .http()
      .post('/api/projects')
      .set(admin.headers)
      .send({ name: `${seed.prefix} denial project`, key: `D${randomBytes(3).toString('hex').toUpperCase()}` });
    const body = created.body as { data?: { id?: unknown; data?: { id?: unknown } } };
    const id = body.data?.data?.id ?? body.data?.id;
    if (typeof id !== 'string') throw new Error(`denial seed: creating the project answered ${created.status}`);
    projectId = id;
    hookGuard = new HookCredentialGuard(
      new HookCredentialAuthService(new HookCredentialAuthRepository(matrix.prisma), { now: () => new Date() }),
    );
  }, 180_000);

  beforeEach(() => {
    jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
    jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    try {
      if (matrix?.prisma && projectId) await matrix.prisma.project.deleteMany({ where: { id: projectId } });
      if (matrix?.prisma && tracker) await cleanupHookSeeds(matrix.prisma, tracker);
      await cleanupAuthzSeed(matrix?.prisma, seed);
    } finally {
      await matrix?.close();
    }
  });

  /** Direct writes only: no invalidateUserContext / clearAllUserContext, so a warm cache stays warm. */
  async function removeDirectly(removal: Removal, userId: string, tenantId: string, teamId: string): Promise<void> {
    if (removal === 'deactivated') {
      await matrix.prisma.user.update({ where: { id: userId }, data: { status: 'suspended' } });
    } else if (removal === 'tenant removal') {
      const rows = await matrix.prisma.tenantUser.findMany({ where: { tenant_id: tenantId, user_id: userId }, select: { id: true } });
      const ids = rows.map((row) => row.id);
      await matrix.prisma.tenantUserAccessGroup.deleteMany({ where: { user_id: { in: ids } } });
      await matrix.prisma.tenantUser.deleteMany({ where: { id: { in: ids } } });
    } else {
      await matrix.prisma.teamMember.deleteMany({ where: { user_id: userId, team_id: teamId } });
    }
  }

  const list = (principal: MatrixPrincipal) => matrix.http().get('/api/projects').set(principal.headers);

  it('AC-01: STREAM_REVALIDATE_MS is 60000', () => {
    expect(STREAM_REVALIDATE_MS).toBe(60000);
  });

  // Pins from bfla.matrix (removed principals): a removed team member gets PROJECT_NOT_FOUND (JWT, PAT) or
  // MCP_FORBIDDEN (MCP) on the entity route, never 200.
  const TEAM_REMOVAL_STATUS: Record<PrincipalKind, number> = { jwt: 404, pat: 404, mcp: 403 };

  describe.each(HTTP_KINDS)('%s channel', (kind) => {
    it.each(['deactivated', 'tenant removal'] as Removal[])('AC-01: %s, denied on the next request with a warm cache', async (removal) => {
      const principal = await createRemovablePrincipal(deps, seed, 'A', 'T1', 'member', kind);
      // Authenticate OK twice: the second request is a cache hit (JWT, PAT), so the cache is populated.
      expect((await list(principal)).status).toBe(200);
      expect((await list(principal)).status).toBe(200);

      await removeDirectly(removal, principal.userId, principal.tenantId, principal.teamId);

      const { result, ms } = await timeMsAsync(() => list(principal));
      recordMetric(`credential_denial.${kind}.${removal.replace(' ', '_')}`, ms, 'ms');
      expect(DENIED_STATUSES).toContain(result.status);
    });

    it('AC-01 (D-04): team removal by a direct write, denied on the next request with a warm cache', async () => {
      const principal = await createRemovablePrincipal(deps, seed, 'A', 'T1', 'member', kind);
      const entity = () => matrix.http().get(`/api/projects/${projectId}`).set(principal.headers);
      expect((await entity()).status).toBe(200);
      expect((await entity()).status).toBe(200);

      await removeDirectly('team removal', principal.userId, principal.tenantId, principal.teamId);

      const { result, ms } = await timeMsAsync(entity);
      recordMetric(`credential_denial.${kind}.team_removal`, ms, 'ms');
      expect(result.status).toBe(TEAM_REMOVAL_STATUS[kind]);
    });
  });

  describe('hook credential channel', () => {
    async function hookCode(token: string): Promise<string> {
      const authorization = `Bearer ${token}`;
      const req = { method: 'GET', headers: { authorization }, rawHeaders: ['Authorization', authorization], query: {} } as unknown as HookRequest;
      const context = {
        switchToHttp: () => ({ getRequest: () => req }),
        getClass: () => MemoriesController,
        getHandler: () => MemoriesController.prototype.getPreferences,
      } as unknown as ExecutionContext;
      await hookGuard.canActivate(context);
      if (req.hookRefusal) return (req.hookRefusal.error.getResponse() as { code: string }).code;
      if (!req.hookPrincipal) throw new Error('neither principal nor refusal');
      return 'accepted';
    }

    it.each(['deactivated', 'tenant removal'] as Removal[])('AC-01: %s, refused on the next request', async (removal) => {
      const membership = await seedUserTenantMembership(matrix.prisma, tracker);
      const now = Date.now();
      const grantId = await seedGrant(matrix.prisma, tracker, {
        userId: membership.userId,
        tenantId: membership.tenantId,
        createdAt: new Date(now - 86_400_000),
        expiresAt: new Date(now + 30 * 86_400_000),
      });
      const credential = await seedCredentialWithToken(matrix.prisma, {
        userId: membership.userId,
        tenantId: membership.tenantId,
        grantId,
        createdAt: new Date(now - 86_400_000),
      });
      await expect(hookCode(credential.token)).resolves.toBe('accepted');

      await removeDirectly(removal, membership.userId, membership.tenantId, '');

      const { result, ms } = await timeMsAsync(() => hookCode(credential.token));
      recordMetric(`credential_denial.hook.${removal.replace(' ', '_')}`, ms, 'ms');
      expect(result).not.toBe('accepted');
    });
  });

  it.each(['revoked', 'expired'] as const)('AC-03: a %s personal token is denied on the next request', async (state) => {
    const principal = await createRemovablePrincipal(deps, seed, 'A', 'T1', 'member', 'pat');
    expect((await list(principal)).status).toBe(200);
    if (state === 'revoked') await matrix.prisma.authPat.deleteMany({ where: { user_id: principal.userId } });
    else await matrix.prisma.authPat.updateMany({ where: { user_id: principal.userId }, data: { expires_at: new Date(Date.now() - 1000) } });
    const { result, ms } = await timeMsAsync(() => list(principal));
    recordMetric(`credential_denial.pat.${state}`, ms, 'ms');
    expect(DENIED_STATUSES).toContain(result.status);
  });
});
