import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../../../../database/prisma.service.js';
import { TeamMembersRepository } from '../../../../../modules/team-members/infrastructure/team-members.repository.js';

const TEST_TEAM_ID = 'team-abc-123';
const TEST_USER_ID = 'user-xyz-456';

const mockDb = {
  team: { findFirst: jest.fn() },
  tenantUser: { findFirst: jest.fn() },
  teamMember: {
    findMany: jest.fn(),
    findUnique: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
  },
};

describe('TeamMembersRepository', () => {
  let repository: TeamMembersRepository;

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TeamMembersRepository,
        { provide: PrismaService, useValue: mockDb },
      ],
    }).compile();

    repository = module.get<TeamMembersRepository>(TeamMembersRepository);
  });

  // ─── findByTeam() ─────────────────────────────────────────────────────

  describe('findByTeam()', () => {
    const HERE = 'tenant-1';
    const person = { id: TEST_USER_ID, name: 'John', email: 'john@co.com' };

    /** Answers from rows of two teams and two organizations, applying the team and organization filters of the query. */
    function teamRows(account: string, here: string[], elsewhere: string[]) {
      const memberships = [
        ...here.map((status) => ({ tenant: HERE, status })),
        ...elsewhere.map((status) => ({ tenant: 'other-organization', status })),
      ];
      const rows = [
        { id: 'tm-1', team_id: TEST_TEAM_ID },
        { id: 'tm-other-team', team_id: 'other-team' },
      ];
      mockDb.teamMember.findMany.mockImplementation(async ({ where, include }: any) => {
        const organization = include.user.select.tenant_users.where?.tenant_id;
        return rows
          .filter((row) => where.team_id === undefined || row.team_id === where.team_id)
          .map((row) => ({
            ...row,
            user: {
              ...person,
              status: account,
              tenant_users: memberships
                .filter((m) => organization === undefined || m.tenant === organization)
                .map(({ status }) => ({ status, name: 'Typed Name', email: 'typed@co.com', created_at: new Date() })),
            },
          }));
      });
    }

    // ALY-305 AC-10: the status of the person in the organization, not only of the account
    it.each([
      ['a member', 'active', ['active'], [], 'active'],
      ['a deactivated person', 'active', ['suspended'], [], 'inactive'],
      ['a person deactivated here and active elsewhere', 'active', ['suspended'], ['active'], 'inactive'],
      ['a person with one usable membership left', 'active', ['suspended', 'active'], [], 'active'],
      ['a removed person, who stays in the list', 'active', ['inactive'], [], 'inactive'],
      ['a person with no membership here', 'active', [], ['active'], 'inactive'],
    ])('shows %s as they are here, in this team only, with the same fields', async (_who, account, here, elsewhere, shown) => {
      teamRows(account, here, elsewhere);

      const result = await repository.findByTeam(HERE, TEST_TEAM_ID);

      expect(result).toEqual([{ id: 'tm-1', team_id: TEST_TEAM_ID, user: { ...person, status: shown } }]);
    });
  });

  // ALY-332 AC-10, BR-02: the invite, never the account, whatever the account is
  it.each([
    ['active', 'invited'],
    ['inactive', 'invited'],
    ['invited', 'invited'],
    ['invited', 'active'],
  ])('shows a pending person (account %s, membership %s) with the name and address typed in the invite', async (account, membership) => {
    mockDb.teamMember.findMany.mockResolvedValue([
      {
        id: 'tm-1',
        user: {
          id: TEST_USER_ID, name: 'Account Name', email: 'Account@co.com', status: account,
          tenant_users: [{ status: membership, name: 'Typed Name', email: 'typed@co.com', created_at: new Date() }],
        },
      },
    ]);

    await expect(repository.findByTeam('tenant-1', TEST_TEAM_ID)).resolves.toEqual([
      { id: 'tm-1', user: { id: TEST_USER_ID, name: 'Typed Name', email: 'typed@co.com', status: 'invited' } },
    ]);
  });

  // ─── findOne() ─────────────────────────────────────────────────────────

  describe('findOne()', () => {
    it('should find member by composite key (userId + teamId)', async () => {
      const member = {
        user_id: TEST_USER_ID,
        team_id: TEST_TEAM_ID,
        role: 'member',
      };
      mockDb.teamMember.findUnique.mockResolvedValue(member);

      const result = await repository.findOne(TEST_USER_ID, TEST_TEAM_ID);

      expect(result).toEqual(member);
      expect(mockDb.teamMember.findUnique).toHaveBeenCalledWith({
        where: {
          user_id_team_id: {
            user_id: TEST_USER_ID,
            team_id: TEST_TEAM_ID,
          },
        },
      });
    });

    it('should return null when member does not exist', async () => {
      mockDb.teamMember.findUnique.mockResolvedValue(null);

      const result = await repository.findOne(TEST_USER_ID, TEST_TEAM_ID);

      expect(result).toBeNull();
    });
  });

  // ─── create() ──────────────────────────────────────────────────────────

  describe('create()', () => {
    const user = { id: TEST_USER_ID, name: 'John', email: 'john@co.com' };
    const created = (memberships: string[]) => ({
      user_id: TEST_USER_ID,
      team_id: TEST_TEAM_ID,
      role: 'member',
      user: { ...user, status: 'active', tenant_users: memberships.map((status) => ({ status })) },
      team: { id: TEST_TEAM_ID, name: 'Dev Team', prefix: 'DEV' },
    });

    it('should create member with default role and answer the status in the organization', async () => {
      mockDb.teamMember.create.mockResolvedValue(created(['suspended']));

      const result = await repository.create('tenant-1', TEST_TEAM_ID, TEST_USER_ID);

      expect(result.user).toEqual({ ...user, status: 'inactive' });
      expect(mockDb.teamMember.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: { team_id: TEST_TEAM_ID, user_id: TEST_USER_ID, role: 'member' } }),
      );
    });

    it('should accept a custom role parameter', async () => {
      mockDb.teamMember.create.mockResolvedValue(created(['active']));

      await repository.create('tenant-1', TEST_TEAM_ID, TEST_USER_ID, 'admin' as any);

      expect(mockDb.teamMember.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ role: 'admin' }) }),
      );
    });
  });

  // ─── remove() ──────────────────────────────────────────────────────────

  describe('remove()', () => {
    it('should delete member by composite key', async () => {
      const deleted = { user_id: TEST_USER_ID, team_id: TEST_TEAM_ID };
      mockDb.teamMember.delete.mockResolvedValue(deleted);

      const result = await repository.remove(TEST_USER_ID, TEST_TEAM_ID);

      expect(result).toEqual(deleted);
      expect(mockDb.teamMember.delete).toHaveBeenCalledWith({
        where: {
          user_id_team_id: {
            user_id: TEST_USER_ID,
            team_id: TEST_TEAM_ID,
          },
        },
      });
    });
  });

  // ─── tenant boundary (ALY-152) ────────────────────────────────────────

  describe('findTeamInTenant()', () => {
    it('looks up a live team of the tenant', async () => {
      mockDb.team.findFirst.mockResolvedValue({ id: TEST_TEAM_ID });

      const result = await repository.findTeamInTenant('tenant-1', TEST_TEAM_ID);

      expect(result).toEqual({ id: TEST_TEAM_ID });
      expect(mockDb.team.findFirst).toHaveBeenCalledWith({
        where: { id: TEST_TEAM_ID, tenant_id: 'tenant-1', deleted_at: null },
        select: { id: true },
      });
    });
  });

  describe('isMemberOrInvited()', () => {
    it('is true only for a member or a pending invite', async () => {
      mockDb.tenantUser.findFirst.mockResolvedValueOnce({ id: 'tu-1' });
      await expect(repository.isMemberOrInvited('tenant-1', TEST_USER_ID)).resolves.toBe(true);

      mockDb.tenantUser.findFirst.mockResolvedValueOnce(null);
      await expect(repository.isMemberOrInvited('tenant-1', TEST_USER_ID)).resolves.toBe(false);
    });
  });
});
