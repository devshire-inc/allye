import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../../../../database/prisma.service.js';
import { UserSettingsRepository } from '../../../../../modules/user-settings/infrastructure/user-settings.repository.js';
import { TEST_USER_ID } from '../../../../factories.js';

const createMockPrisma = () => {
  const p: any = {
  userSettings: {
    findUnique: jest.fn(),
    upsert: jest.fn(),
  },
  $executeRaw: jest.fn(),
  $queryRaw: jest.fn().mockResolvedValue([]),
  $transaction: jest.fn(),
  userTenantSettings: {
    findUnique: jest.fn(),
    upsert: jest.fn(),
  },
  team: {
    findFirst: jest.fn(),
  },
  };
  p.$transaction.mockImplementation((fn: (tx: any) => unknown) => fn(p));
  return p;
};

describe('UserSettingsRepository', () => {
  let repository: UserSettingsRepository;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UserSettingsRepository,
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();

    repository = module.get<UserSettingsRepository>(UserSettingsRepository);
  });

  // ==================== findByUserId() ====================
  describe('findByUserId()', () => {
    it('should return user settings when found', async () => {
      const mockSettings = { user_id: TEST_USER_ID, theme: 'dark' };
      prisma.userSettings.findUnique.mockResolvedValue(mockSettings);

      const result = await repository.findByUserId(TEST_USER_ID);

      expect(result).toEqual(mockSettings);
      expect(prisma.userSettings.findUnique).toHaveBeenCalledWith({
        where: { user_id: TEST_USER_ID },
      });
    });

    it('should return null when no settings exist for user', async () => {
      prisma.userSettings.findUnique.mockResolvedValue(null);

      const result = await repository.findByUserId('nonexistent-user');

      expect(result).toBeNull();
    });
  });

  describe('upsertWithDetailedLive() (ALY-257 AC-17)', () => {
    /** Every text column the off transaction must clear so far (ALY-262 AC-04): add a column here when a slice adds one. */
    const SUBAGENT_TEXT_COLUMNS = ['description', 'summary', 'activity'];
    const RUN_TEXT_COLUMNS = ['activity', 'label', 'label_source', 'cwd_base'];
    /** Metadata that survives the purge (activityCount derives from activity.verbs only). */
    const KEPT_COLUMNS = ['state_flips', 'pr_number', 'segment', 'phase'];
    const sqlOf = (call: unknown[]): string => {
      const sql = call[0] as { strings?: string[]; sql?: string } | string[];
      return Array.isArray(sql) ? sql.join('?') : (sql.sql ?? String(sql));
    };

    it('off: upserts the flag and clears every step, run and live request text of the user in the SAME transaction', async () => {
      prisma.userSettings.upsert.mockResolvedValue({ theme: 'dark', detailed_live: false });
      prisma.$executeRaw.mockResolvedValue(3);

      const out = await repository.upsertWithDetailedLive(TEST_USER_ID, { detailedLive: false });

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.userSettings.upsert).toHaveBeenCalledWith({
        where: { user_id: TEST_USER_ID },
        create: { user_id: TEST_USER_ID, theme: 'system', detailed_live: false },
        update: { detailed_live: false, updated_at: expect.any(Date) },
      });
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(4);
      const [subagents, runs] = prisma.$executeRaw.mock.calls.map(sqlOf);
      expect(subagents).toMatch(/UPDATE agent_subagents/);
      expect(runs).toMatch(/UPDATE agent_runs/);
      for (const column of SUBAGENT_TEXT_COLUMNS) expect(subagents).toMatch(new RegExp(`\\b${column} = NULL`));
      for (const column of RUN_TEXT_COLUMNS) expect(runs).toMatch(new RegExp(`\\b${column} = NULL`));
      for (const column of KEPT_COLUMNS) {
        expect(subagents).not.toMatch(new RegExp(`\\b${column} = `));
        expect(runs).not.toMatch(new RegExp(`\\b${column} = `));
      }
      // both statements are scoped to the user
      for (const call of prisma.$executeRaw.mock.calls) expect((call[0] as { values: unknown[] }).values).toEqual([TEST_USER_ID]);
      expect(out).toEqual({ theme: 'dark', detailed_live: false });
      // the flip happens before the purge, both inside the transaction
      expect(prisma.userSettings.upsert.mock.invocationCallOrder[0]).toBeLessThan(prisma.$executeRaw.mock.invocationCallOrder[0]);
    });

    it('off (ALY-268.7 AC-13/AC-24): nulls pending request texts + answerable=false and strips decision texts, same transaction, scoped to the user', async () => {
      prisma.userSettings.upsert.mockResolvedValue({});
      await repository.upsertWithDetailedLive(TEST_USER_ID, { detailedLive: false });
      const calls = prisma.$executeRaw.mock.calls;
      const [pending, decision] = calls.slice(2).map(sqlOf);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(pending).toMatch(/UPDATE live_requests SET phrase = NULL, questions = NULL, answerable = FALSE/);
      expect(pending).toMatch(/user_id = \? AND state = 'pending'/);
      // the state is never changed: pending rows expire normally
      expect(pending).not.toMatch(/\bstate = '?[a-z]+'?,/);
      expect(decision).toMatch(/UPDATE live_requests SET decision = \(CASE/);
      expect(decision).toMatch(/- 'message'/);
      expect(decision).toMatch(/a - 'other'/);
      expect(decision).toMatch(/user_id = \? AND decision IS NOT NULL/);
      // audit rows and metadata are never touched
      for (const sql of calls.map(sqlOf)) expect(sql).not.toMatch(/live_request_audit/);
      for (const call of calls.slice(2)) expect((call[0] as { values: unknown[] }).values).toEqual([TEST_USER_ID]);
      // after the flip, inside the transaction
      expect(prisma.userSettings.upsert.mock.invocationCallOrder[0]).toBeLessThan(prisma.$executeRaw.mock.invocationCallOrder[2]);
    });

    it('off: locks the user\'s runs FOR UPDATE by id BEFORE the settings upsert, as ingest does (run then settings)', async () => {
      prisma.userSettings.upsert.mockResolvedValue({});
      await repository.upsertWithDetailedLive(TEST_USER_ID, { detailedLive: false });
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      const call = prisma.$queryRaw.mock.calls[0][0] as { strings: string[]; values: unknown[] };
      const text = call.strings.join('?');
      expect(text).toMatch(/SELECT id FROM agent_runs WHERE user_id = \? ORDER BY id FOR UPDATE/);
      expect(call.values).toEqual([TEST_USER_ID]);
      const lock = prisma.$queryRaw.mock.invocationCallOrder[0];
      expect(lock).toBeLessThan(prisma.userSettings.upsert.mock.invocationCallOrder[0]);
      for (const order of prisma.$executeRaw.mock.invocationCallOrder) expect(lock).toBeLessThan(order);
    });

    it('on: flips the flag and purges nothing', async () => {
      prisma.userSettings.upsert.mockResolvedValue({ theme: 'dark', detailed_live: true });
      await repository.upsertWithDetailedLive(TEST_USER_ID, { theme: 'dark', detailedLive: true });
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      expect(prisma.userSettings.upsert).toHaveBeenCalledWith({
        where: { user_id: TEST_USER_ID },
        create: { user_id: TEST_USER_ID, theme: 'dark', detailed_live: true },
        update: { theme: 'dark', detailed_live: true, updated_at: expect.any(Date) },
      });
    });

    it('a failing purge rejects the whole call (rollback is the transaction\'s)', async () => {
      prisma.userSettings.upsert.mockResolvedValue({});
      prisma.$executeRaw.mockRejectedValue(new Error('boom'));
      await expect(repository.upsertWithDetailedLive(TEST_USER_ID, { detailedLive: false })).rejects.toThrow('boom');
    });
  });

  describe('findDetailedLive()', () => {
    it('returns the flag, or null without a row', async () => {
      prisma.userSettings.findUnique.mockResolvedValueOnce({ detailed_live: false });
      await expect(repository.findDetailedLive(TEST_USER_ID)).resolves.toBe(false);
      prisma.userSettings.findUnique.mockResolvedValueOnce(null);
      await expect(repository.findDetailedLive(TEST_USER_ID)).resolves.toBeNull();
    });
  });

  // ==================== upsert() ====================
  describe('upsert()', () => {
    it('should upsert with provided theme', async () => {
      const mockResult = { user_id: TEST_USER_ID, theme: 'dark' };
      prisma.userSettings.upsert.mockResolvedValue(mockResult);

      const result = await repository.upsert(TEST_USER_ID, { theme: 'dark' });

      expect(result).toEqual(mockResult);
      expect(prisma.userSettings.upsert).toHaveBeenCalledWith({
        where: { user_id: TEST_USER_ID },
        create: {
          user_id: TEST_USER_ID,
          theme: 'dark',
        },
        update: {
          theme: 'dark',
          updated_at: expect.any(Date),
        },
      });
    });

    it('should default theme to "system" when not provided in create', async () => {
      const mockResult = { user_id: TEST_USER_ID, theme: 'system' };
      prisma.userSettings.upsert.mockResolvedValue(mockResult);

      await repository.upsert(TEST_USER_ID, {});

      expect(prisma.userSettings.upsert).toHaveBeenCalledWith({
        where: { user_id: TEST_USER_ID },
        create: {
          user_id: TEST_USER_ID,
          theme: 'system',
        },
        update: {
          updated_at: expect.any(Date),
        },
      });
    });

    it('should not include theme in update when theme is undefined', async () => {
      prisma.userSettings.upsert.mockResolvedValue({});

      await repository.upsert(TEST_USER_ID, {});

      const callArgs = prisma.userSettings.upsert.mock.calls[0][0];
      // When theme is undefined, the spread `...(data.theme !== undefined && { theme: data.theme })`
      // should not add theme to the update object
      expect(callArgs.update).not.toHaveProperty('theme');
      expect(callArgs.update).toHaveProperty('updated_at');
    });
  });

  // ==================== default team (ALY-15 BR-08) ====================
  describe('findDefaultTeamId()', () => {
    it('reads the default team of the (user, tenant) row', async () => {
      prisma.userTenantSettings.findUnique.mockResolvedValue({ default_team_id: 'team-a' });

      await expect(repository.findDefaultTeamId(TEST_USER_ID, 'tenant-1')).resolves.toBe('team-a');
      expect(prisma.userTenantSettings.findUnique).toHaveBeenCalledWith({
        where: { user_id_tenant_id: { user_id: TEST_USER_ID, tenant_id: 'tenant-1' } },
        select: { default_team_id: true },
      });
    });

    it('returns null when there is no row', async () => {
      prisma.userTenantSettings.findUnique.mockResolvedValue(null);

      await expect(repository.findDefaultTeamId(TEST_USER_ID, 'tenant-1')).resolves.toBeNull();
    });
  });

  describe('findMemberTeam()', () => {
    it('finds a non-deleted team of the tenant the user is a member of', async () => {
      const team = { id: 'team-a', name: 'Team A', prefix: 'TEMA' };
      prisma.team.findFirst.mockResolvedValue(team);

      await expect(repository.findMemberTeam(TEST_USER_ID, 'tenant-1', 'team-a')).resolves.toEqual(team);
      expect(prisma.team.findFirst).toHaveBeenCalledWith({
        where: { id: 'team-a', tenant_id: 'tenant-1', deleted_at: null, members: { some: { user_id: TEST_USER_ID } } },
        select: { id: true, name: true, prefix: true },
      });
    });
  });

  describe('upsertDefaultTeam()', () => {
    it.each([['team-a'], [null]])('upserts default_team_id %p with source user', async (teamId) => {
      prisma.userTenantSettings.upsert.mockResolvedValue({});

      await repository.upsertDefaultTeam(TEST_USER_ID, 'tenant-1', teamId);

      expect(prisma.userTenantSettings.upsert).toHaveBeenCalledWith({
        where: { user_id_tenant_id: { user_id: TEST_USER_ID, tenant_id: 'tenant-1' } },
        create: { user_id: TEST_USER_ID, tenant_id: 'tenant-1', default_team_id: teamId, source: 'user' },
        update: { default_team_id: teamId, source: 'user' },
      });
    });
  });
});
