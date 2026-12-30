import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../../../../database/prisma.service.js';
import { SkillsRepository } from '../../../../../modules/skills/infrastructure/skills.repository.js';

const SKILL_ID = 'skill-1';
const USER_ID = 'maintainer-1';
const ACTOR_ID = 'owner-1';

const createPrisma = () => ({
  skill: {
    findFirst: jest.fn().mockResolvedValue({ id: SKILL_ID }),
  },
  skillMaintainerGrant: {
    findMany: jest.fn(),
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
  skillMaintainerGrantAudit: { findMany: jest.fn(), create: jest.fn(), count: jest.fn() },
  teamMember: { findUnique: jest.fn() },
  tenant: { findUnique: jest.fn() },
  tenantUser: { findFirst: jest.fn() },
  $transaction: jest.fn(),
  $queryRaw: jest.fn().mockResolvedValue([]),
});

describe('SkillsRepository maintainer grants', () => {
  let repository: SkillsRepository;
  let prisma: ReturnType<typeof createPrisma>;

  beforeEach(async () => {
    prisma = createPrisma();
    prisma.$transaction.mockImplementation(async (callback) => callback(prisma));
    const module: TestingModule = await Test.createTestingModule({
      providers: [SkillsRepository, { provide: PrismaService, useValue: prisma }],
    }).compile();
    repository = module.get(SkillsRepository);
  });

  it('finds the active editor grant deterministically by resource and subject', async () => {
    const active = {
      id: 'grant-1', skill_id: SKILL_ID, user_id: USER_ID, granted_by: ACTOR_ID,
      created_at: new Date('2026-09-01T00:00:00.000Z'), revoked_at: null,
    };
    prisma.skillMaintainerGrant.findFirst.mockResolvedValue(active);

    await expect(repository.findActiveEditorGrant(SKILL_ID, USER_ID)).resolves.toBe(active);
    await expect(repository.hasActiveEditorGrant(SKILL_ID, USER_ID)).resolves.toBe(true);
    expect(prisma.skillMaintainerGrant.findFirst).toHaveBeenCalledWith({
      where: { skill_id: SKILL_ID, user_id: USER_ID, revoked_at: null },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        skill_id: true,
        user_id: true,
        granted_by: true,
        created_at: true,
        revoked_at: true,
      },
    });
  });

  it('creates and audits an explicit editor grant', async () => {
    prisma.skillMaintainerGrant.findUnique.mockResolvedValue(null);
    prisma.skillMaintainerGrant.create.mockResolvedValue({
      id: 'grant-1', skill_id: SKILL_ID, user_id: USER_ID, granted_by: ACTOR_ID,
      revoked_at: null,
    });

    await repository.grantMaintainer(SKILL_ID, USER_ID, ACTOR_ID);

    expect(prisma.$queryRaw).toHaveBeenCalled();
    expect(prisma.$queryRaw.mock.calls.map((call) => call[1])).toEqual([
      SKILL_ID,
      `${SKILL_ID}:${USER_ID}`,
    ]);
    expect(prisma.skillMaintainerGrant.create).toHaveBeenCalledWith({
      data: { skill_id: SKILL_ID, user_id: USER_ID, granted_by: ACTOR_ID },
    });
    expect(prisma.skillMaintainerGrantAudit.create).toHaveBeenCalledWith({
      data: {
        skill_id: SKILL_ID,
        maintainer_user_id: USER_ID,
        actor_user_id: ACTOR_ID,
        action: 'grant',
      },
    });
  });

  it('rejects a grant after soft discard while holding only the shared skill lock', async () => {
    prisma.skill.findFirst.mockResolvedValue(null);

    await expect(
      repository.grantMaintainer(SKILL_ID, USER_ID, ACTOR_ID),
    ).rejects.toThrow('Inactive skills cannot change maintainer grants');
    expect(prisma.$queryRaw.mock.calls.map((call) => call[1])).toEqual([
      SKILL_ID,
    ]);
    expect(prisma.skillMaintainerGrant.create).not.toHaveBeenCalled();
    expect(prisma.skillMaintainerGrantAudit.create).not.toHaveBeenCalled();
  });

  it('is idempotent when granting an active row again', async () => {
    const active = {
      id: 'grant-1', skill_id: SKILL_ID, user_id: USER_ID, granted_by: ACTOR_ID,
      revoked_at: null,
    };
    prisma.skillMaintainerGrant.findUnique.mockResolvedValue(active);

    await expect(repository.grantMaintainer(SKILL_ID, USER_ID, ACTOR_ID)).resolves.toBe(active);
    expect(prisma.skillMaintainerGrant.create).not.toHaveBeenCalled();
    expect(prisma.skillMaintainerGrant.update).not.toHaveBeenCalled();
    expect(prisma.skillMaintainerGrantAudit.create).not.toHaveBeenCalled();
  });

  it('soft-revokes and audits an active grant, then makes repeat revoke a no-op', async () => {
    const active = {
      id: 'grant-1', skill_id: SKILL_ID, user_id: USER_ID, granted_by: ACTOR_ID,
      revoked_at: null,
    };
    const revoked = { ...active, revoked_at: new Date(), revoked_by: ACTOR_ID };
    prisma.skillMaintainerGrant.findUnique
      .mockResolvedValueOnce(active)
      .mockResolvedValueOnce(revoked);
    prisma.skillMaintainerGrant.update.mockResolvedValue(revoked);

    await expect(repository.revokeMaintainer(SKILL_ID, USER_ID, ACTOR_ID)).resolves.toBe(revoked);
    await expect(repository.revokeMaintainer(SKILL_ID, USER_ID, ACTOR_ID)).resolves.toBe(revoked);
    expect(prisma.skillMaintainerGrantAudit.create).toHaveBeenCalledTimes(1);
    expect(prisma.$queryRaw.mock.calls.map((call) => call[1])).toEqual([
      SKILL_ID,
      `${SKILL_ID}:${USER_ID}`,
      SKILL_ID,
      `${SKILL_ID}:${USER_ID}`,
    ]);
  });

  it('serializes concurrent first grants and emits one audit event', async () => {
    let current: any = null;
    let tail: Promise<void> = Promise.resolve();
    prisma.$transaction.mockImplementation(async (callback) => {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      try {
        return await callback(prisma);
      } finally {
        release();
      }
    });
    prisma.skillMaintainerGrant.findUnique.mockImplementation(async () => current);
    prisma.skillMaintainerGrant.create.mockImplementation(async () => {
      current = {
        id: 'grant-1', skill_id: SKILL_ID, user_id: USER_ID,
        granted_by: ACTOR_ID, revoked_at: null,
      };
      return current;
    });

    await Promise.all([
      repository.grantMaintainer(SKILL_ID, USER_ID, ACTOR_ID),
      repository.grantMaintainer(SKILL_ID, USER_ID, ACTOR_ID),
    ]);

    expect(prisma.skillMaintainerGrantAudit.create).toHaveBeenCalledTimes(1);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(4);
  });


  it('derives organization ownership from the tenant owner, not skill author', async () => {
    prisma.tenant.findUnique.mockResolvedValue({ user_id: ACTOR_ID });

    await expect(repository.isSkillContainerOwner({
      scope: 'organization', tenant_id: 'tenant-1', team_id: null, author_id: 'historical-author',
    }, ACTOR_ID, 'tenant-1', null)).resolves.toBe(true);
  });

  it('accepts only the explicit selected-team owner role, not an admin membership', async () => {
    prisma.teamMember.findUnique.mockResolvedValue({
      role: 'admin', team: { tenant_id: 'tenant-1' },
    });

    await expect(repository.isSkillContainerOwner({
      scope: 'team', tenant_id: 'tenant-1', team_id: 'team-1', author_id: 'historical-author',
    }, ACTOR_ID, 'tenant-1', 'team-1')).resolves.toBe(false);

    prisma.teamMember.findUnique.mockResolvedValue({
      role: 'owner', team: { tenant_id: 'tenant-1' },
    });
    await expect(repository.isSkillContainerOwner({
      scope: 'team', tenant_id: 'tenant-1', team_id: 'team-1', author_id: 'historical-author',
    }, ACTOR_ID, 'tenant-1', 'team-1')).resolves.toBe(true);
  });

  it('rejects team ownership when the selected team does not match', async () => {
    await expect(repository.isSkillContainerOwner({
      scope: 'team', tenant_id: 'tenant-1', team_id: 'team-1', author_id: ACTOR_ID,
    }, ACTOR_ID, 'tenant-1', 'team-2')).resolves.toBe(false);
    expect(prisma.teamMember.findUnique).not.toHaveBeenCalled();
  });

  it('requires an active team membership while keeping edit authority separate', async () => {
    prisma.teamMember.findUnique.mockResolvedValue({ team: { tenant_id: 'tenant-1' } });

    await expect(repository.isMaintainerTargetValid({
      scope: 'team', tenant_id: 'tenant-1', team_id: 'team-1',
    }, USER_ID)).resolves.toBe(true);
    expect(prisma.teamMember.findUnique).toHaveBeenCalledWith({
      where: { user_id_team_id: { user_id: USER_ID, team_id: 'team-1' } },
      select: { team: { select: { tenant_id: true } } },
    });
  });
});
