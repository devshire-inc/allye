import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { SkillCorrelationService } from '../../../../modules/skills/skill-correlation.service.js';
import { SkillCorrelationsRepository } from '../../../../modules/skills/infrastructure/skill-correlations.repository.js';
import type { CorrelationWithSkills } from '../../../../modules/skills/infrastructure/skill-correlations.repository.js';

describe('SkillCorrelationService', () => {
  let service: SkillCorrelationService;
  let repository: Record<string, jest.Mock>;

  const SKILL_A_ID = 'skill-aaa';
  const SKILL_B_ID = 'skill-bbb';
  const USER_ID = 'test-user-id';

  const createCorrelationRow = (
    overrides: Partial<CorrelationWithSkills> = {},
  ): CorrelationWithSkills => ({
    id: 'corr-1',
    skill_a_id: SKILL_A_ID,
    skill_b_id: SKILL_B_ID,
    label: 'Related',
    strength: 0.7,
    created_by: USER_ID,
    created_at: new Date('2024-01-01'),
    updated_at: new Date('2024-01-02'),
    skill_a: {
      id: SKILL_A_ID,
      name: 'Skill A',
      category: 'backend',
      description: 'Desc A',
      scope: 'personal',
      tenant_id: null,
      team_id: null,
      author_id: USER_ID,
    },
    skill_b: {
      id: SKILL_B_ID,
      name: 'Skill B',
      category: 'frontend',
      description: 'Desc B',
      scope: 'personal',
      tenant_id: null,
      team_id: null,
      author_id: USER_ID,
    },
    ...overrides,
  });

  beforeEach(async () => {
    repository = {
      create: jest.fn(),
      delete: jest.fn(),
      findBySkill: jest.fn(),
      findAll: jest.fn(),
      update: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SkillCorrelationService,
        { provide: SkillCorrelationsRepository, useValue: repository },
      ],
    }).compile();

    service = module.get<SkillCorrelationService>(SkillCorrelationService);
  });

  describe('create', () => {
    it('should create correlation and map to response DTO', async () => {
      const row = createCorrelationRow();
      repository.create.mockResolvedValue(row);

      const dto = { skill_b_id: SKILL_B_ID, label: 'L', strength: 0.8 };
      const result = await service.create(USER_ID, SKILL_A_ID, dto);

      expect(repository.create).toHaveBeenCalledWith({
        skill_a_id: SKILL_A_ID,
        skill_b_id: SKILL_B_ID,
        label: 'L',
        strength: 0.8,
        created_by: USER_ID,
      });
      expect(result).toEqual({
        id: row.id,
        skillAId: row.skill_a_id,
        skillAName: row.skill_a.name,
        skillACategory: row.skill_a.category,
        skillBId: row.skill_b_id,
        skillBName: row.skill_b.name,
        skillBCategory: row.skill_b.category,
        label: row.label,
        strength: row.strength,
        createdBy: row.created_by,
        createdAt: row.created_at,
      });
    });

    it('should throw NotFoundException when correlating skill with itself', async () => {
      await expect(
        service.create(USER_ID, SKILL_A_ID, {
          skill_b_id: SKILL_A_ID,
        }),
      ).rejects.toThrow(NotFoundException);
      expect(repository.create).not.toHaveBeenCalled();
    });
  });

  describe('delete', () => {
    it('should delete via repository and return success', async () => {
      repository.delete.mockResolvedValue({});

      const result = await service.delete(SKILL_A_ID, SKILL_B_ID);

      expect(repository.delete).toHaveBeenCalledWith(SKILL_A_ID, SKILL_B_ID);
      expect(result).toEqual({ success: true });
    });
  });

  describe('getBySkill', () => {
    it('should map repository rows to response DTOs', async () => {
      const rows = [createCorrelationRow(), createCorrelationRow({ id: 'corr-2' })];
      repository.findBySkill.mockResolvedValue(rows);

      const result = await service.getBySkill(SKILL_A_ID);

      expect(repository.findBySkill).toHaveBeenCalledWith(SKILL_A_ID);
      expect(result).toHaveLength(2);
      expect(result[0].skillAId).toBe(SKILL_A_ID);
      expect(result[1].id).toBe('corr-2');
    });

    it('should return empty array when no correlations', async () => {
      repository.findBySkill.mockResolvedValue([]);

      const result = await service.getBySkill('orphan-skill');

      expect(result).toEqual([]);
    });
  });

  describe('getAll', () => {
    it('should map rows for given skill ids', async () => {
      const ids = [SKILL_A_ID, SKILL_B_ID];
      const row = createCorrelationRow();
      repository.findAll.mockResolvedValue([row]);

      const result = await service.getAll(ids);

      expect(repository.findAll).toHaveBeenCalledWith(ids);
      expect(result).toHaveLength(1);
      expect(result[0].skillBName).toBe('Skill B');
    });
  });

  describe('update', () => {
    it('should update and return mapped response', async () => {
      const row = createCorrelationRow({ label: 'Updated', strength: 0.4 });
      repository.update.mockResolvedValue(row);

      const result = await service.update(SKILL_A_ID, SKILL_B_ID, {
        label: 'Updated',
        strength: 0.4,
      });

      expect(repository.update).toHaveBeenCalledWith(SKILL_A_ID, SKILL_B_ID, {
        label: 'Updated',
        strength: 0.4,
      });
      expect(result.label).toBe('Updated');
      expect(result.strength).toBe(0.4);
    });
  });
});
