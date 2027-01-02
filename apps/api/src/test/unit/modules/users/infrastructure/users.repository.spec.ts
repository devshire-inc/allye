import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../../../../database/prisma.service.js';
import { InviteeChangedError, UsersRepository } from '../../../../../modules/users/infrastructure/users.repository.js';
import { TEST_USER_ID, TEST_TENANT_ID, TEST_TEAM_ID } from '../../../../factories.js';

// ALY-300.4: the holder rule is proven in access-groups.last-holder.spec.ts. Passed through here, so these tests
// keep asserting the exact statements of each repository method.
jest.mock('../../../../../access/permissions/access-groups/infrastructure/last-permission-holder.js', () => ({
  keepingPermissionHolders: (_tx: unknown, _tenantId: string, write: () => unknown) => write(),
  lockPermissionHolders: jest.fn(),
}));

const createMockPrisma = () => ({
  user: {
    findFirst: jest.fn(),
    findMany: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
  tenantUser: {
    create: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    updateMany: jest.fn(),
    count: jest.fn(async () => 0),
  },
  accessGroup: {
    findFirst: jest.fn(),
  },
  tenantUserAccessGroup: {
    deleteMany: jest.fn(),
    create: jest.fn(),
  },
  team: {
    findFirst: jest.fn(),
  },
  teamMember: {
    create: jest.fn(),
    upsert: jest.fn(),
  },
  conversation: {
    findMany: jest.fn(),
    deleteMany: jest.fn(),
  },
  conversationMessage: {
    deleteMany: jest.fn(),
  },
  memory: {
    deleteMany: jest.fn(),
  },
  todoItem: {
    deleteMany: jest.fn(),
  },
  authPat: {
    deleteMany: jest.fn(),
  },
  hookCredential: {
    updateManyAndReturn: jest.fn(async () => [] as Array<{ id: string; user_id: string; tenant_id: string }>),
    updateMany: jest.fn(),
  },
  auditLog: {
    create: jest.fn(),
  },
  accessGroupPermission: { findFirst: jest.fn(async () => null) },
  userLlmProvider: {
    deleteMany: jest.fn(),
  },
  livePushSubscription: {
    deleteMany: jest.fn(async () => ({ count: 0 })),
  },
  passkey: { deleteMany: jest.fn(async () => ({ count: 0 })) },
  inviteToken: {
    create: jest.fn(),
    findFirst: jest.fn(),
    update: jest.fn(),
    deleteMany: jest.fn(),
  },
  $transaction: jest.fn(),
  $executeRaw: jest.fn(),
  $queryRaw: jest.fn(),
});

// tagged-template call (strings array) or Prisma.sql object, as a single string with $n placeholders
const sqlText = (q: any): string => (Array.isArray(q) ? q.join('$1') : q.text);

describe('UsersRepository', () => {
  let repository: UsersRepository;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UsersRepository,
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();

    repository = module.get<UsersRepository>(UsersRepository);
  });

  // ==================== findByEmail() ====================
  describe('findByEmail()', () => {
    it('should query user by email with status not deleted and include tenant_users with access_groups', async () => {
      const mockUser = {
        id: TEST_USER_ID,
        email: 'test@example.com',
        tenant_users: [],
      };
      prisma.user.findFirst.mockResolvedValue(mockUser);

      const result = await repository.findByEmail('test@example.com');

      expect(result).toEqual(mockUser);
      expect(prisma.user.findFirst).toHaveBeenCalledWith({
        where: { email: 'test@example.com', status: { not: 'deleted' } },
        include: {
          tenant_users: {
            include: {
              tenant: true,
              access_groups: {
                include: {
                  group: {
                    include: {
                      group_permissions: true,
                    },
                  },
                },
              },
            },
          },
        },
      });
    });

    it('should return null when user is not found', async () => {
      prisma.user.findFirst.mockResolvedValue(null);

      const result = await repository.findByEmail('nonexistent@example.com');

      expect(result).toBeNull();
    });
  });

  // ==================== updateAccessGroupInTenant() ====================
  describe('updateAccessGroupInTenant() (ALY-299 AC-03, AC-04, BR-03)', () => {
    beforeEach(() => {
      prisma.user.findFirst.mockResolvedValue({ id: TEST_USER_ID, status: 'active', tenant_users: [] });
      prisma.tenantUser.findFirst.mockResolvedValue({ id: 'tenant-user-1' });
      prisma.$transaction.mockImplementation(async (fn: any) => fn(prisma));
    });

    it('answers 404 and keeps the current group when the target group is not in the tenant', async () => {
      prisma.accessGroup.findFirst.mockResolvedValue(null);

      await expect(
        repository.updateAccessGroupInTenant(TEST_TENANT_ID, TEST_USER_ID, 'foreign-group'),
      ).rejects.toMatchObject({ status: 404, message: 'access_groups.not_found' });

      expect(prisma.accessGroup.findFirst).toHaveBeenCalledWith({
        where: { id: 'foreign-group', tenant_id: TEST_TENANT_ID },
      });
      expect(prisma.tenantUserAccessGroup.deleteMany).not.toHaveBeenCalled();
      expect(prisma.tenantUserAccessGroup.create).not.toHaveBeenCalled();
    });

    it('replaces the group when the target group belongs to the tenant', async () => {
      prisma.accessGroup.findFirst.mockResolvedValue({ id: 'group-2' });

      await repository.updateAccessGroupInTenant(TEST_TENANT_ID, TEST_USER_ID, 'group-2');

      expect(prisma.tenantUserAccessGroup.deleteMany).toHaveBeenCalledWith({ where: { user_id: 'tenant-user-1' } });
      expect(prisma.tenantUserAccessGroup.create).toHaveBeenCalledWith({
        data: { user_id: 'tenant-user-1', group_id: 'group-2' },
      });
    });
  });

  // ==================== emailExists() ====================
  describe('emailExists()', () => {
    it('should return true when user exists with given email', async () => {
      prisma.user.findFirst.mockResolvedValue({ id: TEST_USER_ID, status: 'active', tenant_users: [] });

      const result = await repository.emailExists('test@example.com');

      expect(result).toBe(true);
      expect(prisma.user.findFirst).toHaveBeenCalledWith({
        where: { email: { equals: 'test@example.com', mode: 'insensitive' }, status: { not: 'deleted' } },
        select: { id: true },
      });
    });

    it('should return false when user does not exist', async () => {
      prisma.user.findFirst.mockResolvedValue(null);

      const result = await repository.emailExists('nonexistent@example.com');

      expect(result).toBe(false);
    });
  });

  describe('emailExists() spelling (ALY-94)', () => {
    it('treats "_" and "%" of an address as letters, not wildcards', async () => {
      prisma.user.findFirst.mockResolvedValue(null);

      await repository.emailExists('a_b%c@example.com');

      expect(prisma.user.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ email: { equals: 'a\\_b\\%c@example.com', mode: 'insensitive' } }) }),
      );
    });
  });

  // ==================== listByTenant() ====================
  describe('listByTenant()', () => {
    it('should query users scoped to tenant with default select (no metadata)', async () => {
      prisma.user.findMany.mockResolvedValue([]);

      await repository.listByTenant(TEST_TENANT_ID);

      expect(prisma.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            status: { not: 'deleted' },
            tenant_users: { some: { tenant_id: TEST_TENANT_ID, status: { not: 'inactive' } } },
          },
          select: expect.objectContaining({
            id: true,
            name: true,
            email: true,
            type: true,
            status: true,
            created_at: true,
            tenant_users: expect.objectContaining({ select: expect.objectContaining({ last_active_at: true }) }),
          }),
        }),
      );
      // Without metadata flag, metadata should NOT be in select
      const callArgs = prisma.user.findMany.mock.calls[0][0];
      expect(callArgs.select).not.toHaveProperty('metadata');
      // the date of the account would show activity in another organization (ALY-331 D-08)
      expect(callArgs.select).not.toHaveProperty('last_active_at');
    });

    it('should include metadata and updated_at when returnMetadata is true', async () => {
      prisma.user.findMany.mockResolvedValue([]);

      await repository.listByTenant(TEST_TENANT_ID, true);

      expect(prisma.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            id: true,
            name: true,
            email: true,
            metadata: true,
            updated_at: true,
          }),
        }),
      );
    });
  });

  // ==================== tenant boundary (ALY-152) ====================
  describe('team tenant boundary', () => {
    beforeEach(() => {
      prisma.$transaction.mockImplementation(async (fn: any) => fn(prisma));
      prisma.team.findFirst.mockResolvedValue(null);
    });

    it('createInTenant rejects a team outside the tenant before any write', async () => {
      await expect(
        repository.createInTenant(TEST_TENANT_ID, { id: 'x', status: 'inactive', name: 'X', email: 'x@e.com', teamId: 'foreign' }),
      ).rejects.toThrow('teams.not_found');

      expect(prisma.user.create).not.toHaveBeenCalled();
      expect(prisma.tenantUser.create).not.toHaveBeenCalled();
      expect(prisma.teamMember.create).not.toHaveBeenCalled();
    });
  });

  // ==================== the one pending write (ALY-332 D-01; lock order ALY-214 D-01) ====================
  describe('writePendingMembership()', () => {
    const EMAIL = 'back@example.com';
    type Row = { id: string; user_id: string; email: string; status: string };
    const own = (status = 'inactive', email = EMAIL): Row => ({ id: 'tu-a', user_id: TEST_USER_ID, email, status });
    const world = (account: { status: string; email?: string } | null, rows: Row[] = []) => {
      const order: string[] = [];
      const step = (name: string, value: unknown = {}) => jest.fn(async (_args?: any) => (order.push(name), value));
      const tx = {
        $queryRaw: jest.fn(async (q: any) => (order.push(/FOR UPDATE/.test(sqlText(q)) ? 'lock' : 'other'), [{ id: TEST_USER_ID }])),
        user: {
          findFirst: step('account', account && { email: EMAIL, ...account }),
          findMany: step('removed people', [{ id: 'gone-1' }]),
          create: step('write user'),
          update: step('write user'),
        },
        tenantUser: { findMany: step('rows', rows), create: step('write membership'), update: step('write membership') },
        tenantUserAccessGroup: { deleteMany: step('write groups') },
        authPat: { deleteMany: step('write tokens') },
        team: { findFirst: jest.fn(async (): Promise<unknown> => ({ id: 'team-1' })) },
        teamMember: { deleteMany: step('write teams'), create: step('write teams') },
      };
      prisma.$transaction.mockImplementation(async (fn: any) => fn(tx));
      const seat = step('seat');
      const write = (expected: 'live' | 'deleted' | null) =>
        repository.writePendingMembership(TEST_TENANT_ID, { userId: TEST_USER_ID, account: expected, email: EMAIL, name: 'Typed', teamId: 'team-1' }, seat as never);
      return { tx, order, write };
    };
    const pending = { status: 'invited', email: EMAIL, name: 'Typed', created_at: expect.any(Date), updated_at: expect.any(Date), last_active_at: null };

    it.each<[string, null | 'live' | 'deleted', { status: string } | null, Row[]]>([
      ['a new address', null, null, []],
      ['an account elsewhere', 'live', { status: 'active' }, []],
      ['removed here, account lives', 'live', { status: 'suspended' }, [own()]],
      ['removed here in full', 'deleted', { status: 'deleted' }, [own()]],
    ])('%s: lock first, seat before every write, and the same pending row with the date of now (S-01)', async (_who, expected, account, rows) => {
      const { tx, order, write } = world(account, rows);
      const start = Date.now();

      await write(expected);

      expect(order[0]).toBe('lock');
      expect(order.indexOf('seat')).toBeGreaterThan(order.indexOf('rows'));
      expect(order.indexOf('seat')).toBeLessThan(order.findIndex((name) => name.startsWith('write')));
      const call = (rows.length > 0 ? tx.tenantUser.update : tx.tenantUser.create).mock.calls[0][0];
      expect(call.data).toEqual(rows.length > 0 ? pending : { tenant_id: TEST_TENANT_ID, user_id: TEST_USER_ID, ...pending });
      expect(call.data.created_at.getTime()).toBeGreaterThanOrEqual(start);
      expect(tx.teamMember.create).toHaveBeenCalledWith({ data: { user_id: TEST_USER_ID, team_id: 'team-1', role: 'member' } });
    });

    it('never writes a live account (BR-03)', async () => {
      const { tx, write } = world({ status: 'active' }, [own()]);

      await write('live');

      expect(tx.user.create).not.toHaveBeenCalled();
      expect(tx.user.update).not.toHaveBeenCalled();
    });

    it('drops what an earlier membership here left: tokens, groups and teams, here only (AC-06, ALY-331 AC-15)', async () => {
      const { tx, write } = world({ status: 'active' }, [own()]);

      await write('live');

      expect(tx.authPat.deleteMany).toHaveBeenCalledWith({ where: { user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID } });
      expect(tx.tenantUserAccessGroup.deleteMany).toHaveBeenCalledWith({ where: { user_id: { in: ['tu-a'] } } });
      expect(tx.teamMember.deleteMany).toHaveBeenCalledWith({ where: { user_id: TEST_USER_ID, team: { tenant_id: TEST_TENANT_ID } } });
    });

    it('frees the address that a removed person holds here', async () => {
      const { tx, write } = world({ status: 'active' }, [{ id: 'tu-gone', user_id: 'gone', email: EMAIL.toUpperCase(), status: 'inactive' }]);

      await write('live');

      expect(tx.tenantUser.update).toHaveBeenCalledWith({
        where: { id: 'tu-gone' },
        data: { email: 'deleted-tu-gone@deleted.invalid', name: expect.any(String), updated_at: expect.any(Date) },
      });
      expect(tx.tenantUser.create).toHaveBeenCalledTimes(1);
    });

    it.each<[string, null | 'live' | 'deleted', { status: string; email?: string } | null, Row[]]>([
      ['deleted meanwhile', 'live', { status: 'deleted' }, []],
      ['gone meanwhile', 'live', null, []],
      ['created meanwhile', null, { status: 'active' }, []],
      ['came back meanwhile', 'deleted', { status: 'active' }, [own()]],
      ['has another address now', 'live', { status: 'active', email: 'other@example.com' }, []],
      ['invited here meanwhile', 'live', { status: 'active' }, [own('invited')]],
      ['a member here meanwhile', 'live', { status: 'active' }, [own('active')]],
    ])('%s: InviteeChangedError and no write', async (_case, expected, account, rows) => {
      const { order, write } = world(account, rows);

      await expect(write(expected)).rejects.toBeInstanceOf(InviteeChangedError);

      expect(order.filter((name) => name.startsWith('write') || name === 'seat')).toEqual([]);
    });

    it.each<[string, (tx: ReturnType<typeof world>['tx']) => void, Row[], string]>([
      ['the address belongs to another person here', () => undefined, [{ id: 'tu-b', user_id: 'other', email: EMAIL, status: 'active' }], 'users.email_already_exists'],
      ['the team is outside the organization (ALY-152)', (tx) => tx.team.findFirst.mockResolvedValue(null), [], 'teams.not_found'],
    ])('%s: refused before any write', async (_case, arrange, rows, message) => {
      const { tx, order, write } = world({ status: 'active' }, rows);
      arrange(tx);

      await expect(write('live')).rejects.toThrow(message);

      expect(order.filter((name) => name.startsWith('write') || name === 'seat')).toEqual([]);
    });
  });

  // ==================== createInTenant() ====================
  describe('createInTenant()', () => {
    it('should create user, tenantUser, and teamMember within a transaction', async () => {
      const dto = {
        id: 'new-user-id',
        name: 'New User',
        email: 'new@example.com',
        type: 'enterprise' as any,
        status: 'active' as const,
        teamId: TEST_TEAM_ID,
      };
      const createdUser = { id: 'new-user-id', name: dto.name, email: dto.email };

      // Mock $transaction to execute callback with the mock prisma itself
      prisma.$transaction.mockImplementation(async (fn: any) => fn(prisma));
      prisma.user.create.mockResolvedValue(createdUser);
      prisma.tenantUser.create.mockResolvedValue({});
      prisma.teamMember.create.mockResolvedValue({});
      prisma.team.findFirst.mockResolvedValue({ id: TEST_TEAM_ID });

      const result = await repository.createInTenant(TEST_TENANT_ID, dto);
      expect(prisma.team.findFirst).toHaveBeenCalledWith({
        where: { id: TEST_TEAM_ID, tenant_id: TEST_TENANT_ID, deleted_at: null },
        select: { id: true },
      });

      expect(result).toEqual(createdUser);
      expect(prisma.user.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          name: 'New User',
          email: 'new@example.com',
          type: 'enterprise',
          status: 'active',
        }),
      });
      expect(prisma.tenantUser.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          tenant_id: TEST_TENANT_ID,
          user_id: createdUser.id,
          email: createdUser.email,
          name: createdUser.name,
          status: 'active',
        }),
      });
      expect(prisma.teamMember.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          user_id: createdUser.id,
          team_id: TEST_TEAM_ID,
          role: 'member',
        }),
      });
    });

    it('should not create teamMember when teamId is not provided', async () => {
      const dto = {
        name: 'No Team User',
        email: 'noteam@example.com',
      } as any;
      const createdUser = { id: 'new-user-id', name: dto.name, email: dto.email };

      prisma.$transaction.mockImplementation(async (fn: any) => fn(prisma));
      prisma.user.create.mockResolvedValue(createdUser);
      prisma.tenantUser.create.mockResolvedValue({});

      await repository.createInTenant(TEST_TENANT_ID, dto);

      expect(prisma.teamMember.create).not.toHaveBeenCalled();
    });
  });

  // ==================== deleteInTenant() ====================
  describe('getByTenantAnyStatus()', () => {
    it('scopes to the tenant and does not exclude soft-deleted users', async () => {
      prisma.user.findFirst.mockResolvedValue({ id: TEST_USER_ID, status: 'deleted' });

      const result = await repository.getByTenantAnyStatus(TEST_TENANT_ID, TEST_USER_ID);

      expect(result).toEqual({ id: TEST_USER_ID, status: 'deleted' });
      expect(prisma.user.findFirst).toHaveBeenCalledWith({
        where: { id: TEST_USER_ID, tenant_users: { some: { tenant_id: TEST_TENANT_ID } } },
        select: {
          id: true,
          status: true,
          tenant_users: { where: { tenant_id: TEST_TENANT_ID }, select: { status: true } },
        },
      });
    });
  });

  describe('deleteInTenant()', () => {
    it('should soft delete user and clean up all related data within a transaction', async () => {
      // Mock getByTenant (called before transaction)
      prisma.user.findFirst.mockResolvedValue({ id: TEST_USER_ID, status: 'active', tenant_users: [] });

      // Mock $transaction to execute callback with the mock prisma itself
      prisma.$transaction.mockImplementation(async (fn: any) => fn(prisma));
      prisma.user.update.mockResolvedValue({});
      prisma.tenantUser.updateMany.mockResolvedValue({});
      prisma.tenantUser.findMany.mockResolvedValue([{ status: 'active' }]);
      prisma.conversation.findMany.mockResolvedValue([
        { id: 'conv-1' },
        { id: 'conv-2' },
      ]);
      prisma.conversationMessage.deleteMany.mockResolvedValue({});
      prisma.conversation.deleteMany.mockResolvedValue({});
      prisma.memory.deleteMany.mockResolvedValue({});
      prisma.todoItem.deleteMany.mockResolvedValue({});
      prisma.authPat.deleteMany.mockResolvedValue({});
      prisma.$queryRaw.mockResolvedValue([{ present: true }]);
      prisma.$executeRaw.mockResolvedValue(1);
      prisma.userLlmProvider.deleteMany.mockResolvedValue({});
      prisma.inviteToken.deleteMany.mockResolvedValue({});

      await repository.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID);

      expect(prisma.livePushSubscription.deleteMany).toHaveBeenCalledWith({ where: { user_id: TEST_USER_ID } });

      // Soft delete user
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: TEST_USER_ID },
        data: expect.objectContaining({ status: 'deleted' }),
      });

      // Deactivate tenant_user
      expect(prisma.tenantUser.updateMany).toHaveBeenCalledWith({
        where: { user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID },
        data: expect.objectContaining({ status: 'inactive' }),
      });

      // Delete conversation messages then conversations
      expect(prisma.conversationMessage.deleteMany).toHaveBeenCalledWith({
        where: { conversation_id: { in: ['conv-1', 'conv-2'] } },
      });
      expect(prisma.conversation.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: ['conv-1', 'conv-2'] } },
      });

      // Delete other related data
      expect(prisma.memory.deleteMany).toHaveBeenCalledWith({ where: { user_id: TEST_USER_ID } });
      expect(prisma.todoItem.deleteMany).toHaveBeenCalledWith({ where: { user_id: TEST_USER_ID } });
      expect(prisma.authPat.deleteMany).toHaveBeenCalledWith({ where: { user_id: TEST_USER_ID } });
      expect(prisma.userLlmProvider.deleteMany).toHaveBeenCalledWith({ where: { user_id: TEST_USER_ID } });
      expect(prisma.inviteToken.deleteMany).toHaveBeenCalledWith({ where: { user_id: TEST_USER_ID } });
    });

    it('should skip conversation message deletion when user has no conversations', async () => {
      prisma.user.findFirst.mockResolvedValue({ id: TEST_USER_ID, status: 'active', tenant_users: [] });
      prisma.tenantUser.findMany.mockResolvedValue([{ status: 'active' }]);
      prisma.$transaction.mockImplementation(async (fn: any) => fn(prisma));
      prisma.user.update.mockResolvedValue({});
      prisma.tenantUser.updateMany.mockResolvedValue({});
      prisma.conversation.findMany.mockResolvedValue([]);
      prisma.memory.deleteMany.mockResolvedValue({});
      prisma.todoItem.deleteMany.mockResolvedValue({});
      prisma.authPat.deleteMany.mockResolvedValue({});
      prisma.userLlmProvider.deleteMany.mockResolvedValue({});
      prisma.inviteToken.deleteMany.mockResolvedValue({});

      await repository.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID);

      expect(prisma.conversationMessage.deleteMany).not.toHaveBeenCalled();
      expect(prisma.conversation.deleteMany).not.toHaveBeenCalled();
    });
  });

  // ==================== deleteInTenant() mode decision (ALY-214.1, D-01) ====================
  describe('deleteInTenant() full vs partial', () => {
    const makeTx = (order: string[], otherUsable: number) => ({
      user: { update: jest.fn(async () => { order.push('user.update'); return {}; }), findFirst: jest.fn(async () => ({ status: 'active' })) },
      tenantUser: {
        updateMany: jest.fn(async () => { order.push('tenantUser.updateMany'); return {}; }),
        count: jest.fn(async () => { order.push('tenantUser.count'); return otherUsable; }),
        findMany: jest.fn(async () => [{ id: 'tu-a', status: 'active' }]),
      },
      tenantUserAccessGroup: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      teamMember: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      userTenantSettings: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      conversation: { findMany: jest.fn(async () => []), deleteMany: jest.fn(async () => ({ count: 0 })) },
      conversationMessage: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      memory: { deleteMany: jest.fn(async () => { order.push('memory.deleteMany'); return { count: 0 }; }) },
      todoItem: { deleteMany: jest.fn(async () => ({})) },
      authPat: { deleteMany: jest.fn(async () => ({})) },
      hookCredential: { updateManyAndReturn: jest.fn(async () => []), updateMany: jest.fn() },
      auditLog: { create: jest.fn() },
      accessGroupPermission: { findFirst: jest.fn(async () => null) },
      userLlmProvider: { deleteMany: jest.fn(async () => ({})) },
      livePushSubscription: { deleteMany: jest.fn(async () => { order.push('livePushSubscription.deleteMany'); return { count: 2 }; }) },
      passkey: { deleteMany: jest.fn(async () => ({ count: 2 })) },
      inviteToken: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      $queryRaw: jest.fn(async (q: any) => { order.push(`$queryRaw:${/FOR UPDATE/.test(sqlText(q)) ? 'lock' : 'other'}`); return [{ id: TEST_USER_ID }]; }),
      $executeRaw: jest.fn(async () => { order.push('$executeRaw'); return 1; }),
    });

    const useTx = (tx: ReturnType<typeof makeTx>) => {
      prisma.user.findFirst.mockResolvedValue({ id: TEST_USER_ID, status: 'active', tenant_users: [] });
      prisma.$transaction.mockImplementation(async (fn: any) => fn(tx));
    };

    it('full mode when no other usable membership: unchanged wipe, user marked deleted', async () => {
      const order: string[] = [];
      const tx = makeTx(order, 0);
      useTx(tx);

      const result = await repository.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID);

      expect(result.mode).toBe('full');
      expect(tx.memory.deleteMany).toHaveBeenCalledWith({ where: { user_id: TEST_USER_ID } });
      expect(tx.user.update).toHaveBeenCalledWith({
        where: { id: TEST_USER_ID },
        data: expect.objectContaining({ status: 'deleted' }),
      });
    });

    it('partial mode when another usable membership exists: only this tenant row is deactivated, no global wipe', async () => {
      const order: string[] = [];
      const tx = makeTx(order, 1);
      useTx(tx);

      const result = await repository.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID);

      expect(result.mode).toBe('partial');
      expect(tx.user.update).not.toHaveBeenCalled();
      expect(tx.memory.deleteMany).not.toHaveBeenCalledWith({ where: { user_id: TEST_USER_ID } });
      expect(tx.todoItem.deleteMany).not.toHaveBeenCalled();
      expect(tx.authPat.deleteMany).not.toHaveBeenCalledWith({ where: { user_id: TEST_USER_ID } });
      expect(tx.tenantUser.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.tenantUser.updateMany).toHaveBeenCalledWith({
        where: { user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID },
        data: expect.objectContaining({ status: 'inactive' }),
      });
    });

    it('full removal deletes the user push subscriptions on the tx client, after the user write, never on the root client (ALY-274.6)', async () => {
      const order: string[] = [];
      const tx = makeTx(order, 0);
      useTx(tx);

      await repository.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.livePushSubscription.deleteMany).not.toHaveBeenCalled();
      expect(tx.livePushSubscription.deleteMany).toHaveBeenCalledTimes(1);
      expect(tx.livePushSubscription.deleteMany).toHaveBeenCalledWith({ where: { user_id: TEST_USER_ID } });
      expect(order.indexOf('livePushSubscription.deleteMany')).toBeGreaterThan(order.indexOf('user.update'));
    });

    it('full removal deletes the passkeys of every host on the tx client, a partial one keeps them (ALY-404 BR-14, AC-15)', async () => {
      const full = makeTx([], 0);
      useTx(full);
      await repository.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID);
      expect(full.passkey.deleteMany.mock.calls).toEqual([[{ where: { user_id: TEST_USER_ID } }]]);

      const partial = makeTx([], 1);
      useTx(partial);
      await repository.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID);
      expect(partial.passkey.deleteMany).not.toHaveBeenCalled();
      expect(prisma.passkey.deleteMany).not.toHaveBeenCalled();
    });

    it('partial mode (another usable membership) keeps the push subscriptions (ALY-274.6)', async () => {
      const tx = makeTx([], 1);
      useTx(tx);

      const result = await repository.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID);

      expect(result.mode).toBe('partial');
      expect(tx.livePushSubscription.deleteMany).not.toHaveBeenCalled();
      expect(prisma.livePushSubscription.deleteMany).not.toHaveBeenCalled();
    });

    it('a failing push subscription delete aborts the deletion (the transaction rejects, nothing swallowed) (ALY-274.6)', async () => {
      const tx = makeTx([], 0);
      tx.livePushSubscription.deleteMany.mockRejectedValue(new Error('live_push_subscriptions unavailable'));
      useTx(tx);

      await expect(repository.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID)).rejects.toThrow('live_push_subscriptions unavailable');
      expect(prisma.livePushSubscription.deleteMany).not.toHaveBeenCalled();
    });

    it('takes the user row lock before the count and before any write', async () => {
      const order: string[] = [];
      const tx = makeTx(order, 0);
      useTx(tx);

      await repository.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID);

      expect(order[0]).toBe('$queryRaw:lock');
      expect(order[1]).toBe('tenantUser.count');
      expect(order.indexOf('user.update')).toBeGreaterThan(1);
      expect(order.indexOf('tenantUser.updateMany')).toBeGreaterThan(1);
      const lock = (tx.$queryRaw.mock.calls[0] as any[])[0];
      expect(sqlText(lock)).toMatch(/FROM users WHERE id = \$1 FOR UPDATE/);
      expect(lock.values).toEqual([TEST_USER_ID]);
    });

    it('partial mode also locks before the count and before the write', async () => {
      const order: string[] = [];
      const tx = makeTx(order, 2);
      useTx(tx);

      await repository.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID);

      expect(order.slice(0, 3)).toEqual(['$queryRaw:lock', 'tenantUser.count', 'tenantUser.updateMany']);
    });
  });

  // ==================== deleteInTenant() partial removal steps (ALY-214.2, D-02) ====================
  describe('deleteInTenant() partial removal (tenant A only)', () => {
    const TENANT_B = 'tenant-b-id';
    const TU_A = 'tenant-user-a-row';
    const credsA = [
      { id: 'cred-a1', user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID },
      { id: 'cred-a2', user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID },
    ];

    const makeTx = (opts: { memberships?: Array<{ id: string; status: string }>; userStatus?: string } = {}) => ({
      user: { update: jest.fn(), findFirst: jest.fn(async () => ({ status: opts.userStatus ?? 'active' })) },
      tenantUser: {
        count: jest.fn(async () => 1),
        findMany: jest.fn(async () => opts.memberships ?? [{ id: TU_A, status: 'active' }]),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
      tenantUserAccessGroup: { deleteMany: jest.fn(async () => ({ count: 2 })) },
      teamMember: { deleteMany: jest.fn(async () => ({ count: 3 })) },
      userTenantSettings: { deleteMany: jest.fn(async () => ({ count: 1 })) },
      conversation: { findMany: jest.fn(), deleteMany: jest.fn(async () => ({ count: 4 })) },
      conversationMessage: { deleteMany: jest.fn(async () => ({ count: 9 })) },
      memory: { deleteMany: jest.fn(async () => ({ count: 5 })) },
      todoItem: { deleteMany: jest.fn() },
      authPat: { deleteMany: jest.fn(async () => ({ count: 7 })) },
      accessGroupPermission: { findFirst: jest.fn(async () => null) },
      userLlmProvider: { deleteMany: jest.fn() },
      livePushSubscription: { deleteMany: jest.fn() },
      passkey: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      hookCredential: { updateManyAndReturn: jest.fn(async () => credsA), updateMany: jest.fn() },
      auditLog: { create: jest.fn(async () => ({})) },
      inviteToken: { deleteMany: jest.fn(async () => ({ count: 1 })) },
      $queryRaw: jest.fn(async () => [{ id: TEST_USER_ID }]),
      $executeRaw: jest.fn(async () => 6),
    });

    const run = async (tx: ReturnType<typeof makeTx>) => {
      prisma.user.findFirst.mockResolvedValue({ id: TEST_USER_ID, status: 'active', tenant_users: [] });
      prisma.$transaction.mockImplementation(async (fn: any) => fn(tx));
      return repository.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID);
    };

    const allCalls = (tx: ReturnType<typeof makeTx>) => JSON.stringify([
      tx.tenantUser.updateMany.mock.calls,
      tx.tenantUserAccessGroup.deleteMany.mock.calls,
      tx.teamMember.deleteMany.mock.calls,
      tx.userTenantSettings.deleteMany.mock.calls,
      tx.conversationMessage.deleteMany.mock.calls,
      tx.conversation.deleteMany.mock.calls,
      tx.memory.deleteMany.mock.calls,
      tx.authPat.deleteMany.mock.calls,
      tx.hookCredential.updateManyAndReturn.mock.calls,
      tx.inviteToken.deleteMany.mock.calls,
      tx.$executeRaw.mock.calls.map((c: any[]) => c[0].values),
    ]);

    it('runs exactly the D-02 steps, every one scoped to tenant A', async () => {
      const tx = makeTx();
      const result = await run(tx);

      expect(result.mode).toBe('partial');
      expect(tx.tenantUser.updateMany).toHaveBeenCalledWith({
        where: { user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID },
        data: expect.objectContaining({ status: 'inactive' }),
      });
      expect((tx.$executeRaw.mock.calls[0] as any[])[0].values).toEqual([TEST_TENANT_ID, TEST_USER_ID]);
      expect(tx.tenantUserAccessGroup.deleteMany).toHaveBeenCalledWith({ where: { user_id: { in: [TU_A] } } });
      expect(tx.teamMember.deleteMany).toHaveBeenCalledWith({ where: { user_id: TEST_USER_ID, team: { tenant_id: TEST_TENANT_ID } } });
      expect(tx.userTenantSettings.deleteMany).toHaveBeenCalledWith({ where: { user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID } });
      expect(tx.conversationMessage.deleteMany).toHaveBeenCalledWith({ where: { conversation: { user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID } } });
      expect(tx.conversation.deleteMany).toHaveBeenCalledWith({ where: { user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID } });
      expect(tx.memory.deleteMany).toHaveBeenCalledTimes(1);
      expect(tx.memory.deleteMany).toHaveBeenCalledWith({ where: { user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID } });
      expect(tx.inviteToken.deleteMany).toHaveBeenCalledWith({ where: { user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID } });
      // ALY-331 AC-15: a token belongs to one organization, so the tokens of A go and no other one
      expect(tx.authPat.deleteMany).toHaveBeenCalledTimes(1);
      expect(tx.authPat.deleteMany).toHaveBeenCalledWith({ where: { user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID } });
      // tenant B never appears in any statement
      expect(allCalls(tx)).not.toContain(TENANT_B);
    });

    it('never touches the user row or user-global data', async () => {
      const tx = makeTx();
      await run(tx);

      expect(tx.user.update).not.toHaveBeenCalled();
      expect(tx.todoItem.deleteMany).not.toHaveBeenCalled();
      expect(tx.livePushSubscription.deleteMany).not.toHaveBeenCalled();
      expect(tx.userLlmProvider.deleteMany).not.toHaveBeenCalled();
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('soft-revokes only tenant A hook credentials with one audit row each', async () => {
      const tx = makeTx();
      await run(tx);

      expect(tx.hookCredential.updateManyAndReturn).toHaveBeenCalledTimes(1);
      const args = (tx.hookCredential.updateManyAndReturn.mock.calls[0] as any[])[0];
      expect(args.where).toStrictEqual({ user_id: TEST_USER_ID, revoked_at: null, tenant_id: TEST_TENANT_ID });
      expect(args.data).toStrictEqual({ revoked_at: expect.any(Date), revoke_reason: 'user_deleted', revoked_by: null });
      expect(tx.auditLog.create).toHaveBeenCalledTimes(2);
      credsA.forEach((credential, index) => {
        const { data } = (tx.auditLog.create.mock.calls[index] as any[])[0];
        expect(data).toEqual(expect.objectContaining({
          action: 'HOOK_CREDENTIAL_REVOKED',
          entity_id: credential.id,
          tenant_id: TEST_TENANT_ID,
          user_id: TEST_USER_ID,
        }));
        expect(JSON.parse(data.metadata)).toStrictEqual({
          credentialId: credential.id,
          reason: 'user_deleted',
          actorUserId: null,
          tenantId: TEST_TENANT_ID,
          userId: TEST_USER_ID,
        });
      });
    });

    it('returns per-entity row counts, zero for the global-only keys', async () => {
      const result = await run(makeTx());

      expect(result.noop).toBeUndefined();
      expect(result.counts).toStrictEqual({
        tenantUsers: 1,
        kbSpaces: 6,
        accessGroupLinks: 2,
        teamMembers: 3,
        userTenantSettings: 1,
        conversationMessages: 9,
        conversations: 4,
        memories: 5,
        hookCredentials: 2,
        inviteTokens: 1,
        todoItems: 0,
        authPats: 7,
        llmProviders: 0,
      });
    });

    it('is a no-op when tenant A membership is already inactive (stale pre-check or concurrent removal)', async () => {
      const tx = makeTx({ memberships: [{ id: TU_A, status: 'inactive' }] });
      const result = await run(tx);

      expect(result.mode).toBe('partial');
      expect(result.noop).toBe(true);
      expect(Object.values(result.counts).every((n) => n === 0)).toBe(true);
      expect(tx.tenantUser.updateMany).not.toHaveBeenCalled();
      expect(tx.memory.deleteMany).not.toHaveBeenCalled();
      expect(tx.hookCredential.updateManyAndReturn).not.toHaveBeenCalled();
      expect(tx.$executeRaw).not.toHaveBeenCalled();
    });

    it('is a no-op when the user is already deleted or A has no membership row', async () => {
      for (const tx of [makeTx({ userStatus: 'deleted' }), makeTx({ memberships: [] })]) {
        const result = await run(tx);
        expect(result.noop).toBe(true);
        expect(tx.tenantUser.updateMany).not.toHaveBeenCalled();
        expect(tx.conversation.deleteMany).not.toHaveBeenCalled();
        expect(tx.inviteToken.deleteMany).not.toHaveBeenCalled();
      }
    });

    it('a failing step aborts the transaction (rejects)', async () => {
      const tx = makeTx();
      tx.teamMember.deleteMany.mockRejectedValue(new Error('team_members unavailable'));
      await expect(run(tx)).rejects.toThrow('team_members unavailable');
      expect(tx.memory.deleteMany).not.toHaveBeenCalled();
    });
  });

  // ==================== hook credential revocation on deletion (ALY-193.7, D-21, AC-18 unit side) ====================
  describe('deleteInTenant() hook credential revocation', () => {
    const OTHER_TENANT_ID = 'other-tenant-id';
    const credentials = [
      { id: 'cred-a', user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID },
      { id: 'cred-b', user_id: TEST_USER_ID, tenant_id: OTHER_TENANT_ID },
    ];

    const makeTx = (order: string[]) => ({
      user: { update: jest.fn(async () => { order.push('user.update'); return {}; }) },
      tenantUser: { updateMany: jest.fn(async () => ({})), count: jest.fn(async () => 0), findMany: jest.fn(async () => [{ status: 'active' }]) },
      conversation: { findMany: jest.fn(async () => []), deleteMany: jest.fn() },
      conversationMessage: { deleteMany: jest.fn() },
      memory: { deleteMany: jest.fn(async () => ({})) },
      todoItem: { deleteMany: jest.fn(async () => ({})) },
      authPat: { deleteMany: jest.fn(async () => ({})) },
      hookCredential: {
        updateManyAndReturn: jest.fn(async () => { order.push('hookCredential.revoke'); return credentials; }),
        updateMany: jest.fn(),
      },
      auditLog: { create: jest.fn(async () => { order.push('auditLog.create'); return {}; }) },
      accessGroupPermission: { findFirst: jest.fn(async () => null) },
      userLlmProvider: { deleteMany: jest.fn(async () => ({})) },
      livePushSubscription: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      passkey: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      inviteToken: { deleteMany: jest.fn(async () => ({})) },
      $queryRaw: jest.fn(async () => [{ present: true }]),
      $executeRaw: jest.fn(async () => 1),
    });

    const useTx = (tx: ReturnType<typeof makeTx>) => {
      prisma.user.findFirst.mockResolvedValue({ id: TEST_USER_ID, status: 'active', tenant_users: [] });
      prisma.$transaction.mockImplementation(async (fn: any) => fn(tx));
    };

    it('revokes every active credential of the user in every tenant on the tx client (reason user_deleted, no actor)', async () => {
      const order: string[] = [];
      const tx = makeTx(order);
      useTx(tx);

      await repository.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.hookCredential.updateManyAndReturn).not.toHaveBeenCalled();
      expect(tx.hookCredential.updateManyAndReturn).toHaveBeenCalledTimes(1);
      const args = (tx.hookCredential.updateManyAndReturn.mock.calls[0] as any[])[0];
      // no tenant filter: the user's credentials of every tenant
      expect(args.where).toStrictEqual({ user_id: TEST_USER_ID, revoked_at: null });
      expect(args.data).toStrictEqual({ revoked_at: expect.any(Date), revoke_reason: 'user_deleted', revoked_by: null });
      expect(args.select).toStrictEqual({ id: true, user_id: true, tenant_id: true });
      expect(order.indexOf('hookCredential.revoke')).toBeGreaterThan(order.indexOf('user.update'));
    });

    it('writes one HOOK_CREDENTIAL_REVOKED audit per revoked credential on the tx client with the 193.2 contract', async () => {
      const order: string[] = [];
      const tx = makeTx(order);
      useTx(tx);

      await repository.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID);

      expect(prisma.auditLog.create).not.toHaveBeenCalled();
      expect(tx.auditLog.create).toHaveBeenCalledTimes(2);
      const revokedAt = (tx.hookCredential.updateManyAndReturn.mock.calls[0] as any[])[0].data.revoked_at;
      credentials.forEach((credential, index) => {
        const { data } = (tx.auditLog.create.mock.calls[index] as any[])[0];
        expect(data).toStrictEqual({
          id: expect.stringMatching(/^[0-9a-f-]{36}$/),
          action: 'HOOK_CREDENTIAL_REVOKED',
          entity: 'hook_credential',
          entity_id: credential.id,
          resource: 'hook_credentials',
          tenant_id: credential.tenant_id,
          user_id: TEST_USER_ID,
          metadata: expect.any(String),
          created_at: revokedAt,
        });
        expect(JSON.parse(data.metadata)).toStrictEqual({
          credentialId: credential.id,
          reason: 'user_deleted',
          actorUserId: null,
          tenantId: credential.tenant_id,
          userId: TEST_USER_ID,
        });
      });
      expect(order.indexOf('auditLog.create')).toBeGreaterThan(order.indexOf('hookCredential.revoke'));
    });

    it('a failing credential revocation aborts the deletion (the transaction rejects)', async () => {
      const tx = makeTx([]);
      tx.hookCredential.updateManyAndReturn.mockRejectedValue(new Error('hook_credentials unavailable'));
      useTx(tx);

      await expect(repository.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID)).rejects.toThrow('hook_credentials unavailable');
      expect(tx.auditLog.create).not.toHaveBeenCalled();
    });
  });

  // ==================== KB orphaning (ALY-42.22, BR-15, D-127) ====================
  describe('personal space orphaning', () => {
    /**
     * The transaction callback receives a DISTINCT tx client, so a statement issued on the outer
     * prisma (outside the transaction) is detected: prisma.$executeRaw must never be called.
     */
    const makeTx = (order: string[]) => ({
      user: { update: jest.fn(async () => { order.push('user.update'); return { id: TEST_USER_ID, status: 'x' }; }) },
      tenantUser: { updateMany: jest.fn(async () => { order.push('tenantUser.updateMany'); return {}; }), count: jest.fn(async () => 0), findMany: jest.fn(async () => [{ status: 'active' }]) },
      conversation: { findMany: jest.fn(async () => []), deleteMany: jest.fn() },
      conversationMessage: { deleteMany: jest.fn() },
      memory: { deleteMany: jest.fn(async () => ({})) },
      todoItem: { deleteMany: jest.fn(async () => ({})) },
      authPat: { deleteMany: jest.fn(async () => ({})) },
      hookCredential: { updateManyAndReturn: jest.fn(async () => []), updateMany: jest.fn() },
      auditLog: { create: jest.fn() },
      $queryRaw: jest.fn(async () => [{ present: true }]),
      accessGroupPermission: { findFirst: jest.fn(async () => null) },
      userLlmProvider: { deleteMany: jest.fn(async () => ({})) },
      livePushSubscription: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      passkey: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      inviteToken: { deleteMany: jest.fn(async () => ({})) },
      $executeRaw: jest.fn(async (q: any) => { order.push(`$executeRaw:${/kb_spaces/.test(q.text) ? 'kb_spaces' : 'other'}`); return 1; }),
    });

    const useTx = (tx: ReturnType<typeof makeTx>) => {
      prisma.user.findFirst.mockResolvedValue({ id: TEST_USER_ID, status: 'active', tenant_users: [] }); // getByTenant (outside the tx)
      prisma.$transaction.mockImplementation(async (fn: any) => fn(tx));
    };

    it('deleteInTenant orphans on the tx client, after the user write, and never on the outer prisma', async () => {
      const order: string[] = [];
      const tx = makeTx(order);
      useTx(tx);

      await repository.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
      expect(prisma.user.update).not.toHaveBeenCalled();
      // kb_spaces orphaning on the tx client
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
      const query = (tx.$executeRaw.mock.calls[0] as any[])[0];
      expect(query.text).toMatch(/kb_spaces/);
      expect(query.values).toEqual([TEST_TENANT_ID, TEST_USER_ID]);
      expect(order.indexOf('user.update')).toBeGreaterThanOrEqual(0);
      expect(order.indexOf('$executeRaw:kb_spaces')).toBeGreaterThan(order.indexOf('user.update'));
      expect(order.indexOf('$executeRaw:kb_spaces')).toBeGreaterThan(order.indexOf('tenantUser.updateMany'));
    });

    it('a failing orphaning aborts the member deletion (the transaction rejects)', async () => {
      const tx = makeTx([]);
      tx.$executeRaw.mockRejectedValue(new Error('kb_spaces unavailable'));
      useTx(tx);
      await expect(repository.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID)).rejects.toThrow('kb_spaces unavailable');
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });

    const writable = (order: string[]) => {
      const tx: any = makeTx(order);
      tx.tenantUser.updateMany = jest.fn(async () => { order.push('tenantUser.updateMany'); return { count: 1 }; });
      tx.user.findFirst = jest.fn(async () => ({ id: TEST_USER_ID, status: 'active' }));
      return tx;
    };

    it.each(['inactive', 'suspended', 'SUSPENDED'])(
      'updateStatusInTenant to %s writes the membership then orphans on the tx client in one transaction',
      async (status) => {
        const order: string[] = [];
        const tx = writable(order);
        useTx(tx);

        await repository.updateStatusInTenant(TEST_TENANT_ID, TEST_USER_ID, status);

        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(prisma.$executeRaw).not.toHaveBeenCalled();
        expect(tx.user.update).not.toHaveBeenCalled();
        expect(order).toEqual(['tenantUser.updateMany', '$executeRaw:kb_spaces']);
        expect((tx.$executeRaw.mock.calls[0] as any[])[0].values).toEqual([TEST_TENANT_ID, TEST_USER_ID]);
      },
    );

    it('a failing orphaning rejects the deactivation (nothing swallowed, outer prisma never used)', async () => {
      const tx = writable([]);
      tx.$executeRaw.mockRejectedValue(new Error('boom'));
      useTx(tx);
      await expect(repository.updateStatusInTenant(TEST_TENANT_ID, TEST_USER_ID, 'inactive')).rejects.toThrow('boom');
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });

    it('updateStatusInTenant to active writes the membership and never touches kb_spaces', async () => {
      const order: string[] = [];
      const tx = writable(order);
      tx.tenantUser.count = jest.fn(async () => 0);
      useTx(tx);

      await repository.updateStatusInTenant(TEST_TENANT_ID, TEST_USER_ID, 'active', true, () => undefined);

      expect(tx.user.update).not.toHaveBeenCalled();
      expect(order).toEqual(['tenantUser.updateMany']);
    });
  });
});

