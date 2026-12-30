import { Test, TestingModule } from '@nestjs/testing';
import { SkillCorrelationsRepository } from '../../../../../modules/skills/infrastructure/skill-correlations.repository.js';
import { PrismaService } from '../../../../../database/prisma.service.js';

describe('SkillCorrelationsRepository', () => {
  let repository: SkillCorrelationsRepository;
  let prisma: {
    skillCorrelation: {
      upsert: jest.Mock;
      delete: jest.Mock;
      findMany: jest.Mock;
      update: jest.Mock;
    };
  };

  const SKILL_A = 'skill-a-id';
  const SKILL_B = 'skill-b-id';

  beforeEach(async () => {
    prisma = {
      skillCorrelation: {
        upsert: jest.fn(),
        delete: jest.fn(),
        findMany: jest.fn(),
        update: jest.fn(),
      },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SkillCorrelationsRepository,
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();

    repository = module.get<SkillCorrelationsRepository>(
      SkillCorrelationsRepository,
    );
  });

  describe('create', () => {
    it('should upsert with lexicographically ordered pair when skill_a > skill_b', async () => {
      // 'zzz' > 'aaa' — normalize swaps to [aaa, zzz]
      prisma.skillCorrelation.upsert.mockResolvedValue({});

      await repository.create({
        skill_a_id: 'skill-zzz',
        skill_b_id: 'skill-aaa',
        label: 'x',
        strength: 0.6,
        created_by: 'user-1',
      });

      expect(prisma.skillCorrelation.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            skill_a_id_skill_b_id: {
              skill_a_id: 'skill-aaa',
              skill_b_id: 'skill-zzz',
            },
          },
          create: expect.objectContaining({
            skill_a_id: 'skill-aaa',
            skill_b_id: 'skill-zzz',
            label: 'x',
            strength: 0.6,
            created_by: 'user-1',
          }),
        }),
      );
    });

    it('should use default label and strength when omitted', async () => {
      prisma.skillCorrelation.upsert.mockResolvedValue({});

      await repository.create({
        skill_a_id: SKILL_A,
        skill_b_id: SKILL_B,
        created_by: 'user-1',
      });

      expect(prisma.skillCorrelation.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            label: '',
            strength: 0.5,
          }),
        }),
      );
    });
  });

  describe('delete', () => {
    it('should normalize ids before delete', async () => {
      prisma.skillCorrelation.delete.mockResolvedValue({});

      await repository.delete('skill-zzz', 'skill-aaa');

      expect(prisma.skillCorrelation.delete).toHaveBeenCalledWith({
        where: {
          skill_a_id_skill_b_id: {
            skill_a_id: 'skill-aaa',
            skill_b_id: 'skill-zzz',
          },
        },
      });
    });
  });

  describe('findBySkill', () => {
    it('should findMany with OR on skill ids and order by strength desc', async () => {
      prisma.skillCorrelation.findMany.mockResolvedValue([]);

      await repository.findBySkill(SKILL_A);

      expect(prisma.skillCorrelation.findMany).toHaveBeenCalledWith({
        where: { OR: [{ skill_a_id: SKILL_A }, { skill_b_id: SKILL_A }] },
        include: expect.any(Object),
        orderBy: { strength: 'desc' },
      });
    });
  });

  describe('findAll', () => {
    it('should return [] when skillIds is empty without calling prisma', async () => {
      const result = await repository.findAll([]);

      expect(result).toEqual([]);
      expect(prisma.skillCorrelation.findMany).not.toHaveBeenCalled();
    });

    it('should query with IN filters when skill ids provided', async () => {
      prisma.skillCorrelation.findMany.mockResolvedValue([]);

      await repository.findAll([SKILL_A, SKILL_B]);

      expect(prisma.skillCorrelation.findMany).toHaveBeenCalledWith({
        where: {
          OR: [
            { skill_a_id: { in: [SKILL_A, SKILL_B] } },
            { skill_b_id: { in: [SKILL_A, SKILL_B] } },
          ],
        },
        include: expect.any(Object),
        orderBy: { strength: 'desc' },
      });
    });
  });

  describe('update', () => {
    it('should normalize ids and pass data to update', async () => {
      prisma.skillCorrelation.update.mockResolvedValue({});

      await repository.update('skill-zzz', 'skill-aaa', {
        label: 'new',
        strength: 0.2,
      });

      expect(prisma.skillCorrelation.update).toHaveBeenCalledWith({
        where: {
          skill_a_id_skill_b_id: {
            skill_a_id: 'skill-aaa',
            skill_b_id: 'skill-zzz',
          },
        },
        data: { label: 'new', strength: 0.2 },
        include: expect.any(Object),
      });
    });
  });
});
