import { randomUUID } from 'node:crypto';
import { Prisma, type TenantStatus, type TenantUserStatus, type UserStatus } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service.js';
import { SkillsRepository } from '../../../modules/skills/infrastructure/skills.repository.js';
import { SpecsRepository } from '../../../modules/specs/infrastructure/specs.repository.js';
import { TeamMembersRepository } from '../../../modules/team-members/infrastructure/team-members.repository.js';
import { UsersRepository } from '../../../modules/users/infrastructure/users.repository.js';
import { describeDb } from '../modules/projects/projects-db.harness.js';

/**
 * What an administrator may change on a person's account (admin-limit AC-02 to AC-06), on real PostgreSQL. Needs the
 * disposable loopback *_oauth_test database (`node scripts/oauth-v2/database.cjs prepare`).
 * Run alone: bunx jest --runInBand --forceExit --testPathPatterns "access/admin-account-limit"
 */
// ciOnly
describeDb('limits on an administrator, on PostgreSQL', () => {
  const prisma = new PrismaService();
  const repository = new UsersRepository(prisma);
  const userIds: string[] = [];
  const tenantIds: string[] = [];
  let planId: string;
  const REFUSED = {
    status: 403,
    response: { code: 'USER_EDIT_NOT_ALLOWED', message: 'This person also belongs to another organization. Only they can change their name.' },
  };

  async function organization(status: TenantStatus = 'active'): Promise<{ id: string; team: string }> {
    const id = randomUUID();
    tenantIds.push(id);
    await prisma.tenant.create({ data: { id, user_id: randomUUID(), name: 'Limit', type: 'enterprise', status, plan_id: planId } });
    const team = await prisma.team.create({ data: { tenant_id: id, name: `Team ${id}`, prefix: id.slice(0, 4).toUpperCase() } });
    return { id, team: team.id };
  }

  /** One person with a membership, and a team, in each organization given. */
  async function person(...memberships: Array<[{ id: string; team: string }, TenantUserStatus]>): Promise<string> {
    const id = randomUUID();
    userIds.push(id);
    const email = `limit-${id}@example.invalid`;
    await prisma.user.create({ data: { id, email, name: 'Before', type: 'enterprise', status: 'active' } });
    for (const [org, status] of memberships) {
      await prisma.tenantUser.create({ data: { tenant_id: org.id, user_id: id, email, name: 'Before', status } });
      await prisma.teamMember.create({ data: { team_id: org.team, user_id: id } });
    }
    return id;
  }

  const nameOf = async (id: string) => (await prisma.user.findUniqueOrThrow({ where: { id } })).name;

  beforeAll(async () => {
    await prisma.$connect();
    planId = (await prisma.plan.create({ data: { name: `Limit plan ${randomUUID()}`, type: 'free' } })).id;
  }, 60_000);

  afterAll(async () => {
    await prisma.teamMember.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.tenantUser.deleteMany({ where: { tenant_id: { in: tenantIds } } });
    await prisma.team.deleteMany({ where: { tenant_id: { in: tenantIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await prisma.plan.delete({ where: { id: planId } });
    await prisma.$disconnect();
  }, 60_000);

  it.each<TenantUserStatus>(['active', 'suspended'])('AC-02: a %s membership elsewhere refuses the edit and changes nothing', async (status) => {
    const [a, b] = [await organization(), await organization()];
    const id = await person([a, 'active'], [b, status]);
    const before = await prisma.user.findUniqueOrThrow({ where: { id } });

    await expect(repository.updateInTenant(a.id, id, { name: 'After' }, randomUUID())).rejects.toMatchObject(REFUSED);

    expect(await prisma.user.findUniqueOrThrow({ where: { id } })).toEqual(before);
  });

  it.each<[string, TenantUserStatus, TenantStatus]>([
    ['a pending invite', 'invited', 'active'],
    ['an inactive membership', 'inactive', 'active'],
    ['an active membership in a cancelled organization', 'active', 'cancelled'],
  ])('AC-04: with %s elsewhere the edit works as before', async (_label, status, organizationStatus) => {
    const [a, b] = [await organization(), await organization(organizationStatus)];
    const id = await person([a, 'active'], [b, status]);

    await repository.updateInTenant(a.id, id, { name: 'After' }, randomUUID());

    expect(await nameOf(id)).toBe('After');
  });

  it('AC-02: people edit their own account although they belong elsewhere', async () => {
    const [a, b] = [await organization(), await organization()];
    const id = await person([a, 'active'], [b, 'active']);

    await repository.updateInTenant(a.id, id, { name: 'After' }, id);

    expect(await nameOf(id)).toBe('After');
  });

  it('AC-05: a person who is not in the organization is 404, not 403', async () => {
    const [a, b, c] = [await organization(), await organization(), await organization()];
    const id = await person([b, 'active'], [c, 'active']);

    await expect(repository.updateInTenant(a.id, id, { name: 'After' }, randomUUID())).rejects.toMatchObject({ status: 404 });
  });

  it.each([false, true])('AC-03: one organization sees only its own teams of a person (returnMetadata %s)', async (metadata) => {
    const [a, b] = [await organization(), await organization()];
    const id = await person([a, 'active'], [b, 'active']);
    const teamsOf = (row: unknown) => (row as { team_members: Array<{ team_id: string }> }).team_members.map((t) => t.team_id);

    expect(teamsOf(await repository.getByTenant(a.id, id, metadata))).toEqual([a.team]);
    const listed = await repository.listByTenant(a.id, metadata);
    expect(teamsOf(listed.find((user) => user.id === id))).toEqual([a.team]);
  });

  // ALY-332 AC-10, AC-23, BR-02: until the acceptance nothing here tells whether the address has an account
  describe('a pending person', () => {
    const DAY = 86_400_000;
    const INVITED_AT = new Date('2026-06-10T10:00:00.000Z');
    /** [who, account status, membership here, membership elsewhere]. */
    const PEOPLE: Array<[string, UserStatus, TenantUserStatus, TenantUserStatus | undefined]> = [
      ['new address', 'invited', 'invited', undefined],
      ['new address, invited before that release', 'invited', 'active', undefined],
      ['new address, invited elsewhere too', 'invited', 'invited', 'invited'],
      ['working account of another organization', 'active', 'invited', 'active'],
      ['working account without an organization', 'active', 'invited', undefined],
      ['signup that waits for its confirmation', 'inactive', 'invited', 'active'],
    ];

    async function pending(account: UserStatus, membership: TenantUserStatus, elsewhere?: TenantUserStatus) {
      const [a, b] = [await organization(), await organization()];
      const id = await person([a, membership], ...(elsewhere ? [[b, elsewhere] as [typeof b, TenantUserStatus]] : []));
      // everything on the account differs from the default, and it is a year older than the invite
      const old = new Date(INVITED_AT.getTime() - 365 * DAY);
      await prisma.user.update({
        where: { id },
        data: {
          name: 'Account Name', email: `Account-${id}@example.invalid`, status: account, type: 'enterprise', language: 'pt-BR',
          metadata: 'account', created_at: old, updated_at: old, last_active_at: old, sessions_valid_from: old,
        },
      });
      await prisma.tenantUser.updateMany({
        where: { tenant_id: a.id, user_id: id },
        // a date of activity from an earlier membership here
        data: { name: 'Typed Name', email: 'typed@example.invalid', created_at: INVITED_AT, last_active_at: old },
      });
      return { a, id };
    }
    const accountOf = (id: string) => prisma.user.findUniqueOrThrow({ where: { id } });
    const INVITE = { name: 'Typed Name', email: 'typed@example.invalid', type: 'individual', status: 'invited', created_at: INVITED_AT };
    const team = (id: string) => ({ team_id: id, role: 'member', team: { id, name: `Team ${tenantOf(id)}`, prefix: expect.any(String) } });
    let tenantOf: (teamId: string) => string;

    it.each(PEOPLE)('%s: the list, the person and the team show the invite only', async (_who, account, membership, elsewhere) => {
      const { a, id } = await pending(account, membership, elsewhere);
      tenantOf = () => a.id;
      const plain = { id, ...INVITE, tenant_users: [{ access_groups: [] }], team_members: [team(a.team)] };
      const full = { ...plain, metadata: '', updated_at: INVITED_AT };

      expect(await repository.listByTenant(a.id)).toEqual([{ ...plain, last_active_at: null }]);
      expect(await repository.listByTenant(a.id, true)).toEqual([{ ...full, last_active_at: null }]);
      expect(await repository.getByTenant(a.id, id)).toEqual(plain);
      expect(await repository.getByTenant(a.id, id, true)).toEqual(full);
      const [member] = await new TeamMembersRepository(prisma).findByTeam(a.id, a.team);
      expect(member.user).toEqual({ id, name: INVITE.name, email: INVITE.email, status: 'invited' });
    });

    it.each(PEOPLE)('%s: an edit changes only the name shown here and answers the same', async (_who, account, membership, elsewhere) => {
      const { a, id } = await pending(account, membership, elsewhere);
      const before = await accountOf(id);
      const others = () => prisma.tenantUser.findMany({ where: { user_id: id, tenant_id: { not: a.id } } });
      const othersBefore = await others();

      const answer = await repository.updateInTenant(a.id, id, { name: 'New Name', type: 'enterprise' as never, language: 'es-ES' as never }, randomUUID());

      expect(answer).toEqual({ id, ...INVITE, name: 'New Name', language: 'en-US', metadata: '', updated_at: INVITED_AT, last_active_at: null });
      expect(await accountOf(id)).toEqual(before);
      expect(await others()).toEqual(othersBefore);
      expect((await repository.getByTenant(a.id, id))?.name).toBe('New Name');
    });

    // ALY-332 AC-25: specs and tasks use the first check, the maintainers of a skill the second one
    const accepted = async (org: { id: string; team: string }, id: string) => [
      (await new SpecsRepository(prisma).teamMemberIds(prisma, org.team, [id])).has(id),
      await new SkillsRepository(prisma).isMaintainerTargetValid({ scope: 'team', tenant_id: org.id, team_id: org.team }, id),
    ];

    it.each(PEOPLE)('%s: is refused as owner, reviewer, assignee and maintainer here', async (_who, account, membership, elsewhere) => {
      const { a, id } = await pending(account, membership, elsewhere);
      expect(await accepted(a, id)).toEqual([false, false]);
    });

    it('does not stop anybody else who is in the team', async () => {
      const [a, b] = [await organization(), await organization()];
      const member = await person([a, 'active'], [b, 'invited']);
      expect(await accepted(a, member)).toEqual([true, true]);
      expect(await accepted(b, member)).toEqual([false, false]);
      for (const status of ['suspended', 'inactive'] as const) expect(await accepted(a, await person([a, status]))).toEqual([true, true]);
      // an old second row of the same person here
      await prisma.tenantUser.create({ data: { tenant_id: a.id, user_id: member, email: 'second@example.invalid', name: 'Second', status: 'invited' } });
      expect(await accepted(a, member)).toEqual([true, true]);
    });

    it('is listed by the date of the invite, newest first, among people sorted by their membership', async () => {
      const a = await organization();
      const at = async (day: number, membership: TenantUserStatus, accountDay: number) => {
        const id = await person([a, membership]);
        await prisma.user.update({ where: { id }, data: { created_at: new Date(INVITED_AT.getTime() + accountDay * DAY) } });
        await prisma.tenantUser.updateMany({ where: { user_id: id }, data: { created_at: new Date(INVITED_AT.getTime() + day * DAY) } });
        return id;
      };
      const [first, last, middle] = [await at(1, 'active', 9), await at(3, 'active', 1), await at(2, 'invited', 5)];

      const listed = await repository.listByTenant(a.id);

      expect(listed.map((user) => user.id)).toEqual([last, middle, first]);
      expect(listed.map((user) => user.created_at.getTime())).toEqual([3, 2, 1].map((day) => INVITED_AT.getTime() + day * DAY));
    });

    it('an invite cancelled while the edit waits is 404, and the account keeps its name', async () => {
      const { a, id } = await pending('active', 'invited');
      const waiting = jest.spyOn(UsersRepository, 'lockUserRow').mockImplementationOnce(async (tx) => {
        await tx.tenantUser.updateMany({ where: { tenant_id: a.id, user_id: id }, data: { status: 'inactive' } });
      });

      await expect(repository.updateInTenant(a.id, id, { name: 'New Name' }, randomUUID())).rejects.toMatchObject({ status: 404 });

      waiting.mockRestore();
      expect(await nameOf(id)).toBe('Account Name');
    });
  });

  it('AC-06: a membership that appears while the edit waits for the person row is seen by the check', async () => {
    const [a, b] = [await organization(), await organization()];
    const id = await person([a, 'active']);
    let release!: () => void;
    let locked!: () => void;
    const hold = new Promise<void>((resolve) => (release = resolve));
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    // another request holds the person row and adds a membership before it lets go
    const other = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw(Prisma.sql`SELECT id FROM users WHERE id = ${id} FOR UPDATE`);
        locked();
        await hold;
        await tx.tenantUser.create({ data: { tenant_id: b.id, user_id: id, email: 'limit@example.invalid', name: 'Before', status: 'active' } });
      },
      { timeout: 20_000 },
    );
    await isLocked;

    const edit = repository.updateInTenant(a.id, id, { name: 'After' }, randomUUID()).then(
      () => 'written',
      (error) => error,
    );
    // the edit must be waiting for the lock, not finished
    const early = await Promise.race([edit, new Promise((resolve) => setTimeout(() => resolve('waiting'), 500))]);
    release();
    await other;

    expect(early).toBe('waiting');
    expect(await edit).toMatchObject(REFUSED);
    expect(await nameOf(id)).toBe('Before');
  }, 30_000);
});
