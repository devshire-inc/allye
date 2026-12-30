import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../../../../database/prisma.service.js';
import { TeamsRepository } from '../../../../../modules/teams/infrastructure/teams.repository.js';
import { TEST_TENANT_ID, TEST_TEAM_ID } from '../../../../factories.js';

const createMockPrisma = () => ({
  team: {
    create: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    findUnique: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
  },
});

describe('TeamsRepository', () => {
  let repository: TeamsRepository;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TeamsRepository,
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();

    repository = module.get<TeamsRepository>(TeamsRepository);
  });

  // ==================== create() ====================
  describe('create()', () => {
    it('should create team with tenant_id and dto fields', async () => {
      const dto = { name: 'Engineering', description: 'Engineering team', prefix: 'ENG' };
      const mockTeam = { id: TEST_TEAM_ID, tenant_id: TEST_TENANT_ID, ...dto };
      prisma.team.create.mockResolvedValue(mockTeam);

      const result = await repository.create(TEST_TENANT_ID, dto as any);

      expect(result).toEqual(mockTeam);
      expect(prisma.team.create).toHaveBeenCalledWith({
        data: {
          tenant_id: TEST_TENANT_ID,
          name: 'Engineering',
          description: 'Engineering team',
          prefix: 'ENG',
        },
      });
    });

    it('ALY-310 AC-07: writes the creator as a member in the same statement', async () => {
      await repository.create(TEST_TENANT_ID, { name: 'Engineering', prefix: 'ENG' } as any, 'creator-1');

      expect(prisma.team.create.mock.calls[0][0].data).toMatchObject({ members: { create: { user_id: 'creator-1' } } });
    });
  });

  // ==================== findByPrefix() ====================
  describe('findByPrefix()', () => {
    it('should find active team by tenant_id and prefix', async () => {
      const mockTeam = { id: TEST_TEAM_ID, prefix: 'ENG' };
      prisma.team.findFirst.mockResolvedValue(mockTeam);

      const result = await repository.findByPrefix(TEST_TENANT_ID, 'ENG');

      expect(result).toEqual(mockTeam);
      expect(prisma.team.findFirst).toHaveBeenCalledWith({
        where: { tenant_id: TEST_TENANT_ID, prefix: 'ENG', deleted_at: null },
      });
    });

    it('should return null when no active team matches prefix', async () => {
      prisma.team.findFirst.mockResolvedValue(null);

      const result = await repository.findByPrefix(TEST_TENANT_ID, 'NOPE');

      expect(result).toBeNull();
    });

    it('should not return soft-deleted teams', async () => {
      prisma.team.findFirst.mockResolvedValue(null);

      await repository.findByPrefix(TEST_TENANT_ID, 'ENG');

      expect(prisma.team.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ deleted_at: null }) }),
      );
    });
  });

  // ==================== findByName() ====================
  describe('findByName()', () => {
    it('should find active team by tenant_id and name', async () => {
      const mockTeam = { id: TEST_TEAM_ID, name: 'Engineering' };
      prisma.team.findFirst.mockResolvedValue(mockTeam);

      const result = await repository.findByName(TEST_TENANT_ID, 'Engineering');

      expect(result).toEqual(mockTeam);
      expect(prisma.team.findFirst).toHaveBeenCalledWith({
        where: { tenant_id: TEST_TENANT_ID, name: 'Engineering', deleted_at: null },
      });
    });

    it('should not return soft-deleted teams', async () => {
      prisma.team.findFirst.mockResolvedValue(null);

      await repository.findByName(TEST_TENANT_ID, 'Engineering');

      expect(prisma.team.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ deleted_at: null }) }),
      );
    });
  });

  // ==================== findById() ====================
  describe('findById()', () => {
    it('should find active team by id and tenant_id including members', async () => {
      const mockTeam = { id: TEST_TEAM_ID, name: 'Engineering', members: [] };
      prisma.team.findFirst.mockResolvedValue(mockTeam);

      const result = await repository.findById(TEST_TENANT_ID, TEST_TEAM_ID);

      expect(result).toEqual(mockTeam);
      expect(prisma.team.findFirst).toHaveBeenCalledWith({
        where: { id: TEST_TEAM_ID, tenant_id: TEST_TENANT_ID, deleted_at: null },
        include: expect.objectContaining({ members: expect.any(Object) }),
      });
    });

    // ALY-332 AC-10, BR-02: a pending person comes from the invite here, never from the account; same fields as before
    it.each([
      ['a pending person with a working account', 'active', 'invited', 'typed'],
      ['a pending person whose signup waits', 'inactive', 'invited', 'typed'],
      ['a pending new person', 'invited', 'invited', 'typed'],
      ['a person invited before that release', 'invited', 'active', 'typed'],
      ['a member', 'active', 'active', 'account'],
      ['a deactivated person', 'active', 'suspended', 'account'],
      ['a person with no membership here', 'active', undefined, 'account'],
    ])('answers %s with the right name and address', async (_who, account, membership, shown) => {
      const rows = [
        { tenant_id: 'other-tenant', status: 'active', name: 'other', email: 'other@example.com', created_at: new Date() },
        ...(membership ? [{ tenant_id: TEST_TENANT_ID, status: membership, name: 'typed', email: 'typed@example.com', created_at: new Date() }] : []),
      ];
      prisma.team.findFirst.mockImplementation(async ({ include }: any) => {
        const { select } = include.members.include.user;
        const person: Record<string, unknown> = {
          id: 'u1', name: 'account', email: 'account@example.com', status: account,
          tenant_users: rows.filter((row) => row.tenant_id === select.tenant_users?.where.tenant_id),
        };
        const user = Object.fromEntries(Object.keys(select).map((column) => [column, person[column]]));
        return { id: TEST_TEAM_ID, name: 'Engineering', members: [{ id: 'tm-1', role: 'member', user }] };
      });

      await expect(repository.findById(TEST_TENANT_ID, TEST_TEAM_ID)).resolves.toEqual({
        id: TEST_TEAM_ID,
        name: 'Engineering',
        members: [{ id: 'tm-1', role: 'member', user: { id: 'u1', name: shown, email: `${shown}@example.com` } }],
      });
    });

    it('should return null when team is soft-deleted', async () => {
      prisma.team.findFirst.mockResolvedValue(null);

      const result = await repository.findById(TEST_TENANT_ID, TEST_TEAM_ID);

      expect(result).toBeNull();
    });
  });

  // ==================== listSummary() ====================
  describe('listSummary()', () => {
    it('should return active team summaries ordered by name', async () => {
      const summaries = [
        { id: 'team-1', name: 'Alpha', prefix: 'AL' },
        { id: 'team-2', name: 'Beta', prefix: 'BE' },
      ];
      prisma.team.findMany.mockResolvedValue(summaries);

      const result = await repository.listSummary(TEST_TENANT_ID);

      expect(result).toEqual(summaries);
      expect(prisma.team.findMany).toHaveBeenCalledWith({
        where: { tenant_id: TEST_TENANT_ID, deleted_at: null },
        select: { id: true, name: true, prefix: true },
        orderBy: { name: 'asc' },
      });
    });

    it('should exclude soft-deleted teams', async () => {
      prisma.team.findMany.mockResolvedValue([]);

      await repository.listSummary(TEST_TENANT_ID);

      expect(prisma.team.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ deleted_at: null }) }),
      );
    });
  });

  // ==================== list() ====================
  describe('list()', () => {
    it('should return active teams with member count ordered by name', async () => {
      const mockTeams = [
        { id: 'team-1', name: 'Alpha', _count: { members: 3 } },
        { id: 'team-2', name: 'Beta', _count: { members: 5 } },
      ];
      prisma.team.findMany.mockResolvedValue(mockTeams);

      const result = await repository.list(TEST_TENANT_ID);

      expect(result).toEqual(mockTeams);
      expect(prisma.team.findMany).toHaveBeenCalledWith({
        where: { tenant_id: TEST_TENANT_ID, deleted_at: null },
        include: { _count: { select: { members: true } } },
        orderBy: { name: 'asc' },
      });
    });

    it('should exclude soft-deleted teams', async () => {
      prisma.team.findMany.mockResolvedValue([]);

      await repository.list(TEST_TENANT_ID);

      expect(prisma.team.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ deleted_at: null }) }),
      );
    });
  });

  // ==================== listIncludingDeleted() ====================
  describe('listIncludingDeleted()', () => {
    it('should return all teams including soft-deleted', async () => {
      const mockTeams = [
        { id: 'team-1', name: 'Alpha', deleted_at: null, _count: { members: 3 } },
        { id: 'team-2', name: 'Beta', deleted_at: new Date('2026-04-26'), _count: { members: 0 } },
      ];
      prisma.team.findMany.mockResolvedValue(mockTeams);

      const result = await repository.listIncludingDeleted(TEST_TENANT_ID);

      expect(result).toEqual(mockTeams);
      expect(prisma.team.findMany).toHaveBeenCalledWith({
        where: { tenant_id: TEST_TENANT_ID },
        include: { _count: { select: { members: true } } },
        orderBy: [{ deleted_at: 'asc' }, { name: 'asc' }],
      });
    });

    it('should not filter by deleted_at in where clause', async () => {
      prisma.team.findMany.mockResolvedValue([]);

      await repository.listIncludingDeleted(TEST_TENANT_ID);

      const callArgs = prisma.team.findMany.mock.calls[0][0];
      expect(callArgs.where).not.toHaveProperty('deleted_at');
    });
  });

  // ==================== delete() — soft delete ====================
  describe('delete()', () => {
    it('should soft-delete team by setting deleted_at timestamp', async () => {
      const now = new Date('2026-04-26T10:00:00Z');
      jest.useFakeTimers({ now });
      const softDeleted = { id: TEST_TEAM_ID, deleted_at: now };
      prisma.team.update.mockResolvedValue(softDeleted);

      const result = await repository.delete(TEST_TENANT_ID, TEST_TEAM_ID);

      expect(result).toEqual(softDeleted);
      expect(prisma.team.update).toHaveBeenCalledWith({
        where: { id: TEST_TEAM_ID, tenant_id: TEST_TENANT_ID },
        data: { deleted_at: now },
      });
      expect(prisma.team.delete).not.toHaveBeenCalled();
      jest.useRealTimers();
    });

    it('should not call prisma.team.delete (no hard delete)', async () => {
      prisma.team.update.mockResolvedValue({ id: TEST_TEAM_ID });

      await repository.delete(TEST_TENANT_ID, TEST_TEAM_ID);

      expect(prisma.team.delete).not.toHaveBeenCalled();
    });
  });

  // ==================== getNextKeyNumber() ====================
  describe('getNextKeyNumber()', () => {
    it('should return next_key_number from team', async () => {
      prisma.team.findUnique.mockResolvedValue({ next_key_number: 42, prefix: 'ENG' });

      const result = await repository.getNextKeyNumber(TEST_TEAM_ID);

      expect(result).toBe(42);
    });

    it('should return 1 when team is not found', async () => {
      prisma.team.findUnique.mockResolvedValue(null);

      const result = await repository.getNextKeyNumber('nonexistent-team');

      expect(result).toBe(1);
    });
  });

  // ==================== incrementKeyNumber() ====================
  describe('incrementKeyNumber()', () => {
    it('should increment next_key_number by 1', async () => {
      prisma.team.update.mockResolvedValue({ id: TEST_TEAM_ID, next_key_number: 43 });

      const result = await repository.incrementKeyNumber(TEST_TEAM_ID);

      expect(result).toEqual({ id: TEST_TEAM_ID, next_key_number: 43 });
      expect(prisma.team.update).toHaveBeenCalledWith({
        where: { id: TEST_TEAM_ID },
        data: { next_key_number: { increment: 1 } },
      });
    });
  });
});
