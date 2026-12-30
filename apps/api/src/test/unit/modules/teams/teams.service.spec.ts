import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { I18nService } from 'nestjs-i18n';
import { TeamsService } from '../../../../modules/teams/teams.service.js';
import { TeamsRepository } from '../../../../modules/teams/infrastructure/teams.repository.js';
import { PlanLimitsService } from '../../../../common/plan-limits/plan-limits.service.js';
import { createMockI18nService } from '../../../mocks.js';
import { TEST_TENANT_ID, TEST_TEAM_ID, createMockTeam } from '../../../factories.js';

describe('TeamsService', () => {
  let service: TeamsService;
  let mockRepository: Record<string, jest.Mock>;
  let mockPlanLimits: { assertRoom: jest.Mock };

  const mockTeam = createMockTeam();

  beforeEach(async () => {
    mockRepository = {
      createWithRoom: jest.fn(),
      findByName: jest.fn(),
      findByPrefix: jest.fn(),
      findById: jest.fn(),
      list: jest.fn(),
      listSummary: jest.fn(),
      listIncludingDeleted: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    };
    mockPlanLimits = { assertRoom: jest.fn().mockResolvedValue(undefined) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TeamsService,
        { provide: TeamsRepository, useValue: mockRepository },
        { provide: PlanLimitsService, useValue: mockPlanLimits },
        { provide: I18nService, useValue: createMockI18nService() },
      ],
    }).compile();

    service = module.get<TeamsService>(TeamsService);
  });

  describe('create', () => {
    const createDto = { name: 'New Team', prefix: 'NEW', description: 'A new team' };

    it('should create team', async () => {
      mockRepository.findByName.mockResolvedValue(null);
      mockRepository.findByPrefix.mockResolvedValue(null);
      mockRepository.createWithRoom.mockResolvedValue(mockTeam);

      const result = await service.create(TEST_TENANT_ID, createDto);

      expect(result).toEqual(mockTeam);
      expect(mockRepository.findByName).toHaveBeenCalledWith(TEST_TENANT_ID, createDto.name);
      expect(mockRepository.findByPrefix).toHaveBeenCalledWith(TEST_TENANT_ID, createDto.prefix);
      expect(mockRepository.createWithRoom).toHaveBeenCalledWith(TEST_TENANT_ID, createDto, undefined, expect.any(Function));
    });

    it('ALY-342 BR-12: checks max_teams on the transaction that creates the team', async () => {
      mockRepository.findByName.mockResolvedValue(null);
      mockRepository.findByPrefix.mockResolvedValue(null);
      const tx = {};
      mockRepository.createWithRoom.mockImplementation(async (_tenant, _dto, _creator, assertRoom) => {
        await assertRoom(tx);
        return mockTeam;
      });

      await service.create(TEST_TENANT_ID, createDto);

      expect(mockPlanLimits.assertRoom).toHaveBeenCalledWith(tx, { tenantId: TEST_TENANT_ID, feature: 'max_teams' });
    });

    it('should throw ConflictException when name already exists', async () => {
      mockRepository.findByName.mockResolvedValue(mockTeam);

      await expect(service.create(TEST_TENANT_ID, createDto)).rejects.toThrow(ConflictException);
      expect(mockRepository.createWithRoom).not.toHaveBeenCalled();
    });

    it('should throw ConflictException when prefix already exists', async () => {
      mockRepository.findByName.mockResolvedValue(null);
      mockRepository.findByPrefix.mockResolvedValue(mockTeam);

      await expect(service.create(TEST_TENANT_ID, createDto)).rejects.toThrow(ConflictException);
      expect(mockRepository.createWithRoom).not.toHaveBeenCalled();
    });
  });

  describe('getById', () => {
    it('should return team when found', async () => {
      mockRepository.findById.mockResolvedValue(mockTeam);

      const result = await service.getById(TEST_TENANT_ID, TEST_TEAM_ID);

      expect(result).toEqual(mockTeam);
      expect(mockRepository.findById).toHaveBeenCalledWith(TEST_TENANT_ID, TEST_TEAM_ID);
    });

    it('should throw NotFoundException when team not found', async () => {
      mockRepository.findById.mockResolvedValue(null);

      await expect(service.getById(TEST_TENANT_ID, 'non-existent')).rejects.toThrow(NotFoundException);
    });

    it('should throw NotFoundException for soft-deleted teams (repository returns null)', async () => {
      mockRepository.findById.mockResolvedValue(null);

      await expect(service.getById(TEST_TENANT_ID, TEST_TEAM_ID)).rejects.toThrow(NotFoundException);
    });
  });

  describe('listSummary', () => {
    it('should return team summary list', async () => {
      const summaries = [
        { id: 'team-1', name: 'Team A', prefix: 'TA' },
        { id: 'team-2', name: 'Team B', prefix: 'TB' },
      ];
      mockRepository.listSummary.mockResolvedValue(summaries);

      const result = await service.listSummary(TEST_TENANT_ID);

      expect(result).toEqual(summaries);
      expect(mockRepository.listSummary).toHaveBeenCalledWith(TEST_TENANT_ID);
    });
  });

  describe('list', () => {
    it('should return active team list', async () => {
      const teams = [mockTeam];
      mockRepository.list.mockResolvedValue(teams);

      const result = await service.list(TEST_TENANT_ID);

      expect(result).toEqual(teams);
      expect(mockRepository.list).toHaveBeenCalledWith(TEST_TENANT_ID);
    });
  });

  describe('listAll', () => {
    it('should return all teams including soft-deleted', async () => {
      const deletedTeam = createMockTeam({ id: 'team-deleted', deleted_at: new Date('2026-04-26') });
      const teams = [mockTeam, deletedTeam];
      mockRepository.listIncludingDeleted.mockResolvedValue(teams);

      const result = await service.listAll(TEST_TENANT_ID);

      expect(result).toEqual(teams);
      expect(mockRepository.listIncludingDeleted).toHaveBeenCalledWith(TEST_TENANT_ID);
    });

    it('should return empty array when no teams exist', async () => {
      mockRepository.listIncludingDeleted.mockResolvedValue([]);

      const result = await service.listAll(TEST_TENANT_ID);

      expect(result).toEqual([]);
    });
  });

  describe('update', () => {
    const updateDto = { name: 'Updated Team', prefix: 'UPD' };

    it('should update team successfully', async () => {
      mockRepository.findById.mockResolvedValue(mockTeam);
      mockRepository.findByName.mockResolvedValue(null);
      mockRepository.findByPrefix.mockResolvedValue(null);
      const updatedTeam = { ...mockTeam, ...updateDto };
      mockRepository.update.mockResolvedValue(updatedTeam);

      const result = await service.update(TEST_TENANT_ID, TEST_TEAM_ID, updateDto);

      expect(result).toEqual(updatedTeam);
      expect(mockRepository.update).toHaveBeenCalledWith(TEST_TENANT_ID, TEST_TEAM_ID, updateDto);
    });

    it('should throw NotFoundException when team not found', async () => {
      mockRepository.findById.mockResolvedValue(null);

      await expect(service.update(TEST_TENANT_ID, 'non-existent', updateDto)).rejects.toThrow(NotFoundException);
      expect(mockRepository.update).not.toHaveBeenCalled();
    });

    it('should throw ConflictException when name already taken by another team', async () => {
      mockRepository.findById.mockResolvedValue(mockTeam);
      mockRepository.findByName.mockResolvedValue(createMockTeam({ id: 'other-team-id', name: 'Updated Team' }));

      await expect(service.update(TEST_TENANT_ID, TEST_TEAM_ID, updateDto)).rejects.toThrow(ConflictException);
      expect(mockRepository.update).not.toHaveBeenCalled();
    });

    it('should allow keeping the same name for the same team', async () => {
      mockRepository.findById.mockResolvedValue(mockTeam);
      mockRepository.findByName.mockResolvedValue(mockTeam);
      mockRepository.findByPrefix.mockResolvedValue(null);
      mockRepository.update.mockResolvedValue(mockTeam);

      const result = await service.update(TEST_TENANT_ID, TEST_TEAM_ID, { name: mockTeam.name });

      expect(result).toEqual(mockTeam);
      expect(mockRepository.update).toHaveBeenCalled();
    });

    it('should throw ConflictException when prefix already taken by another team', async () => {
      mockRepository.findById.mockResolvedValue(mockTeam);
      mockRepository.findByName.mockResolvedValue(null);
      mockRepository.findByPrefix.mockResolvedValue(createMockTeam({ id: 'other-team-id', prefix: 'UPD' }));

      await expect(service.update(TEST_TENANT_ID, TEST_TEAM_ID, updateDto)).rejects.toThrow(ConflictException);
      expect(mockRepository.update).not.toHaveBeenCalled();
    });

    it('should allow keeping the same prefix for the same team', async () => {
      mockRepository.findById.mockResolvedValue(mockTeam);
      mockRepository.findByName.mockResolvedValue(null);
      mockRepository.findByPrefix.mockResolvedValue(mockTeam);
      mockRepository.update.mockResolvedValue(mockTeam);

      const result = await service.update(TEST_TENANT_ID, TEST_TEAM_ID, { prefix: mockTeam.prefix });

      expect(result).toEqual(mockTeam);
      expect(mockRepository.update).toHaveBeenCalled();
    });

    it('should update with only description (no name/prefix conflict checks)', async () => {
      mockRepository.findById.mockResolvedValue(mockTeam);
      const descDto = { description: 'New description' };
      mockRepository.update.mockResolvedValue({ ...mockTeam, ...descDto });

      const result = await service.update(TEST_TENANT_ID, TEST_TEAM_ID, descDto);

      expect(result.description).toBe('New description');
      expect(mockRepository.findByName).not.toHaveBeenCalled();
      expect(mockRepository.findByPrefix).not.toHaveBeenCalled();
    });
  });

  describe('delete', () => {
    it('should soft-delete team successfully', async () => {
      const softDeleted = { ...mockTeam, deleted_at: new Date() };
      mockRepository.findById.mockResolvedValue(mockTeam);
      mockRepository.delete.mockResolvedValue(softDeleted);

      const result = await service.delete(TEST_TENANT_ID, TEST_TEAM_ID);

      expect(result).toEqual(softDeleted);
      expect(mockRepository.findById).toHaveBeenCalledWith(TEST_TENANT_ID, TEST_TEAM_ID);
      expect(mockRepository.delete).toHaveBeenCalledWith(TEST_TENANT_ID, TEST_TEAM_ID);
    });

    it('should throw NotFoundException when deleting non-existent team', async () => {
      mockRepository.findById.mockResolvedValue(null);

      await expect(service.delete(TEST_TENANT_ID, 'non-existent')).rejects.toThrow(NotFoundException);
      expect(mockRepository.delete).not.toHaveBeenCalled();
    });

    it('should not be callable on already soft-deleted team (repository returns null on findById)', async () => {
      mockRepository.findById.mockResolvedValue(null);

      await expect(service.delete(TEST_TENANT_ID, TEST_TEAM_ID)).rejects.toThrow(NotFoundException);
    });
  });
});
