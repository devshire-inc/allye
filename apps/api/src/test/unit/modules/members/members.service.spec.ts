import { Test, TestingModule } from '@nestjs/testing';
import { MembersService } from '../../../../modules/members/members.service.js';
import { MembersRepository } from '../../../../modules/members/infrastructure/members.repository.js';
import { TEST_TENANT_ID } from '../../../factories.js';

describe('MembersService', () => {
  let service: MembersService;
  let mockRepo: Record<string, jest.Mock>;

  beforeEach(async () => {
    mockRepo = { list: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MembersService,
        { provide: MembersRepository, useValue: mockRepo },
      ],
    }).compile();

    service = module.get<MembersService>(MembersService);
  });

  describe('list', () => {
    it('should delegate to repository without filters', () => {
      const members = [{ id: '1', name: 'User 1' }];
      mockRepo.list.mockReturnValue(members);

      const result = service.list(TEST_TENANT_ID);

      expect(result).toEqual(members);
      expect(mockRepo.list).toHaveBeenCalledWith(TEST_TENANT_ID, undefined);
    });

    it('should pass filters to repository', () => {
      const filters = { teamId: 'team-1', search: 'test' };
      mockRepo.list.mockReturnValue([]);

      service.list(TEST_TENANT_ID, filters);

      expect(mockRepo.list).toHaveBeenCalledWith(TEST_TENANT_ID, filters);
    });
  });
});
