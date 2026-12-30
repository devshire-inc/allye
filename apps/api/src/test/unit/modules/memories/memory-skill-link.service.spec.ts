import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { MemorySkillLinkService } from '../../../../modules/memories/memory-skill-link.service.js';
import { MemoriesRepository } from '../../../../modules/memories/infrastructure/memories.repository.js';
import { MemoriesService } from '../../../../modules/memories/memories.service.js';
import { MemorySkillLinksRepository } from '../../../../modules/memories/infrastructure/memory-skill-links.repository.js';
import { SkillsService } from '../../../../modules/skills/skills.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { TEST_USER_ID } from '../../../factories.js';

describe('MemorySkillLinkService', () => {
  let service: MemorySkillLinkService;
  let memoriesRepo: Record<string, jest.Mock>;
  let memoriesService: { requireOwned: jest.Mock };
  const SCOPE = { userId: TEST_USER_ID, tenantId: 'ten-1', teamIds: ['team-1'] };
  let skillLinksRepo: {
    create: jest.Mock;
    delete: jest.Mock;
    findByMemory: jest.Mock;
    findBySkillVisible: jest.Mock;
    updateStrength: jest.Mock;
    createMany: jest.Mock;
  };
  let skillsService: { canReadSkill: jest.Mock };
  let prisma: { $queryRaw: jest.Mock };

  const MEMORY_ID = 'mem-1';
  const SKILL_ID = 'skill-1';

  const mockMemory = { id: MEMORY_ID, title: 'T', user_id: TEST_USER_ID };

  const mockLinkWithSkill = (overrides: Record<string, unknown> = {}) => ({
    id: 'link-1',
    memory_id: MEMORY_ID,
    skill_id: SKILL_ID,
    relation_type: 'references',
    strength: 0.5,
    created_by: TEST_USER_ID,
    created_at: new Date('2024-01-01'),
    updated_at: new Date('2024-01-02'),
    skill: {
      id: SKILL_ID,
      name: 'Skill Name',
      category: 'backend',
      description: 'desc',
      slug: 'skill-name',
    },
    ...overrides,
  });

  beforeEach(async () => {
    memoriesRepo = {
      getOwned: jest.fn(),
    };

    memoriesService = { requireOwned: jest.fn().mockResolvedValue(mockMemory) };

    skillLinksRepo = {
      create: jest.fn(),
      delete: jest.fn(),
      findByMemory: jest.fn(),
      findBySkillVisible: jest.fn(),
      updateStrength: jest.fn(),
      createMany: jest.fn(),
    };
    skillsService = { canReadSkill: jest.fn().mockResolvedValue(true) };
    prisma = { $queryRaw: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MemorySkillLinkService,
        { provide: MemoriesRepository, useValue: memoriesRepo },
        { provide: MemorySkillLinksRepository, useValue: skillLinksRepo },
        { provide: MemoriesService, useValue: memoriesService },
        { provide: SkillsService, useValue: skillsService },
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();

    service = module.get<MemorySkillLinkService>(MemorySkillLinkService);
  });

  describe('createLink', () => {
    it('should throw NotFoundException when memory does not exist', async () => {
      memoriesService.requireOwned.mockRejectedValue(new NotFoundException('memories.not_found'));

      await expect(
        service.createLink(SCOPE, MEMORY_ID, {
          skill_id: SKILL_ID,
        }),
      ).rejects.toThrow(NotFoundException);
      expect(skillLinksRepo.create).not.toHaveBeenCalled();
    });

    it('should create link and map response', async () => {
      const link = mockLinkWithSkill();
      skillLinksRepo.create.mockResolvedValue(link);

      const result = await service.createLink(SCOPE, MEMORY_ID, {
        skill_id: SKILL_ID,
        relation_type: 'uses',
        strength: 0.8,
      });

      expect(memoriesService.requireOwned).toHaveBeenCalledWith(SCOPE, MEMORY_ID);
      expect(skillLinksRepo.create).toHaveBeenCalledWith(TEST_USER_ID, 'ten-1', {
        memory_id: MEMORY_ID,
        skill_id: SKILL_ID,
        relation_type: 'uses',
        strength: 0.8,
        created_by: TEST_USER_ID,
      });
      expect(result).toEqual({
        id: link.id,
        memoryId: link.memory_id,
        skillId: link.skill_id,
        skillName: link.skill.name,
        skillCategory: link.skill.category,
        skillDescription: link.skill.description,
        relationType: link.relation_type,
        strength: link.strength,
        createdBy: link.created_by,
        createdAt: link.created_at,
      });
    });
  });

  describe('createLink skill access (ALY-36.13, AC-20)', () => {
    const missingOrHidden = async () => {
      skillsService.canReadSkill.mockResolvedValue(false);
      return service
        .createLink(SCOPE, MEMORY_ID, { skill_id: SKILL_ID })
        .catch((e) => e);
    };

    it('an unviewable skill is a 404 with the skills.not_found key and nothing is written', async () => {
      const err = await missingOrHidden();
      expect(err).toBeInstanceOf(NotFoundException);
      expect(err.getResponse()).toMatchObject({ message: 'memories.skill_not_found' });
      expect(skillLinksRepo.create).not.toHaveBeenCalled();
    });

    it('hidden and nonexistent skills are indistinguishable (same status and body)', async () => {
      const hidden = await missingOrHidden();
      skillLinksRepo.create.mockResolvedValue(null);
      skillsService.canReadSkill.mockResolvedValue(true);
      const raced = await service
        .createLink(SCOPE, MEMORY_ID, { skill_id: 'other' })
        .catch((e) => e);
      expect(raced.getStatus()).toBe(hidden.getStatus());
      expect(raced.getResponse()).toEqual(hidden.getResponse());
    });

    it('checks the memory first (a non-author never learns about the skill)', async () => {
      memoriesService.requireOwned.mockRejectedValue(new ForbiddenException('memories.forbidden'));
      await expect(service.createLink(SCOPE, MEMORY_ID, { skill_id: SKILL_ID })).rejects.toThrow(
        ForbiddenException,
      );
      expect(skillsService.canReadSkill).not.toHaveBeenCalled();
    });

    it('asks the skills module with the caller identity', async () => {
      skillLinksRepo.create.mockResolvedValue(mockLinkWithSkill());
      await service.createLink(SCOPE, MEMORY_ID, { skill_id: SKILL_ID });
      expect(skillsService.canReadSkill).toHaveBeenCalledWith(
        SKILL_ID,
        expect.objectContaining({ userId: TEST_USER_ID, tenantId: 'ten-1', teamIds: ['team-1'] }),
      );
    });
  });

  describe('deleteLink', () => {
    it('should throw when memory missing', async () => {
      memoriesService.requireOwned.mockRejectedValue(new NotFoundException('memories.not_found'));

      await expect(
        service.deleteLink(SCOPE, MEMORY_ID, SKILL_ID),
      ).rejects.toThrow(NotFoundException);
      expect(skillLinksRepo.delete).not.toHaveBeenCalled();
    });

    it('should delete and return success', async () => {
      skillLinksRepo.delete.mockResolvedValue({});

      const result = await service.deleteLink(
        SCOPE,
        MEMORY_ID,
        SKILL_ID,
      );

      expect(skillLinksRepo.delete).toHaveBeenCalledWith(TEST_USER_ID, 'ten-1', MEMORY_ID, SKILL_ID);
      expect(result).toEqual({ success: true });
    });
  });

  describe('getMemorySkillLinks', () => {
    it('should throw when memory missing', async () => {
      memoriesRepo.getOwned.mockResolvedValue(null);

      await expect(
        service.getMemorySkillLinks(SCOPE, MEMORY_ID),
      ).rejects.toThrow(NotFoundException);
    });

    it('should map links from repository', async () => {
      memoriesRepo.getOwned.mockResolvedValue(mockMemory);
      const link = mockLinkWithSkill();
      skillLinksRepo.findByMemory.mockResolvedValue([link]);

      const result = await service.getMemorySkillLinks(SCOPE, MEMORY_ID);

      expect(skillLinksRepo.findByMemory).toHaveBeenCalledWith(MEMORY_ID);
      expect(result).toHaveLength(1);
      expect(result[0].memoryId).toBe(MEMORY_ID);
    });

    it('filters links to skills the caller can no longer view', async () => {
      memoriesRepo.getOwned.mockResolvedValue(mockMemory);
      skillLinksRepo.findByMemory.mockResolvedValue([
        mockLinkWithSkill({ id: 'l-ok', skill_id: 'ok' }),
        mockLinkWithSkill({ id: 'l-hidden', skill_id: 'hidden' }),
      ]);
      skillsService.canReadSkill.mockImplementation(async (id: string) => id === 'ok');

      const result = await service.getMemorySkillLinks(SCOPE, MEMORY_ID);

      expect(result.map((l) => l.id)).toEqual(['l-ok']);
    });
  });

  describe('getSkillMemoryLinks (ALY-36.13, AC-20)', () => {
    const row = {
      id: 'link-1',
      memory_id: MEMORY_ID,
      skill_id: SKILL_ID,
      relation_type: 'similar',
      strength: 0.6,
      created_at: new Date(),
      memory_title: 'Mem title',
      memory_tags: ['a', 'b'],
    };

    it('checks skill access FIRST: an unviewable skill is the 404 skill_not_found and nothing is listed', async () => {
      skillsService.canReadSkill.mockResolvedValue(false);

      const err = await service.getSkillMemoryLinks(SCOPE, SKILL_ID).catch((e) => e);

      expect(err).toBeInstanceOf(NotFoundException);
      expect(err.getResponse()).toMatchObject({ message: 'memories.skill_not_found' });
      expect(skillLinksRepo.findBySkillVisible).not.toHaveBeenCalled();
    });

    it('lists through the visibility-scoped repository query and maps without author identity', async () => {
      skillLinksRepo.findBySkillVisible.mockResolvedValue([row]);

      const result = await service.getSkillMemoryLinks(SCOPE, SKILL_ID);

      expect(skillLinksRepo.findBySkillVisible).toHaveBeenCalledWith(SCOPE, SKILL_ID);
      expect(result).toEqual([
        {
          id: row.id,
          memoryId: row.memory_id,
          skillId: row.skill_id,
          memoryTitle: 'Mem title',
          memoryTags: ['a', 'b'],
          relationType: row.relation_type,
          strength: row.strength,
          createdAt: row.created_at,
        },
      ]);
    });

    it('defaults memoryTags to [] when tags are null', async () => {
      skillLinksRepo.findBySkillVisible.mockResolvedValue([
        { ...row, memory_title: null, memory_tags: null },
      ]);
      const result = await service.getSkillMemoryLinks(SCOPE, SKILL_ID);
      expect(result[0].memoryTags).toEqual([]);
    });
  });

  describe('updateStrength', () => {
    it('should throw when memory missing', async () => {
      memoriesService.requireOwned.mockRejectedValue(new NotFoundException('memories.not_found'));

      await expect(
        service.updateStrength(SCOPE, MEMORY_ID, SKILL_ID, 0.9),
      ).rejects.toThrow(NotFoundException);
    });

    it('should update strength and return success', async () => {
      skillLinksRepo.updateStrength.mockResolvedValue({});

      const result = await service.updateStrength(
        SCOPE,
        MEMORY_ID,
        SKILL_ID,
        0.75,
      );

      expect(skillLinksRepo.updateStrength).toHaveBeenCalledWith(
        TEST_USER_ID, 'ten-1',
        MEMORY_ID,
        SKILL_ID,
        0.75,
      );
      expect(result).toEqual({ success: true });
    });
  });

  describe('author-only mutations (ALY-36 AC-03)', () => {
    beforeEach(() => {
      memoriesService.requireOwned.mockRejectedValue(
        new ForbiddenException('memories.forbidden'),
      );
    });

    it('createLink: 403 and no link written for a non-author', async () => {
      await expect(
        service.createLink(SCOPE, MEMORY_ID, { skill_id: SKILL_ID }),
      ).rejects.toThrow(ForbiddenException);
      expect(skillLinksRepo.create).not.toHaveBeenCalled();
    });

    it('deleteLink: 403 and nothing deleted for a non-author', async () => {
      await expect(service.deleteLink(SCOPE, MEMORY_ID, SKILL_ID)).rejects.toThrow(
        ForbiddenException,
      );
      expect(skillLinksRepo.delete).not.toHaveBeenCalled();
    });

    it('updateStrength: 403 and nothing updated for a non-author', async () => {
      await expect(
        service.updateStrength(SCOPE, MEMORY_ID, SKILL_ID, 0.9),
      ).rejects.toThrow(ForbiddenException);
      expect(skillLinksRepo.updateStrength).not.toHaveBeenCalled();
    });
  });

  describe('autoLinkSkills', () => {
    it('should return 0 when memoryTags is empty', async () => {
      const n = await service.autoLinkSkills(SCOPE, MEMORY_ID, []);
      expect(n).toBe(0);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('should return 0 when raw query returns no skills', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      const n = await service.autoLinkSkills(SCOPE, MEMORY_ID, ['react']);

      expect(prisma.$queryRaw).toHaveBeenCalled();
      expect(skillLinksRepo.createMany).not.toHaveBeenCalled();
      expect(n).toBe(0);
    });

    it('should return 0 when all matching skills have shared_count 0', async () => {
      prisma.$queryRaw.mockResolvedValue([{ id: 's1', name: 'A', shared_count: 0 }]);

      const n = await service.autoLinkSkills(SCOPE, MEMORY_ID, ['x']);

      expect(skillLinksRepo.createMany).not.toHaveBeenCalled();
      expect(n).toBe(0);
    });

    it('should createMany as the actor with computed strength and return count', async () => {
      prisma.$queryRaw.mockResolvedValue([
        { id: 's1', name: 'React', shared_count: 2 },
        { id: 's2', name: 'Other', shared_count: 1 },
      ]);
      skillLinksRepo.createMany.mockResolvedValue({ count: 2 });

      const n = await service.autoLinkSkills(SCOPE, MEMORY_ID, ['react']);

      expect(skillLinksRepo.createMany).toHaveBeenCalledWith(TEST_USER_ID, 'ten-1', [
        {
          memory_id: MEMORY_ID,
          skill_id: 's1',
          relation_type: 'references',
          strength: Math.min(0.3 + 2 * 0.15, 0.9),
          created_by: 'system',
        },
        {
          memory_id: MEMORY_ID,
          skill_id: 's2',
          relation_type: 'references',
          strength: Math.min(0.3 + 1 * 0.15, 0.9),
          created_by: 'system',
        },
      ]);
      expect(n).toBe(2);
    });

    it('never links a skill the author cannot view', async () => {
      prisma.$queryRaw.mockResolvedValue([
        { id: 'ok', name: 'React', shared_count: 2 },
        { id: 'lost', name: 'Redux', shared_count: 2 },
      ]);
      skillsService.canReadSkill.mockImplementation(async (id: string) => id === 'ok');
      skillLinksRepo.createMany.mockResolvedValue({ count: 1 });

      await service.autoLinkSkills(SCOPE, MEMORY_ID, ['react']);

      const inputs = skillLinksRepo.createMany.mock.calls[0][2];
      expect(inputs.map((i: { skill_id: string }) => i.skill_id)).toEqual(['ok']);
    });

    describe('exposure rule in the candidate query (personal never to shared)', () => {
      const sqlOf = async (tags = ['react']) => {
        prisma.$queryRaw.mockResolvedValue([]);
        await service.autoLinkSkills(SCOPE, MEMORY_ID, tags);
        const q = prisma.$queryRaw.mock.calls[0][0];
        return { text: q.strings.join('?') as string, values: q.values as unknown[] };
      };

      /** Content of the balanced group that opens at text[open] === '('. */
      const groupAt = (text: string, open: number) => {
        let depth = 0;
        for (let i = open; i < text.length; i++) {
          if (text[i] === '(') depth++;
          if (text[i] === ')' && --depth === 0) return text.slice(open + 1, i);
        }
        throw new Error('unbalanced parentheses');
      };
      /** Splits at top-level (depth 0) occurrences of the separator. */
      const topLevel = (text: string, sep: RegExp) => {
        const parts: string[] = [];
        let depth = 0;
        let last = 0;
        for (let i = 0; i < text.length; i++) {
          if (text[i] === '(') depth++;
          else if (text[i] === ')') depth--;
          else if (depth === 0) {
            const m = text.slice(i).match(new RegExp('^' + sep.source));
            if (m) {
              parts.push(text.slice(last, i));
              i += m[0].length - 1;
              last = i + 1;
            }
          }
        }
        parts.push(text.slice(last));
        return parts.map((x) => x.replace(/\s+/g, ' ').trim());
      };

      it('reads the memory row as the actor', async () => {
        const { text, values } = await sqlOf();
        expect(text).toMatch(/m\.user_id = \?/);
        expect(values).toContain(TEST_USER_ID);
      });

      it('the eligibility group is: personal skills OR (team memory AND (team skill OR organization skill))', async () => {
        const { text } = await sqlOf();
        const marker = 's.is_active = true';
        const start = text.indexOf('(', text.indexOf(marker));
        const eligibility = groupAt(text, start);

        const branches = topLevel(eligibility, /\bOR\b/);
        expect(branches).toHaveLength(2);
        // Branch 1 is the only branch usable by a personal memory.
        expect(branches[0]).toBe("s.scope::text = 'personal'");
        // Branch 2 is a single group that starts with the team-memory condition...
        expect(branches[1].startsWith('(')).toBe(true);
        const teamGroup = groupAt(branches[1], 0);
        const [memCond, skillGroup] = topLevel(teamGroup, /\bAND\b/);
        expect(memCond).toBe("m.scope = 'team'");
        // ...and only inside it do the shared skill scopes appear.
        const shared = topLevel(groupAt(skillGroup, 0), /\bOR\b/);
        expect(shared).toHaveLength(2);
        expect(shared[0]).toMatch(/s\.scope::text = 'team' AND s\.team_id = m\.team_id AND s\.tenant_id = m\.tenant_id/);
        expect(shared[1]).toMatch(/s\.scope::text = 'organization' AND s\.tenant_id = m\.tenant_id/);
        // Nowhere outside the team-memory group.
        const open = text.lastIndexOf('(', text.indexOf("m.scope = 'team'"));
        const outside = text.slice(0, open) + text.slice(open + groupAt(text, open).length + 2);
        expect(outside).not.toMatch(/'organization'/);
        expect(outside).not.toMatch(/s\.scope::text = 'team'/);
      });

      it('tags are never LIKE patterns (a % or _ tag is a plain character)', async () => {
        const { text, values } = await sqlOf(['%', '_']);
        expect(text).not.toMatch(/\bLIKE\b/i);
        expect(text).toMatch(/strpos\(LOWER\(s\.name\), mt\.tag\)/);
        expect(values).toContainEqual(['%', '_']);
      });

      it('empty tags match nothing and run no query', async () => {
        const n = await service.autoLinkSkills(SCOPE, MEMORY_ID, ['', '']);
        expect(n).toBe(0);
        expect(prisma.$queryRaw).not.toHaveBeenCalled();
      });
    });

    it('is non-fatal and content-free when the write fails', async () => {
      prisma.$queryRaw.mockResolvedValue([{ id: 's1', name: 'React', shared_count: 2 }]);
      skillLinksRepo.createMany.mockRejectedValue(new Error('secret memory text'));
      const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);

      await expect(service.autoLinkSkills(SCOPE, MEMORY_ID, ['react'])).resolves.toBe(0);

      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret memory text');
    });
  });
});
