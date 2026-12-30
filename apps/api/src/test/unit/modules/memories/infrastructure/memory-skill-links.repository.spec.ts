import { Test, TestingModule } from '@nestjs/testing';
import { MemorySkillLinksRepository } from '../../../../../modules/memories/infrastructure/memory-skill-links.repository.js';
import { PrismaService } from '../../../../../database/prisma.service.js';

describe('MemorySkillLinksRepository', () => {
  let repository: MemorySkillLinksRepository;
  let prisma: {
    memorySkillLink: {
      findUnique: jest.Mock;
      deleteMany: jest.Mock;
      findMany: jest.Mock;
      updateMany: jest.Mock;
    };
    $queryRaw: jest.Mock;
    $executeRaw: jest.Mock;
  };

  const MEMORY_ID = 'mem-1';
  const SKILL_ID = 'skill-1';
  const USER_ID = 'user-1';

  beforeEach(async () => {
    prisma = {
      memorySkillLink: {
        findUnique: jest.fn(),
        deleteMany: jest.fn(),
        findMany: jest.fn(),
        updateMany: jest.fn(),
      },
      $queryRaw: jest.fn(),
      $executeRaw: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MemorySkillLinksRepository,
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();

    repository = module.get<MemorySkillLinksRepository>(
      MemorySkillLinksRepository,
    );
  });

  const sqlOf = (mock: jest.Mock, call = 0) => {
    const q = mock.mock.calls[call][0];
    return { text: (q.strings as string[]).join('?'), values: q.values as unknown[] };
  };

  describe('create (actor guard)', () => {
    it('inserts only for a memory authored by the actor, joining the skill row', async () => {
      prisma.$executeRaw.mockResolvedValue(1);
      prisma.memorySkillLink.findUnique.mockResolvedValue({ id: 'l1' });

      const out = await repository.create(USER_ID, 'ten-1', {
        memory_id: MEMORY_ID,
        skill_id: SKILL_ID,
        relation_type: 'uses',
        strength: 0.8,
        created_by: USER_ID,
      });

      const { text, values } = sqlOf(prisma.$executeRaw);
      expect(text).toMatch(/m\.user_id = \?/);
      expect(text).toMatch(/JOIN skills s ON s\.id = \?/);
      expect(text).toMatch(/ON CONFLICT \(memory_id, skill_id\) DO UPDATE/);
      expect(values).toEqual(expect.arrayContaining([USER_ID, MEMORY_ID, SKILL_ID, 'uses', 0.8]));
      expect(out).toEqual({ id: 'l1' });
    });

    it('uses defaults for relation_type and strength', async () => {
      prisma.$executeRaw.mockResolvedValue(1);
      prisma.memorySkillLink.findUnique.mockResolvedValue({});

      await repository.create(USER_ID, 'ten-1', { memory_id: MEMORY_ID, skill_id: SKILL_ID, created_by: USER_ID });

      expect(sqlOf(prisma.$executeRaw).values).toEqual(expect.arrayContaining(['references', 0.5]));
    });

    it('returns null and reads nothing back when no row was written (not the author / no skill)', async () => {
      prisma.$executeRaw.mockResolvedValue(0);

      const out = await repository.create('someone-else', 'ten-1', {
        memory_id: MEMORY_ID,
        skill_id: SKILL_ID,
        created_by: 'someone-else',
      });

      expect(out).toBeNull();
      expect(prisma.memorySkillLink.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('delete (actor guard)', () => {
    it('deletes by memory+skill only when the memory is authored by the actor, returning the count', async () => {
      prisma.memorySkillLink.deleteMany.mockResolvedValue({ count: 0 });

      const out = await repository.delete(USER_ID, 'ten-1', MEMORY_ID, SKILL_ID);

      expect(prisma.memorySkillLink.deleteMany).toHaveBeenCalledWith({
        where: { memory_id: MEMORY_ID, skill_id: SKILL_ID, memory: { user_id: USER_ID, tenant_id: 'ten-1' } },
      });
      expect(out).toEqual({ count: 0 });
    });
  });

  describe('findByMemory', () => {
    it('should findMany ordered by strength desc', async () => {
      prisma.memorySkillLink.findMany.mockResolvedValue([]);

      await repository.findByMemory(MEMORY_ID);

      expect(prisma.memorySkillLink.findMany).toHaveBeenCalledWith({
        where: { memory_id: MEMORY_ID },
        include: {
          skill: {
            select: {
              id: true,
              name: true,
              category: true,
              description: true,
              slug: true,
            },
          },
        },
        orderBy: { strength: 'desc' },
      });
    });
  });

  describe('findBySkillVisible', () => {
    const scope = { userId: USER_ID, tenantId: 'ten-1', teamIds: ['team-1'] };

    it('joins the memory side through the shared visibility fragment and hides archived rows', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findBySkillVisible(scope, SKILL_ID);

      const { text, values } = sqlOf(prisma.$queryRaw);
      expect(text).toMatch(/JOIN memories m ON m\.id = msl\.memory_id/);
      expect(text).toMatch(/m\.archived_at IS NULL/);
      expect(text).toMatch(/m\.scope = 'personal' AND m\.user_id = \?/);
      expect(text).toMatch(/m\.invalidated_at IS NULL/);
      expect(values).toEqual(expect.arrayContaining([SKILL_ID, USER_ID, 'ten-1']));
    });

    it('does not select the author id or created_by', async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      await repository.findBySkillVisible(scope, SKILL_ID);
      const select = sqlOf(prisma.$queryRaw).text.split('FROM memory_skill_links')[0];
      expect(select).not.toMatch(/created_by|m\.user_id/);
    });
  });

  describe('findByMemories', () => {
    it('should return [] when memoryIds empty', async () => {
      const out = await repository.findByMemories([], USER_ID, 'ten-1');
      expect(out).toEqual([]);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('should delegate to prisma.$queryRaw for batch fetch', async () => {
      const rawRows = [
        {
          memory_id: MEMORY_ID,
          skill_id: SKILL_ID,
          skill_name: 'S',
          skill_category: 'backend',
          relation_type: 'references',
          strength: 0.5,
        },
      ];
      prisma.$queryRaw.mockResolvedValue(rawRows);

      const result = await repository.findByMemories([MEMORY_ID], USER_ID, 'ten-1');

      expect(prisma.$queryRaw).toHaveBeenCalledWith(expect.any(Object));
      expect(result).toEqual(rawRows);
    });
  });

  describe('findBySkills', () => {
    it('should return [] when skillIds empty', async () => {
      const out = await repository.findBySkills([], USER_ID, 'ten-1');
      expect(out).toEqual([]);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('should query raw for skill ids', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      await repository.findBySkills([SKILL_ID], USER_ID, 'ten-1');

      expect(prisma.$queryRaw).toHaveBeenCalledWith(expect.any(Object));
    });
  });

  describe('updateStrength (actor guard)', () => {
    it('updates only a link whose memory is authored by the actor, returning the count', async () => {
      prisma.memorySkillLink.updateMany.mockResolvedValue({ count: 1 });

      const out = await repository.updateStrength(USER_ID, 'ten-1', MEMORY_ID, SKILL_ID, 0.33);

      expect(prisma.memorySkillLink.updateMany).toHaveBeenCalledWith({
        where: { memory_id: MEMORY_ID, skill_id: SKILL_ID, memory: { user_id: USER_ID, tenant_id: 'ten-1' } },
        data: { strength: 0.33 },
      });
      expect(out).toEqual({ count: 1 });
    });
  });

  describe('createMany (actor guard)', () => {
    it('returns count 0 when inputs are empty', async () => {
      const out = await repository.createMany(USER_ID, 'ten-1', []);
      expect(out).toEqual({ count: 0 });
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });

    it('writes only for memories authored by the actor and skills that exist, never overwriting', async () => {
      prisma.$executeRaw.mockResolvedValue(2);

      const result = await repository.createMany(USER_ID, 'ten-1', [
        { memory_id: MEMORY_ID, skill_id: SKILL_ID, created_by: 'system' },
        { memory_id: 'mem-2', skill_id: SKILL_ID, relation_type: 'uses', strength: 0.7, created_by: 'system' },
      ]);

      const { text, values } = sqlOf(prisma.$executeRaw);
      expect(text).toMatch(/JOIN memories m ON m\.id = i\.memory_id AND m\.user_id = \?/);
      expect(text).toMatch(/JOIN skills s ON s\.id = i\.skill_id/);
      expect(text).toMatch(/ON CONFLICT \(memory_id, skill_id\) DO NOTHING/);
      expect(values).toEqual(
        expect.arrayContaining([USER_ID, [MEMORY_ID, 'mem-2'], [SKILL_ID, SKILL_ID], ['references', 'uses'], [0.5, 0.7]]),
      );
      expect(result.count).toBe(2);
    });
  });
});
