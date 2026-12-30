import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { MAX_PAGE_LIMIT, MAX_PAGE_OFFSET, paginationOf } from '../../../../../modules/projects/shared/pagination.dto.js';
import { TaskFilterDto } from '../../../../../modules/tasks/dto/task-filter.dto.js';
import { SpecFilterDto } from '../../../../../modules/specs/dto/spec-filter.dto.js';
import { TasksRepository } from '../../../../../modules/tasks/infrastructure/tasks.repository.js';
import { SpecsRepository } from '../../../../../modules/specs/infrastructure/specs.repository.js';

/** ALY-180 180.2: offset cap, include_total, pagination body, no avoidable work, predicate kept in every mode. */
describe('list latency contract (ALY-180)', () => {
  describe.each([
    ['tasks', TaskFilterDto as new () => object],
    ['specs', SpecFilterDto as new () => object],
  ])('%s query DTO', (_name, Dto) => {
    const errors = async (query: Record<string, unknown>) => validate(plainToInstance(Dto, query as object));

    it('keeps limit max 200 and offset 0..10000', async () => {
      expect(MAX_PAGE_LIMIT).toBe(200);
      expect(await errors({ limit: '200', offset: String(MAX_PAGE_OFFSET) })).toHaveLength(0);
      expect(await errors({ limit: '201' })).toHaveLength(1);
    });

    it('answers a specific message naming the cap when offset exceeds it (AC-11)', async () => {
      const result = await errors({ offset: String(MAX_PAGE_OFFSET + 1) });
      expect(result).toHaveLength(1);
      expect(Object.values(result[0].constraints ?? {})).toContain('offset must not exceed 10000');
    });

    it('accepts include_total=false and rejects garbage', async () => {
      const ok = plainToInstance(Dto, { include_total: 'false' } as object) as { include_total?: boolean };
      expect(ok.include_total).toBe(false);
      expect(await errors({ include_total: 'false' })).toHaveLength(0);
      expect(await errors({ include_total: 'maybe' })).toHaveLength(1);
    });
  });

  describe('paginationOf', () => {
    it('is byte-identical to the old object when the total was counted (key order limit, offset, total)', () => {
      expect(JSON.stringify(paginationOf({ limit: 50, offset: 0, total: 7 }))).toBe('{"limit":50,"offset":0,"total":7}');
    });
    it('omits total, never null or 0, when it was not counted', () => {
      expect(JSON.stringify(paginationOf({ limit: 50, offset: 0, total: undefined }))).toBe('{"limit":50,"offset":0}');
    });
    it('keeps a counted zero', () => {
      expect(JSON.stringify(paginationOf({ limit: 50, offset: 0, total: 0 }))).toBe('{"limit":50,"offset":0,"total":0}');
    });
  });

  describe('TasksRepository.list', () => {
    const filter = { include_done: false, include_cancelled: false, team_ids: ['team-a'] };
    let db: any;
    let repository: TasksRepository;
    beforeEach(() => {
      db = { task: { findMany: jest.fn(async () => [{ id: 't1' }]), count: jest.fn(async () => 42) } };
      repository = new TasksRepository(db);
    });

    it('counts by default, in parallel with the page (unchanged contract)', async () => {
      const result = await repository.list('tenant-1', filter, { limit: 50, offset: 0 });
      expect(result.total).toBe(42);
      expect(db.task.count).toHaveBeenCalledTimes(1);
    });

    it('include_total=false: one statement, no count, no total, same where', async () => {
      const result = await repository.list('tenant-1', filter, { limit: 50, offset: 0 }, false);
      expect(result.total).toBeUndefined();
      expect(db.task.count).not.toHaveBeenCalled();
      expect(db.task.findMany).toHaveBeenCalledTimes(1);
      expect(db.task.findMany.mock.calls[0][0].where).toEqual(repository.listWhere('tenant-1', filter));
      expect(JSON.stringify(db.task.findMany.mock.calls[0][0].where)).toContain('tenant-1');
      expect(JSON.stringify(db.task.findMany.mock.calls[0][0].where)).toContain('team-a');
    });

    it('sort=key with include_total=false still keeps tenant, deleted_at and team predicates and omits the total', async () => {
      db.task.findMany.mockResolvedValueOnce([{ id: 'a', key: 'X-1.2' }]).mockResolvedValueOnce([{ id: 'a' }]);
      const result = await repository.list('tenant-1', { ...filter, sort: { field: 'key', direction: 'asc' } }, { limit: 50, offset: 0 }, false);
      expect(result.total).toBeUndefined();
      for (const [args] of db.task.findMany.mock.calls) {
        const text = JSON.stringify(args.where);
        expect(text).toContain('tenant-1');
        expect(text).toContain('team-a');
        expect(text).toContain('deleted_at');
      }
    });
  });

  describe('SpecsRepository', () => {
    let db: any;
    let repository: SpecsRepository;
    beforeEach(() => {
      db = {
        spec: { findMany: jest.fn(async () => [{ id: 's1' }]), count: jest.fn(async () => 9) },
        activityEvent: { findMany: jest.fn(async () => [{ entity_id: 's2' }]) },
      };
      repository = new SpecsRepository(db);
    });
    const filter = { include_done: true, include_cancelled: false, team_ids: ['team-a'] };

    it('include_total=false: no count and no total; default keeps the count', async () => {
      expect((await repository.list('tenant-1', filter, { limit: 50, offset: 0 }, undefined, false)).total).toBeUndefined();
      expect(db.spec.count).not.toHaveBeenCalled();
      expect((await repository.list('tenant-1', filter, { limit: 50, offset: 0 })).total).toBe(9);
      expect(db.spec.count).toHaveBeenCalledTimes(1);
    });

    it('stale_days narrows in the database: in_progress, untouched and no task updated since the cutoff', () => {
      const where = repository.listWhere('tenant-1', { ...filter, stale_days: 7 }) as any;
      expect(where.status).toBe('in_progress');
      expect(where.tenant_id).toBe('tenant-1');
      expect(where.deleted_at).toBeNull();
      expect(where.project).toEqual({ deleted_at: null, team: { deleted_at: null }, team_id: { in: ['team-a'] } });
      expect(where.updated_at.lt).toBeInstanceOf(Date);
      expect(where.tasks).toEqual({ none: { updated_at: { gte: where.updated_at.lt } } });
    });

    it('specIdsWithEventsSince: one bounded query for spec events since the cutoff, none for no candidates', async () => {
      expect(await repository.specIdsWithEventsSince('tenant-1', [], new Date())).toEqual(new Set());
      expect(db.activityEvent.findMany).not.toHaveBeenCalled();
      const since = new Date();
      expect(await repository.specIdsWithEventsSince('tenant-1', ['s1', 's2'], since)).toEqual(new Set(['s2']));
      expect(db.activityEvent.findMany).toHaveBeenCalledTimes(1);
      expect(db.activityEvent.findMany.mock.calls[0][0].where).toMatchObject({
        tenant_id: 'tenant-1',
        entity_type: 'spec',
        entity_id: { in: ['s1', 's2'] },
        created_at: { gte: since },
      });
    });
  });
});