// ALY-305 AC-10, AC-11 (D-01, D-02): what one organization sees of a person
describe('UsersRepository status in the organization', () => {
  const HERE = TEST_TENANT_ID;
  const ELSEWHERE = 'other-organization';

  interface Person {
    id: string;
    account: string;
    name?: string;
    memberships: Array<{ tenant: string; status: string }>;
  }

  const here = (...statuses: string[]) => statuses.map((status) => ({ tenant: HERE, status }));

  const PEOPLE: Person[] = [
    { id: 'member', account: 'active', memberships: here('active') },
    { id: 'deactivated', account: 'active', memberships: here('suspended') },
    { id: 'deactivated-here', account: 'active', memberships: [...here('suspended'), { tenant: ELSEWHERE, status: 'active' }] },
    { id: 'kept', account: 'active', memberships: here('suspended', 'active') },
    { id: 'invitee', account: 'invited', memberships: here('invited') },
    { id: 'deactivated-invitee', account: 'invited', memberships: here('suspended') },
    { id: 'deactivated-before', account: 'inactive', memberships: here('active') },
    { id: 'removed', account: 'active', memberships: here('inactive') },
  ];

  /**
   * Answers the person queries from PEOPLE, applying what the query states: the membership filter of the where
   * clause and the organization filter of the selected memberships. An edit really changes the stored person.
   */
  function repositoryOf() {
    const people = structuredClone(PEOPLE);
    const matching = (where: any) =>
      people.filter((person) => {
        const { tenant_id, status } = where.tenant_users?.some ?? {};
        return (
          (where.id === undefined || where.id === person.id) &&
          person.memberships.some((m) => (tenant_id === undefined || m.tenant === tenant_id) && m.status !== status?.not)
        );
      });
    const view = (person: Person, select: any) => ({
      id: person.id,
      name: person.name ?? 'Account Name',
      status: person.account,
      created_at: new Date('2026-01-01'),
      tenant_users: person.memberships
        .filter((m) => select.tenant_users.where?.tenant_id === undefined || m.tenant === select.tenant_users.where.tenant_id)
        .map(({ status }) => ({ status, name: 'Typed Name', email: 'typed@example.com', created_at: new Date('2026-01-20'), last_active_at: null, access_groups: [{ group_id: 'g1' }] })),
    });
    const prisma = {
      user: {
        findMany: jest.fn(async ({ where, select }: any) => matching(where).map((person) => view(person, select))),
        findFirst: jest.fn(async ({ where, select }: any) => matching(where).map((person) => view(person, select))[0] ?? null),
        update: jest.fn(async ({ where, data, include }: any) => {
          const person = people.find((p) => p.id === where.id)!;
          if (data.name) person.name = data.name;
          if (data.status) person.account = data.status;
          return view(person, include);
        }),
      },
      // a change of access group: the person and the group exist, the links are not what is looked at
      tenantUser: { findFirst: jest.fn(async () => ({ id: 'tu-1' })), count: jest.fn(async () => 0) },
      // the row lock of an edit
      $queryRaw: jest.fn(async () => []),
      accessGroup: { findFirst: jest.fn(async () => ({ id: 'g2' })) },
      tenantUserAccessGroup: { deleteMany: jest.fn(), create: jest.fn() },
      $transaction: jest.fn(async (work: (tx: unknown) => unknown): Promise<unknown> => work(prisma)),
    };
    return { repository: new UsersRepository(prisma as never), stored: (id: string) => people.find((p) => p.id === id)! };
  }

  const SHOWN = {
    member: 'active',
    deactivated: 'inactive',
    'deactivated-here': 'inactive',
    kept: 'active',
    invitee: 'invited',
    'deactivated-invitee': 'inactive',
    'deactivated-before': 'inactive',
  };

  it.each([false, true])('lists everybody but the removed with their status here (returnMetadata %s)', async (metadata) => {
    const users = await repositoryOf().repository.listByTenant(TEST_TENANT_ID, metadata);

    expect(Object.fromEntries(users.map((user) => [user.id, user.status]))).toEqual(SHOWN);
    // the membership status is folded into `status`, not added to the response
    for (const user of users) expect(user.tenant_users[0]).toEqual({ access_groups: [{ group_id: 'g1' }] });
  });

  it.each([false, true])('reads one person with their status here, and nothing for a removed one (returnMetadata %s)', async (metadata) => {
    const { repository } = repositoryOf();

    await expect(repository.getByTenant(TEST_TENANT_ID, 'deactivated-here', metadata)).resolves.toEqual({
      id: 'deactivated-here',
      name: 'Account Name',
      status: 'inactive',
      created_at: new Date('2026-01-20'), // of the membership here (ALY-332 D-05)
      tenant_users: [{ access_groups: [{ group_id: 'g1' }] }],
    });
    await expect(repository.getByTenant(TEST_TENANT_ID, 'removed', metadata)).resolves.toBeNull();
  });

  it('answers a change of access group with the status here', async () => {
    await expect(repositoryOf().repository.updateAccessGroupInTenant(TEST_TENANT_ID, 'deactivated', 'g2')).resolves.toMatchObject({
      status: 'inactive',
    });
  });

  it('answers an edit with the status here', async () => {
    await expect(repositoryOf().repository.updateInTenant(TEST_TENANT_ID, 'deactivated', { name: 'New' })).resolves.toMatchObject({
      name: 'New',
      status: 'inactive',
    });
  });

  it('answers 404 for an edit of a removed person and writes nothing', async () => {
    const { repository, stored } = repositoryOf();

    await expect(repository.updateInTenant(TEST_TENANT_ID, 'removed', { name: 'New' })).rejects.toThrow('users.not_found_in_tenant');

    expect(stored('removed').name).toBeUndefined();
  });
});
