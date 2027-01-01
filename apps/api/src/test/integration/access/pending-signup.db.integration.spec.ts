import { randomUUID } from 'node:crypto';
import { meetsPendingSignupConditions, pendingSignupWhere } from '../../../access/identity/pending-signup.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { describeDb } from '../modules/projects/projects-db.harness.js';

/**
 * ALY-301 D-02, D-03, D-05 on real PostgreSQL: the read and the guarded write of the password reset use one Prisma
 * filter, which the unit tests only see through a stand-in. Needs the disposable loopback *_oauth_test database
 * (`node scripts/oauth-v2/database.cjs prepare`); a skipped run is never evidence.
 * Run alone: bunx jest --runInBand --forceExit --testPathPatterns "access/pending-signup"
 */
// ciOnly
describeDb('pending signup conditions on PostgreSQL (ALY-301)', () => {
  const prisma = new PrismaService();
  const userIds: string[] = [];
  const tenantIds: string[] = [];
  let planId: string;

  type Status = 'active' | 'inactive' | 'suspended' | 'invited';

  /** `memberships`: [owns the organization, membership status]. */
  async function account(status: Status | 'deleted', memberships: Array<[boolean, Status]>): Promise<string> {
    const id = randomUUID();
    const email = `pending-${id}@example.invalid`;
    await prisma.user.create({ data: { id, email, name: 'Pending', type: 'enterprise', status } });
    userIds.push(id);
    for (const [owns, membershipStatus] of memberships) {
      const tenant = await prisma.tenant.create({
        data: { user_id: owns ? id : randomUUID(), name: 'Pending', type: 'individual', status: 'active', plan_id: planId },
      });
      tenantIds.push(tenant.id);
      await prisma.tenantUser.create({ data: { tenant_id: tenant.id, user_id: id, email, name: 'Pending', status: membershipStatus } });
    }
    return id;
  }

  beforeAll(async () => {
    await prisma.$connect();
    planId = (await prisma.plan.create({ data: { name: `Pending plan ${randomUUID()}`, type: 'free' } })).id;
  }, 60_000);

  afterAll(async () => {
    await prisma.tenantUser.deleteMany({ where: { tenant_id: { in: tenantIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await prisma.plan.delete({ where: { id: planId } });
    await prisma.$disconnect();
  }, 60_000);

  it.each<[string, Status | 'deleted', Array<[boolean, Status]>, boolean]>([
    ['a signup that owns its only organization', 'inactive', [[true, 'active']], true],
    ['a signup that owns two organizations', 'inactive', [[true, 'active'], [true, 'active']], true],
    ['a founder invited again', 'inactive', [[true, 'invited']], false],
    ['a removed founder', 'inactive', [[true, 'inactive']], false],
    ['a person deactivated in somebody else\'s organization', 'inactive', [[false, 'active']], false],
    ['own and somebody else\'s organization', 'inactive', [[true, 'active'], [false, 'active']], false],
    // ALY-332 AC-21: an invite of somebody else, open or cancelled, blocks nothing
    ['a signup invited by somebody else', 'inactive', [[true, 'active'], [false, 'invited']], true],
    ['a signup whose invites were cancelled', 'inactive', [[true, 'active'], [false, 'inactive'], [false, 'inactive']], true],
    ['a signup deactivated by somebody else', 'inactive', [[true, 'active'], [false, 'suspended']], false],
    ['a signup invited here and deactivated there', 'inactive', [[true, 'active'], [false, 'invited'], [false, 'suspended']], false],
    ['an invited person without an own organization', 'inactive', [[false, 'invited']], false],
    ['a removed founder with an invite of somebody else', 'inactive', [[true, 'inactive'], [false, 'invited']], false],
    ['a founder with one own organization closed to them', 'inactive', [[true, 'active'], [true, 'inactive']], false],
    ['no membership', 'inactive', [], false],
    ['an active account', 'active', [[true, 'active']], false],
    ['a suspended account', 'suspended', [[true, 'active']], false],
    ['a deleted account', 'deleted', [[true, 'active']], false],
  ])('%s', async (_label, status, memberships, pending) => {
    const id = await account(status, memberships);
    const bystander = await account('inactive', [[true, 'active']]);

    expect(await meetsPendingSignupConditions(prisma, id)).toBe(pending);
    const written = await prisma.user.updateMany({ where: pendingSignupWhere(id), data: { status: 'active' } });

    expect(written.count).toBe(pending ? 1 : 0);
    expect((await prisma.user.findUniqueOrThrow({ where: { id } })).status).toBe(pending ? 'active' : status);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: bystander } })).status).toBe('inactive');
  });
});
