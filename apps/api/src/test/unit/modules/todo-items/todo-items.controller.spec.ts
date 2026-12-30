import { Test, TestingModule } from '@nestjs/testing';
import { TodoItemsController } from '../../../../modules/todo-items/todo-items.controller.js';
import { TodoItemsService } from '../../../../modules/todo-items/todo-items.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';

describe('TodoItemsController', () => {
  let controller: TodoItemsController;
  let service: Record<string, jest.Mock>;

  const mockReq = {
    user: { userId: 'user-1', tenantId: 'tenant-1', teamId: 'team-1' },
  };

  beforeEach(async () => {
    service = {
      create: jest.fn(),
      findAll: jest.fn(),
      getStats: jest.fn(),
      getCategories: jest.fn(),
      getTags: jest.fn(),
      search: jest.fn(),
      getOverdue: jest.fn(),
      getUpcoming: jest.fn(),
      findOne: jest.fn(),
      update: jest.fn(),
      updateStatus: jest.fn(),
      updatePriority: jest.fn(),
      remove: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [TodoItemsController],
      providers: [
        { provide: TodoItemsService, useValue: service },
      ],
    })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .compile();

    controller = module.get<TodoItemsController>(TodoItemsController);
  });

  describe('create', () => {
    it('should call service.create with userId and dto', async () => {
      const dto = { title: 'New Todo', content: 'Do something' };
      const expected = { id: 'todo-1', ...dto };
      service.create.mockResolvedValue(expected);

      const result = await controller.create(mockReq, dto as any);

      expect(service.create).toHaveBeenCalledWith('user-1', dto, { userId: 'user-1', tenantId: 'tenant-1', teamIds: [] });
      expect(result).toEqual(expected);
    });
  });

  describe('findAll', () => {
    it('should call service.findAll with userId and filters', async () => {
      const filters = { status: 'pending' };
      const expected = [{ id: 'todo-1' }];
      service.findAll.mockResolvedValue(expected);

      const result = await controller.findAll(mockReq, filters as any);

      expect(service.findAll).toHaveBeenCalledWith('user-1', filters, { userId: 'user-1', tenantId: 'tenant-1', teamIds: [] });
      expect(result).toEqual(expected);
    });
  });

  describe('getStats', () => {
    it('should call service.getStats with userId', async () => {
      const expected = { total: 10, completed: 5 };
      service.getStats.mockResolvedValue(expected);

      const result = await controller.getStats(mockReq);

      expect(service.getStats).toHaveBeenCalledWith('user-1');
      expect(result).toEqual(expected);
    });
  });

  describe('getCategories', () => {
    it('should call service.getCategories with userId', async () => {
      const expected = ['work', 'personal'];
      service.getCategories.mockResolvedValue(expected);

      const result = await controller.getCategories(mockReq);

      expect(service.getCategories).toHaveBeenCalledWith('user-1');
      expect(result).toEqual(expected);
    });
  });

  describe('getTags', () => {
    it('should call service.getTags with userId', async () => {
      const expected = ['urgent', 'bug'];
      service.getTags.mockResolvedValue(expected);

      const result = await controller.getTags(mockReq);

      expect(service.getTags).toHaveBeenCalledWith('user-1');
      expect(result).toEqual(expected);
    });
  });

  describe('search', () => {
    it('should call service.search with userId and query', async () => {
      const expected = [{ id: 'todo-1', title: 'matching' }];
      service.search.mockResolvedValue(expected);

      const result = await controller.search(mockReq, { q: 'matching' });

      expect(service.search).toHaveBeenCalledWith('user-1', 'matching', { userId: 'user-1', tenantId: 'tenant-1', teamIds: [] });
      expect(result).toEqual(expected);
    });
  });

  describe('getOverdue', () => {
    it('should call service.getOverdue with userId', async () => {
      const expected = [{ id: 'todo-1', dueDate: '2024-01-01' }];
      service.getOverdue.mockResolvedValue(expected);

      const result = await controller.getOverdue(mockReq);

      expect(service.getOverdue).toHaveBeenCalledWith('user-1', { userId: 'user-1', tenantId: 'tenant-1', teamIds: [] });
      expect(result).toEqual(expected);
    });
  });

  describe('getUpcoming', () => {
    it('should call service.getUpcoming with userId and default 7 days', async () => {
      const expected = [{ id: 'todo-1' }];
      service.getUpcoming.mockResolvedValue(expected);

      const result = await controller.getUpcoming(mockReq, {});

      expect(service.getUpcoming).toHaveBeenCalledWith('user-1', 7, { userId: 'user-1', tenantId: 'tenant-1', teamIds: [] });
      expect(result).toEqual(expected);
    });

    it('should parse days query param as integer', async () => {
      service.getUpcoming.mockResolvedValue([]);

      await controller.getUpcoming(mockReq, { days: 14 });

      expect(service.getUpcoming).toHaveBeenCalledWith('user-1', 14, { userId: 'user-1', tenantId: 'tenant-1', teamIds: [] });
    });
  });

  describe('findOne', () => {
    it('should call service.findOne with userId and id', async () => {
      const expected = { id: 'todo-1', title: 'My Todo' };
      service.findOne.mockResolvedValue(expected);

      const result = await controller.findOne(mockReq, 'todo-1');

      expect(service.findOne).toHaveBeenCalledWith('user-1', 'todo-1', { userId: 'user-1', tenantId: 'tenant-1', teamIds: [] });
      expect(result).toEqual(expected);
    });
  });

  describe('update', () => {
    it('should call service.update with userId, id, and dto', async () => {
      const dto = { title: 'Updated Todo' };
      const expected = { id: 'todo-1', ...dto };
      service.update.mockResolvedValue(expected);

      const result = await controller.update(mockReq, 'todo-1', dto as any);

      expect(service.update).toHaveBeenCalledWith('user-1', 'todo-1', dto, { userId: 'user-1', tenantId: 'tenant-1', teamIds: [] });
      expect(result).toEqual(expected);
    });
  });

  describe('updateStatus', () => {
    it('should call service.updateStatus with userId, id, and status', async () => {
      const expected = { id: 'todo-1', status: 'completed' };
      service.updateStatus.mockResolvedValue(expected);

      const result = await controller.updateStatus(mockReq, 'todo-1', { status: 'completed' as any });

      expect(service.updateStatus).toHaveBeenCalledWith('user-1', 'todo-1', 'completed', { userId: 'user-1', tenantId: 'tenant-1', teamIds: [] });
      expect(result).toEqual(expected);
    });
  });

  describe('updatePriority', () => {
    it('should call service.updatePriority with userId, id, and priority', async () => {
      const expected = { id: 'todo-1', priority: 'high' };
      service.updatePriority.mockResolvedValue(expected);

      const result = await controller.updatePriority(mockReq, 'todo-1', { priority: 'high' as any });

      expect(service.updatePriority).toHaveBeenCalledWith('user-1', 'todo-1', 'high', { userId: 'user-1', tenantId: 'tenant-1', teamIds: [] });
      expect(result).toEqual(expected);
    });
  });

  describe('remove', () => {
    it('should call service.remove with userId and id', async () => {
      const expected = { message: 'Deleted' };
      service.remove.mockResolvedValue(expected);

      const result = await controller.remove(mockReq, 'todo-1');

      expect(service.remove).toHaveBeenCalledWith('user-1', 'todo-1');
      expect(result).toEqual(expected);
    });
  });
});
