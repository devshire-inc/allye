import { Test, TestingModule } from '@nestjs/testing';
import { I18nService } from 'nestjs-i18n';
import { MemoriesController } from '../../../../modules/memories/memories.controller.js';
import { MemoriesService } from '../../../../modules/memories/memories.service.js';
import { SmartMemoryService } from '../../../../modules/memories/smart-memory.service.js';
import { MemoryGraphService } from '../../../../modules/memories/memory-graph.service.js';
import { MemorySkillLinkService } from '../../../../modules/memories/memory-skill-link.service.js';
import { RelocationService } from '../../../../modules/memories/relocation.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { MemoryScopeGuard } from '../../../../modules/memories/memory-scope.guard.js';
import { ForbiddenException, INestApplication, Logger, NotFoundException, ParseUUIDPipe } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import request from 'supertest';
import { createMockI18nService } from '../../../mocks.js';

const SCOPE = { userId: 'user-1', tenantId: 'tenant-1', teamIds: ['team-1'] };

const SKILL_UUID = '11111111-1111-4111-8111-111111111111';

describe('MemoriesController', () => {
  let controller: MemoriesController;
  let memoriesService: Record<string, jest.Mock>;
  let smartMemoryService: Record<string, jest.Mock>;
  let graphService: Record<string, jest.Mock>;
  let skillLinkService: Record<string, jest.Mock>;
  let relocationService: Record<string, jest.Mock>;

  // Shape produced by AuthGuard: teamId is the membership-validated
  // active team (may be absent for multi-team users without X-Team-Id).
  const mockReq = {
    user: {
      userId: 'user-1',
      tenantId: 'tenant-1',
      teamId: 'team-1',
      teamIds: ['team-1', 'team-2'],
    },
  };

  const expectedCtx = {
    userId: 'user-1',
    activeTeamId: 'team-1',
    tenantId: 'tenant-1',
    teamIds: ['team-1', 'team-2'],
  };

  beforeEach(async () => {
    memoriesService = {
      list: jest.fn(),
      count: jest.fn(),
      get: jest.fn(),
      requireOwned: jest.fn(),
      getReadable: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      updateAccessCount: jest.fn(),
      getStats: jest.fn(),
      listTagNames: jest.fn(),
      getPreferencesBriefing: jest.fn(),
    };

    smartMemoryService = {
      save: jest.fn(),
      search: jest.fn(),
    };

    graphService = {
      getGraph: jest.fn(),
      getFullGraph: jest.fn(),
      getRelations: jest.fn(),
    };

    skillLinkService = {
      createLink: jest.fn(),
      getMemorySkillLinks: jest.fn(),
      getSkillMemoryLinks: jest.fn(),
      deleteLink: jest.fn(),
      removeLink: jest.fn(),
      updateStrength: jest.fn(),
    };

    relocationService = {
      listCandidates: jest.fn(),
      applyRelocations: jest.fn(),
      dismiss: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [MemoriesController],
      providers: [
        { provide: MemoriesService, useValue: memoriesService },
        { provide: SmartMemoryService, useValue: smartMemoryService },
        { provide: MemoryGraphService, useValue: graphService },
        { provide: MemorySkillLinkService, useValue: skillLinkService },
        { provide: RelocationService, useValue: relocationService },
        { provide: I18nService, useValue: createMockI18nService() },
      ],
    })
      .overrideGuard(MemoryScopeGuard).useValue({ canActivate: () => true })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .compile();

    controller = module.get<MemoriesController>(MemoriesController);
  });

  describe('save', () => {
    it('threads the AuthGuard-resolved context (userId/activeTeamId/tenantId/teamIds) to save (TEMA-2110)', async () => {
      const dto = { title: 'Test Memory', content: 'Content' };
      const expected = { action: 'created', memory: { id: 'mem-1' } };
      smartMemoryService.save.mockResolvedValue(expected);

      const result = await controller.save(mockReq, dto as any);

      expect(smartMemoryService.save).toHaveBeenCalledWith(expectedCtx, dto);
      expect(result).toEqual(expected);
    });

    it('passes activeTeamId=null when the request has no active team', async () => {
      smartMemoryService.save.mockResolvedValue({ action: 'created' });
      const req = {
        user: { userId: 'user-1', tenantId: 'tenant-1', teamIds: [] },
      };

      await controller.save(req, { title: 'T' } as any);

      expect(smartMemoryService.save).toHaveBeenCalledWith(
        expect.objectContaining({ activeTeamId: null, teamIds: [] }),
        expect.anything(),
      );
    });
  });

  describe('save — request entry stamp (ALY-37.7, AC-14)', () => {
    it('forwards the stamp of the entry middleware as requestStartedAt', async () => {
      smartMemoryService.save.mockResolvedValue({ action: 'created' });
      await controller.save({ ...mockReq, requestStartedAt: 1_700_000_000_000 }, { title: 'T' } as any);
      expect(smartMemoryService.save).toHaveBeenCalledWith(
        expect.objectContaining({ ...expectedCtx, requestStartedAt: 1_700_000_000_000 }),
        { title: 'T' },
      );
    });

    it('leaves requestStartedAt out when the request carries no valid stamp (service entry fallback)', async () => {
      smartMemoryService.save.mockResolvedValue({ action: 'created' });
      await controller.save({ ...mockReq, requestStartedAt: 'nope' }, { title: 'T' } as any);
      await controller.save({ ...mockReq }, { title: 'T' } as any);
      for (const call of smartMemoryService.save.mock.calls) {
        expect(call[0]).not.toHaveProperty('requestStartedAt');
      }
    });
  });

  describe('save — ignored team header (AC-26)', () => {
    it('forwards only the fact that a foreign team was ignored, never the attempted id', async () => {
      smartMemoryService.save.mockResolvedValue({ action: 'created' });

      await controller.save({ ...mockReq, rejectedTeamId: 'foreign-team' }, { title: 'T' } as any);

      const [ctx] = smartMemoryService.save.mock.calls[0];
      expect(ctx.teamHeaderRejected).toBe(true);
      expect(JSON.stringify(ctx)).not.toContain('foreign-team');
    });

    it('leaves the context untouched when no header was rejected', async () => {
      smartMemoryService.save.mockResolvedValue({ action: 'created' });

      await controller.save(mockReq, { title: 'T' } as any);

      expect(smartMemoryService.save.mock.calls[0][0]).not.toHaveProperty('teamHeaderRejected');
    });
  });

  describe('search', () => {
    it('threads the AuthGuard-resolved context to search (TEMA-2110); sector/scope travel in the dto', async () => {
      const dto = { query: 'test query', limit: 5, sector: 'decisions' };
      const expected = [{ id: 'mem-1', similarity: 0.9 }];
      smartMemoryService.search.mockResolvedValue(expected);

      const result = await controller.search(mockReq, dto as any);

      expect(smartMemoryService.search).toHaveBeenCalledWith(expectedCtx, dto);
      expect(result).toEqual(expected);
    });
  });

  describe('findAll', () => {
    it('should call service.list with parsed query params', async () => {
      const query = { limit: '10', offset: '5', content: 'true' };
      const expected = { data: [{ id: 'mem-1' }], total: 1 };
      memoriesService.list.mockResolvedValue(expected);

      const result = await controller.findAll(mockReq, query);

      expect(memoriesService.list).toHaveBeenCalledWith('user-1', expect.objectContaining({
        includeContent: true,
        limit: 10,
        offset: 5,
      }));
      expect(result).toEqual(expected);
    });

    it('should treat content=true boolean in query without string coercion', async () => {
      const query = { limit: '10', offset: '0', content: true } as any;
      memoriesService.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, query);

      expect(memoriesService.list).toHaveBeenCalledWith('user-1', expect.objectContaining({
        includeContent: true,
      }));
    });

    it('should use defaults when no query params provided', async () => {
      memoriesService.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, {});

      expect(memoriesService.list).toHaveBeenCalledWith('user-1', expect.objectContaining({
        includeContent: false,
        limit: 100,
        offset: 0,
      }));
    });

    it('answers 400 naming limit above the 100 cap instead of clamping (AC-23)', async () => {
      await expect(controller.findAll(mockReq, { limit: '9999' })).rejects.toMatchObject({
        response: { details: { fields: [expect.objectContaining({ field: 'limit' })] } },
      });
      expect(memoriesService.list).not.toHaveBeenCalled();
    });

    it('passes a valid sector to list and answers 400 naming sector for an unknown one (AC-28)', async () => {
      memoriesService.list.mockResolvedValue([]);

      await controller.findAll(mockReq, { sector: 'decisions' });
      expect(memoriesService.list).toHaveBeenCalledWith('user-1', expect.objectContaining({ sector: 'decisions' }));

      await expect(controller.findAll(mockReq, { sector: 'bogus' })).rejects.toMatchObject({
        response: { details: { fields: [expect.objectContaining({ field: 'sector' })] } },
      });
    });

    it('accepts limit 100 exactly', async () => {
      memoriesService.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, { limit: '100' });

      expect(memoriesService.list).toHaveBeenCalledWith('user-1', expect.objectContaining({ limit: 100 }));
    });

    it('should parse tags from comma-separated string', async () => {
      memoriesService.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, { tags: 'frontend,backend' });

      expect(memoriesService.list).toHaveBeenCalledWith('user-1', expect.objectContaining({
        tags: ['frontend', 'backend'],
      }));
    });

    it('should parse tags provided as string array', async () => {
      memoriesService.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, { tags: ['  a ', 'b'] });

      expect(memoriesService.list).toHaveBeenCalledWith('user-1', expect.objectContaining({
        tags: ['a', 'b'],
      }));
    });

    it('should parse query string', async () => {
      memoriesService.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, { query: ' search term ' });

      expect(memoriesService.list).toHaveBeenCalledWith('user-1', expect.objectContaining({
        query: 'search term',
      }));
    });

    it('should map importance to priority score', async () => {
      memoriesService.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, { importance: 'high' });

      expect(memoriesService.list).toHaveBeenCalledWith('user-1', expect.objectContaining({
        priorityGte: 0.7,
      }));
    });

    it('should pass priorityGte from importance=low', async () => {
      memoriesService.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, { importance: 'low' });

      expect(memoriesService.list).toHaveBeenCalledWith('user-1', expect.objectContaining({
        priorityGte: 0.2,
      }));
    });

    it('should pass priorityGte from importance=medium', async () => {
      memoriesService.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, { importance: 'medium' });

      expect(memoriesService.list).toHaveBeenCalledWith('user-1', expect.objectContaining({
        priorityGte: 0.5,
      }));
    });

    it('should pass priorityGte from importance=critical', async () => {
      memoriesService.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, { importance: 'critical' });

      expect(memoriesService.list).toHaveBeenCalledWith('user-1', expect.objectContaining({
        priorityGte: 0.9,
      }));
    });

    it('should omit text query when query is only whitespace', async () => {
      memoriesService.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, { query: '   \t' });

      expect(memoriesService.list).toHaveBeenCalledWith('user-1', expect.objectContaining({
        query: undefined,
      }));
    });

    it('should parse orphans=true into orphansOnly flag', async () => {
      memoriesService.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, { orphans: 'true' });

      expect(memoriesService.list).toHaveBeenCalledWith('user-1', expect.objectContaining({
        orphansOnly: true,
      }));
    });

    it('should default orphansOnly to false when orphans is missing', async () => {
      memoriesService.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, {});

      expect(memoriesService.list).toHaveBeenCalledWith('user-1', expect.objectContaining({
        orphansOnly: false,
      }));
    });

    it('should omit unknown importance values', async () => {
      memoriesService.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, { importance: 'nope' });

      expect(memoriesService.list).toHaveBeenCalledWith('user-1', expect.objectContaining({
        priorityGte: undefined,
      }));
    });

    it('should parse sort=priority', async () => {
      memoriesService.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, { sort: 'priority' });

      expect(memoriesService.list).toHaveBeenCalledWith('user-1', expect.objectContaining({
        sort: 'priority',
      }));
    });

    it('should parse sort=createdAt', async () => {
      memoriesService.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, { sort: 'createdAt' });

      expect(memoriesService.list).toHaveBeenCalledWith('user-1', expect.objectContaining({
        sort: 'createdAt',
      }));
    });

    it('should parse sort=updatedAt', async () => {
      memoriesService.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, { sort: 'updatedAt' });

      expect(memoriesService.list).toHaveBeenCalledWith('user-1', expect.objectContaining({
        sort: 'updatedAt',
      }));
    });

    it('defaults to newest-first: sort=updatedAt, order=desc when sort is omitted (BR-01)', async () => {
      memoriesService.list.mockResolvedValue([]);

      await controller.findAll(mockReq, {});

      expect(memoriesService.list).toHaveBeenCalledWith('user-1', expect.objectContaining({
        sort: 'updatedAt',
        order: 'desc',
      }));
    });

    it.each(['random', 'relevance', 'recent', ''])('an unknown or blank sort %p stays lenient: newest-first', async (sort) => {
      memoriesService.list.mockResolvedValue([]);

      await controller.findAll(mockReq, { sort });

      expect(memoriesService.list).toHaveBeenCalledWith('user-1', expect.objectContaining({
        sort: 'updatedAt',
        order: 'desc',
      }));
    });

    it.each([
      ['sort', ['updatedAt', 'createdAt']],
      ['sort', { a: 'b' }],
      ['order', ['asc', 'desc']],
      ['order', { a: 'b' }],
      ['order', 'sideways'],
      ['scope', ['team']],
      ['scope', { a: 'b' }],
      ['scope', 'all'],
      ['sectors', { a: 'b' }],
      ['sectors', 'decisions,bogus'],
    ])('answers 400 naming %s for %j', async (field, value) => {
      await expect(controller.findAll(mockReq, { [field]: value })).rejects.toMatchObject({
        response: { details: { fields: [expect.objectContaining({ field })] } },
      });
      expect(memoriesService.list).not.toHaveBeenCalled();
    });

    it.each([
      ['createdAt', 'asc'],
      ['updatedAt', 'asc'],
      ['priority', 'desc'],
    ])('passes sort=%s order=%s through', async (sort, order) => {
      memoriesService.list.mockResolvedValue([]);

      await controller.findAll(mockReq, { sort, order });

      expect(memoriesService.list).toHaveBeenCalledWith('user-1', expect.objectContaining({ sort, order }));
    });

    it('passes scope and CSV sectors; repeated sectors give the same options (AC-04, AC-05)', async () => {
      memoriesService.list.mockResolvedValue([]);

      await controller.findAll(mockReq, { scope: 'team', sectors: 'decisions,plans,decisions' });
      await controller.findAll(mockReq, { scope: 'team', sectors: ['decisions', 'plans'] });

      const [first, second] = memoriesService.list.mock.calls.map((c) => c[1]);
      expect(first).toEqual(expect.objectContaining({ scope: 'team', sectors: ['decisions', 'plans'] }));
      expect(second).toEqual(first);
    });

    it('answers 400 naming offset above 10000 and accepts 10000 (BR-05)', async () => {
      memoriesService.list.mockResolvedValue([]);
      memoriesService.count.mockResolvedValue(0);

      await controller.findAll(mockReq, { offset: '10000' });
      await expect(controller.findAll(mockReq, { offset: '10001' })).rejects.toMatchObject({
        response: { details: { fields: [expect.objectContaining({ field: 'offset' })] } },
      });
    });

    it('answers 400 naming limit for limit=0', async () => {
      await expect(controller.findAll(mockReq, { limit: '0' })).rejects.toMatchObject({
        response: { details: { fields: [expect.objectContaining({ field: 'limit' })] } },
      });
    });

    it('answers 400 naming offset for a non numeric offset (AC-23, was a silent 0)', async () => {
      await expect(controller.findAll(mockReq, { offset: 'not-a-number' })).rejects.toMatchObject({
        response: { details: { fields: [expect.objectContaining({ field: 'offset' })] } },
      });
    });

    it('answers 400 naming tags past 20 items and query past 2000 code points', async () => {
      const tags = Array.from({ length: 21 }, (_, i) => `t${i}`).join(',');
      await expect(controller.findAll(mockReq, { tags })).rejects.toMatchObject({
        response: { details: { fields: [expect.objectContaining({ field: 'tags' })] } },
      });
      await expect(controller.findAll(mockReq, { query: 'a'.repeat(2001) })).rejects.toMatchObject({
        response: { details: { fields: [expect.objectContaining({ field: 'query' })] } },
      });
    });

    it('should omit tags when comma string is only whitespace', async () => {
      memoriesService.list.mockResolvedValue({ data: [], total: 0 });

      await controller.findAll(mockReq, { tags: '  ,  ,  ' });

      expect(memoriesService.list).toHaveBeenCalledWith('user-1', expect.objectContaining({
        tags: undefined,
      }));
    });
  });

  describe('findAll include_team (AC-06)', () => {
    it('stays owner-only when include_team is absent, and still passes the visibility context', async () => {
      memoriesService.list.mockResolvedValue([]);
      memoriesService.count.mockResolvedValue(0);

      await controller.findAll(mockReq, {});

      const opts = memoriesService.list.mock.calls[0][1];
      expect(opts.includeTeam).toBe(false);
      expect(opts.tenantId).toBe('tenant-1');
      expect(opts.teamIds).toEqual(['team-1']);
    });

    it('sets X-Total-Count also without include_team, from the same options as the list (AC-06)', async () => {
      memoriesService.list.mockResolvedValue([{ id: 'a' }]);
      memoriesService.count.mockResolvedValue(7);
      const res = { setHeader: jest.fn() } as any;

      const result = await controller.findAll(mockReq, { limit: '1', offset: '50', scope: 'personal' }, res);

      expect(result).toEqual([{ id: 'a' }]);
      const opts = memoriesService.list.mock.calls[0][1];
      expect(opts.includeTeam).toBe(false);
      expect(memoriesService.count).toHaveBeenCalledWith('user-1', opts);
      expect(res.setHeader).toHaveBeenCalledWith('X-Total-Count', '7');
    });

    it('an offset past the end returns [] with the correct header', async () => {
      memoriesService.list.mockResolvedValue([]);
      memoriesService.count.mockResolvedValue(12);
      const res = { setHeader: jest.fn() } as any;

      const result = await controller.findAll(mockReq, { offset: '10000', include_team: 'true' }, res);

      expect(result).toEqual([]);
      expect(res.setHeader).toHaveBeenCalledWith('X-Total-Count', '12');
    });

    it('a count timeout (57014) still returns the page without the header and logs ids/type only (AC-07)', async () => {
      const rows = [{ id: 'a', title: 'SECRET TITLE', content: 'SECRET BODY' }];
      memoriesService.list.mockResolvedValue(rows);
      memoriesService.count.mockRejectedValue(
        Object.assign(new Error('canceling statement due to statement timeout: SECRET TITLE'), {
          code: 'P2010',
          meta: { code: '57014' },
        }),
      );
      const res = { setHeader: jest.fn() } as any;
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

      const result = await controller.findAll(mockReq, { include_team: 'true', query: 'SECRET TITLE' }, res);

      expect(result).toEqual(rows);
      expect(res.setHeader).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      const logged = String(warn.mock.calls[0][0]);
      expect(logged).toContain('user-1');
      expect(logged).toContain('57014');
      expect(logged).not.toContain('SECRET');
      warn.mockRestore();
    });

    it('a count transaction timeout (P2028) also returns the page without the header and logs no content', async () => {
      const rows = [{ id: 'a', title: 'SECRET TITLE' }];
      memoriesService.list.mockResolvedValue(rows);
      memoriesService.count.mockRejectedValue(
        Object.assign(new Error('Transaction already closed: SECRET TITLE'), { code: 'P2028' }),
      );
      const res = { setHeader: jest.fn() } as any;
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

      const result = await controller.findAll(mockReq, {}, res);

      expect(result).toEqual(rows);
      expect(res.setHeader).not.toHaveBeenCalled();
      const logged = String(warn.mock.calls[0][0]);
      expect(logged).toContain('P2028');
      expect(logged).toContain('user-1');
      expect(logged).not.toContain('SECRET');
      warn.mockRestore();
    });

    it('P2024 (pool timeout) is not a count timeout: the request still fails', async () => {
      memoriesService.list.mockResolvedValue([]);
      memoriesService.count.mockRejectedValue(Object.assign(new Error('pool'), { code: 'P2024' }));

      await expect(controller.findAll(mockReq, {})).rejects.toMatchObject({ code: 'P2024' });
    });

    it('a count failure that is not a timeout still fails the request', async () => {
      memoriesService.list.mockResolvedValue([]);
      memoriesService.count.mockRejectedValue(new Error('connection lost'));

      await expect(controller.findAll(mockReq, {})).rejects.toThrow('connection lost');
    });

    it.each(['false', '1', 'yes', 'TRUE', ' true', '', 'on'])(
      'only the exact string "true" enables it: %p is off',
      async (value) => {
        memoriesService.list.mockResolvedValue([]);

        await controller.findAll(mockReq, { include_team: value });

        expect(memoriesService.list.mock.calls[0][1].includeTeam).toBe(false);
      },
    );

    it('include_team=true lists with the active team set and returns the total in X-Total-Count', async () => {
      const rows = [{ id: 'a', owned: true }];
      memoriesService.list.mockResolvedValue(rows);
      memoriesService.count.mockResolvedValue(41);
      const res = { setHeader: jest.fn() } as any;

      const result = await controller.findAll(mockReq, { include_team: 'true', limit: '10' }, res);

      expect(result).toEqual(rows);
      const opts = memoriesService.list.mock.calls[0][1];
      expect(opts).toEqual(
        expect.objectContaining({ includeTeam: true, tenantId: 'tenant-1', teamIds: ['team-1'], limit: 10 }),
      );
      expect(memoriesService.count).toHaveBeenCalledWith('user-1', opts);
      expect(res.setHeader).toHaveBeenCalledWith('X-Total-Count', '41');
    });

    it('covers all the caller teams when no active team is resolved', async () => {
      memoriesService.list.mockResolvedValue([]);
      memoriesService.count.mockResolvedValue(0);
      const reqMulti = {
        user: { userId: 'user-1', tenantId: 'tenant-1', teamIds: ['team-1', 'team-2'] },
      };

      await controller.findAll(reqMulti, { include_team: 'true' });

      expect(memoriesService.list.mock.calls[0][1].teamIds).toEqual(['team-1', 'team-2']);
    });

    it('include_team shares the AC-23 limit rule: default 100, 400 naming limit above it', async () => {
      memoriesService.list.mockResolvedValue([]);
      memoriesService.count.mockResolvedValue(0);

      await controller.findAll(mockReq, { include_team: 'true' });
      expect(memoriesService.list.mock.calls[0][1].limit).toBe(100);
      await expect(
        controller.findAll(mockReq, { include_team: 'true', limit: '9999' }),
      ).rejects.toMatchObject({
        response: { details: { fields: [expect.objectContaining({ field: 'limit' })] } },
      });
    });
  });

  describe('getStats', () => {
    it('should delegate to memoriesService.getStats with userId', async () => {
      const payload = {
        total: 10,
        active: 8,
        archived: 2,
        relationsTotal: 15,
        avgRelationsPerMemory: 3.75,
        orphans: 1,
        topConnected: { id: 'mem-1', title: 'Top', relationCount: 6 },
      };
      memoriesService.getStats.mockResolvedValue(payload);

      const result = await controller.getStats(mockReq);

      expect(memoriesService.getStats).toHaveBeenCalledWith('user-1', ['team-1'], 'tenant-1');
      expect(result).toEqual(payload);
    });

    it('covers all the caller teams when no active team is resolved (ALY-24 AC-06)', async () => {
      memoriesService.getStats.mockResolvedValue({});
      const reqMulti = {
        user: { userId: 'user-1', tenantId: 'tenant-1', teamIds: ['team-1', 'team-2'] },
      };

      await controller.getStats(reqMulti);

      expect(memoriesService.getStats).toHaveBeenCalledWith('user-1', ['team-1', 'team-2'], 'tenant-1');
    });

    it('passes an empty team set for a caller with no teams', async () => {
      memoriesService.getStats.mockResolvedValue({});
      const reqNoTeam = {
        user: { userId: 'user-1', tenantId: 'tenant-1', teamIds: [] },
      };

      await controller.getStats(reqNoTeam);

      expect(memoriesService.getStats).toHaveBeenCalledWith('user-1', [], 'tenant-1');
    });
  });

  describe('listTags (ALY-126 AC-10)', () => {
    it('delegates with the caller scope and returns string[]', async () => {
      memoriesService.listTagNames.mockResolvedValue(['b', 'a']);
      const result = await controller.listTags(mockReq);
      expect(memoriesService.listTagNames).toHaveBeenCalledWith('user-1', ['team-1'], 'tenant-1');
      expect(result).toEqual(['b', 'a']);
    });

    it('is routed before :id (GET /memories/tags does not hit the id validation)', async () => {
      const proto = MemoriesController.prototype as any;
      const names = Object.getOwnPropertyNames(proto).filter((n) => n !== 'constructor');
      const pathOf = (n: string) => Reflect.getMetadata('path', proto[n]);
      const order = names.filter((n) => ['tags', ':id'].includes(pathOf(n)) && Reflect.getMetadata('method', proto[n]) === 0);
      expect(order.map(pathOf)).toEqual(['tags', ':id']);
    });
  });

  describe('findOne', () => {
    const scope = { userId: 'user-1', tenantId: 'tenant-1', teamIds: ['team-1'] };

    it('reads through getReadable with the caller scope, id and returnContent flag (AC-04)', async () => {
      const expected = { id: 'mem-1', title: 'Memory', owned: true };
      memoriesService.getReadable.mockResolvedValue(expected);

      const result = await controller.findOne(mockReq, 'mem-1', 'true');

      expect(memoriesService.getReadable).toHaveBeenCalledWith(scope, 'mem-1', true);
      expect(memoriesService.get).not.toHaveBeenCalled();
      expect(result).toEqual(expected);
    });

    it('covers all the caller teams when no active team is resolved', async () => {
      memoriesService.getReadable.mockResolvedValue({});
      const reqMulti = {
        user: { userId: 'user-1', tenantId: 'tenant-1', teamIds: ['team-1', 'team-2'] },
      };

      await controller.findOne(reqMulti, 'mem-1', undefined);

      expect(memoriesService.getReadable).toHaveBeenCalledWith(
        { userId: 'user-1', tenantId: 'tenant-1', teamIds: ['team-1', 'team-2'] },
        'mem-1',
        false,
      );
    });

    it('should default content to false', async () => {
      memoriesService.getReadable.mockResolvedValue({});

      await controller.findOne(mockReq, 'mem-1', undefined);

      expect(memoriesService.getReadable).toHaveBeenCalledWith(scope, 'mem-1', false);
    });

    it('treats content query "1" as true', async () => {
      memoriesService.getReadable.mockResolvedValue({});

      await controller.findOne(mockReq, 'mem-1', '1');

      expect(memoriesService.getReadable).toHaveBeenCalledWith(scope, 'mem-1', true);
    });

    it('sets the ETag from updated_at', async () => {
      const res = { setHeader: jest.fn() } as any;
      memoriesService.getReadable.mockResolvedValue({
        updated_at: new Date('2026-01-01T00:00:00Z'),
      });

      await controller.findOne(mockReq, 'mem-1', undefined, res);

      expect(res.setHeader).toHaveBeenCalledWith('ETag', '2026-01-01T00:00:00.000Z');
    });
  });

  describe('update', () => {
    it('should call service.update with userId, id, and dto', async () => {
      const dto = { title: 'Updated Memory' };
      const expected = { id: 'mem-1', title: 'Updated Memory', updated_at: new Date('2026-05-10T10:00:00Z') };
      memoriesService.update.mockResolvedValue(expected);

      const res = { setHeader: jest.fn() } as any;
      const result = await controller.update(mockReq, 'mem-1', dto as any, undefined, res);

      expect(memoriesService.update).toHaveBeenCalledWith(SCOPE, 'mem-1', dto, undefined);
      expect(result).toEqual(expected);
    });

    it('should forward If-Match header to service.update and set ETag', async () => {
      const dto = { title: 'X' };
      const updatedAt = new Date('2026-05-10T11:00:00.000Z');
      const expected = { id: 'mem-1', title: 'X', updated_at: updatedAt };
      memoriesService.update.mockResolvedValue(expected);

      const res = { setHeader: jest.fn() } as any;
      const ifMatch = '2026-05-10T10:00:00.000Z';
      await controller.update(mockReq, 'mem-1', dto as any, ifMatch, res);

      expect(memoriesService.update).toHaveBeenCalledWith(SCOPE, 'mem-1', dto, ifMatch);
      expect(res.setHeader).toHaveBeenCalledWith('ETag', updatedAt.toISOString());
    });
  });

  describe('remove', () => {
    it('should call service.delete with userId and id', async () => {
      const expected = { message: 'Deleted' };
      memoriesService.delete.mockResolvedValue(expected);

      const result = await controller.remove(mockReq, 'mem-1');

      expect(memoriesService.delete).toHaveBeenCalledWith(SCOPE, 'mem-1');
      expect(result).toEqual(expected);
    });
  });

  describe('getGraph', () => {
    it('forwards userId, id and query to graphService.getGraph', async () => {
      const payload = {
        rootMemoryId: 'mem-1',
        nodes: [], edges: [],
        stats: { totalNodes: 0, totalEdges: 0, maxDepthReached: 0 },
      };
      graphService.getGraph.mockResolvedValue(payload);

      const query = { depth: 3, limit: 20 } as any;
      const result = await controller.getGraph(mockReq, 'mem-1', query);

      expect(graphService.getGraph).toHaveBeenCalledWith('user-1', 'mem-1', query, 'team-1', SCOPE);
      expect(result).toBe(payload);
    });
  });

  describe('getFullGraph (TEMA-2043)', () => {
    it('threads userId and only the active team to graphService.getFullGraph', async () => {
      const payload = {
        nodes: [], edges: [],
        stats: { totalNodes: 0, totalEdges: 0 },
      };
      graphService.getFullGraph.mockResolvedValue(payload);

      const query = { sectors: ['decisions'], min_strength: 0.5 } as any;
      const result = await controller.getFullGraph(mockReq, query);

      expect(graphService.getFullGraph).toHaveBeenCalledWith(
        { userId: 'user-1', visibleTeamIds: ['team-1'], tenantId: 'tenant-1' },
        query,
      );
      expect(result).toBe(payload);
    });

    it('covers all the caller teams when no active team is resolved (ALY-24 AC-06)', async () => {
      graphService.getFullGraph.mockResolvedValue({
        nodes: [], edges: [],
        stats: { totalNodes: 0, totalEdges: 0 },
      });
      const reqMulti = {
        user: { userId: 'user-1', tenantId: 'tenant-1', teamIds: ['team-1', 'team-2'] },
      };

      await controller.getFullGraph(reqMulti, {} as any);

      expect(graphService.getFullGraph).toHaveBeenCalledWith(
        { userId: 'user-1', visibleTeamIds: ['team-1', 'team-2'], tenantId: 'tenant-1' },
        {},
      );
    });

    it('passes an empty team set when the caller has no teams', async () => {
      graphService.getFullGraph.mockResolvedValue({
        nodes: [], edges: [],
        stats: { totalNodes: 0, totalEdges: 0 },
      });
      const reqNoTeam = {
        user: { userId: 'user-1', tenantId: 'tenant-1', teamIds: [] },
      };

      await controller.getFullGraph(reqNoTeam, {} as any);

      expect(graphService.getFullGraph).toHaveBeenCalledWith(
        { userId: 'user-1', visibleTeamIds: [], tenantId: 'tenant-1' },
        {},
      );
    });
  });

  describe('getRelations', () => {
    it('forwards userId, id and query to graphService.getRelations', async () => {
      const payload = { memoryId: 'mem-1', outgoing: [], incoming: [] };
      graphService.getRelations.mockResolvedValue(payload);

      const query = { direction: 'both' } as any;
      const result = await controller.getRelations(mockReq, 'mem-1', query);

      expect(graphService.getRelations).toHaveBeenCalledWith('user-1', 'mem-1', query, SCOPE);
      expect(result).toBe(payload);
    });
  });

  describe('updateAccess', () => {
    it('should call service.updateAccessCount with id and userId', async () => {
      const expected = { accessCount: 5 };
      memoriesService.updateAccessCount.mockResolvedValue(expected);

      const result = await controller.updateAccess(mockReq, 'mem-1');

      expect(memoriesService.updateAccessCount).toHaveBeenCalledWith(SCOPE, 'mem-1');
      expect(result).toEqual(expected);
    });
  });

  describe('relocation routes (TEMA-2071/2073/2076)', () => {
    it('listRelocationCandidates threads context and applies default pagination', async () => {
      relocationService.listCandidates.mockResolvedValue({
        candidates: [],
        total: 0,
        alreadyPrompted: false,
      });

      const result = await controller.listRelocationCandidates(mockReq, {} as any);

      expect(relocationService.listCandidates).toHaveBeenCalledWith(expectedCtx, {
        limit: 20,
        offset: 0,
      });
      expect(result).toEqual({
        candidates: [],
        total: 0,
        alreadyPrompted: false,
        limit: 20,
        offset: 0,
      });
    });

    it('listRelocationCandidates forwards explicit limit/offset', async () => {
      relocationService.listCandidates.mockResolvedValue({
        candidates: [],
        total: 5,
        alreadyPrompted: true,
      });

      await controller.listRelocationCandidates(mockReq, { limit: 10, offset: 5 } as any);

      expect(relocationService.listCandidates).toHaveBeenCalledWith(expectedCtx, {
        limit: 10,
        offset: 5,
      });
    });

    it('applyRelocations threads context and the approved list, wraps results', async () => {
      const dto = { relocations: [{ memoryId: 'mem-1', sector: 'decisions' }] };
      const results = [{ memoryId: 'mem-1', action: 'relocated', reason: 'ok' }];
      relocationService.applyRelocations.mockResolvedValue(results);

      const result = await controller.applyRelocations(mockReq, dto as any);

      expect(relocationService.applyRelocations).toHaveBeenCalledWith(
        expectedCtx,
        dto.relocations,
      );
      expect(result).toEqual({ results });
    });

    it('dismissRelocation calls relocationService.dismiss and confirms', async () => {
      relocationService.dismiss.mockResolvedValue(undefined);

      const result = await controller.dismissRelocation(mockReq);

      expect(relocationService.dismiss).toHaveBeenCalledWith(expectedCtx);
      expect(result).toEqual({ dismissed: true });
    });
  });

  describe('getPreferences', () => {
    const payload = {
      items: [
        {
          id: 'pref-1',
          title: 'Coding style',
          content: 'Prefers tabs over spaces',
          tags: ['preference'],
          createdAt: new Date('2026-01-01'),
          updatedAt: new Date('2026-01-02'),
        },
      ],
    };

    // ALY-193 AC-14 / BR-07 / D-24: req.user shapes copied from AuthGuard
    // (JWT, PAT and MCP delegation branches); each case uses its own tenant
    // so a hard-coded or mixed-up tenant cannot pass.
    it.each([
      [
        'JWT',
        {
          userId: 'user-1',
          email: 'u@example.com',
          name: 'User',
          tenantId: 'tenant-jwt',
          teamId: 'team-1',
          teamIds: ['team-1'],
          tenantMfaRequired: false,
          mfaVerifiedAt: null,
        },
        'tenant-jwt',
      ],
      [
        'PAT',
        {
          userId: 'user-1',
          tenantId: 'tenant-pat',
          teamId: 'team-1',
          teamIds: ['team-1'],
          isPat: true,
        },
        'tenant-pat',
      ],
      [
        'MCP delegation',
        {
          userId: 'user-1',
          tenantId: 'tenant-mcp',
          teamId: 'team-1',
          teamIds: ['team-1'],
          grantId: 'grant-1',
          clientId: 'client-1',
          resource: 'https://api.example.com/mcp',
          scopes: ['memories:read'],
          isMcpDelegation: true,
        },
        'tenant-mcp',
      ],
    ])('passes the %s principal\'s resolved tenant to getPreferencesBriefing', async (_name, user, tenant) => {
      memoriesService.getPreferencesBriefing.mockResolvedValue(payload);

      const result = await controller.getPreferences({ user });

      expect(memoriesService.getPreferencesBriefing).toHaveBeenCalledTimes(1);
      expect(memoriesService.getPreferencesBriefing).toHaveBeenCalledWith('user-1', tenant);
      expect(result).toEqual(payload);
    });

    it('passes null as the tenant when the request has no resolved tenant', async () => {
      memoriesService.getPreferencesBriefing.mockResolvedValue({ items: [] });

      const result = await controller.getPreferences({
        user: { userId: 'user-1', tenantId: undefined, teamIds: [] },
      });

      expect(memoriesService.getPreferencesBriefing).toHaveBeenCalledWith('user-1', null);
      expect(result).toEqual({ items: [] });
    });

    it('takes the tenant only from req.user, never from an x-tenant-id header or a tenantId query', async () => {
      memoriesService.getPreferencesBriefing.mockResolvedValue({ items: [] });

      await controller.getPreferences({
        user: { userId: 'user-1', tenantId: 'tenant-jwt', teamId: 'team-1', teamIds: ['team-1'] },
        headers: { 'x-tenant-id': 'tenant-other' },
        query: { tenantId: 'tenant-other' },
      });

      expect(memoriesService.getPreferencesBriefing).toHaveBeenCalledWith('user-1', 'tenant-jwt');
    });

    it('returns an empty items list when there are no pinned preferences', async () => {
      memoriesService.getPreferencesBriefing.mockResolvedValue({ items: [] });

      const result = await controller.getPreferences(mockReq);

      expect(result).toEqual({ items: [] });
    });
  });

  describe('skill link routes', () => {
    it('createSkillLink forwards user, memory id, and dto', async () => {
      const dto = { skill_id: 'sk-1', strength: 0.5 } as any;
      const created = { id: 'link-1' };
      skillLinkService.createLink.mockResolvedValue(created);

      const result = await controller.createSkillLink(mockReq, 'mem-1', dto);

      expect(skillLinkService.createLink).toHaveBeenCalledWith(SCOPE, 'mem-1', dto);
      expect(result).toEqual(created);
    });

    it('deleteSkillLink forwards user, memory id, and skill id', async () => {
      skillLinkService.deleteLink.mockResolvedValue({ ok: true });

      const result = await controller.deleteSkillLink(mockReq, 'mem-1', SKILL_UUID);

      expect(skillLinkService.deleteLink).toHaveBeenCalledWith(SCOPE, 'mem-1', SKILL_UUID);
      expect(result).toEqual({ ok: true });
    });

    it('getSkillLinks lists links for a memory', async () => {
      const rows = [{ skillId: 'sk-1' }];
      skillLinkService.getMemorySkillLinks.mockResolvedValue(rows);

      const result = await controller.getSkillLinks(mockReq, 'mem-1');

      expect(skillLinkService.getMemorySkillLinks).toHaveBeenCalledWith(SCOPE, 'mem-1');
      expect(result).toEqual(rows);
    });

    it('updateSkillLink updates strength when provided', async () => {
      skillLinkService.updateStrength.mockResolvedValue({ strength: 0.9 });

      const result = await controller.updateSkillLink(mockReq, 'mem-1', SKILL_UUID, {
        strength: 0.9,
      } as any);

      expect(skillLinkService.updateStrength).toHaveBeenCalledWith(
        SCOPE, 'mem-1', SKILL_UUID, 0.9,
      );
      expect(result).toEqual({ strength: 0.9 });
    });

    it('updateSkillLink without strength still authorizes first, then answers success', async () => {
      memoriesService.requireOwned.mockResolvedValue({ id: 'mem-1' });

      const result = await controller.updateSkillLink(mockReq, 'mem-1', SKILL_UUID, {} as any);

      expect(memoriesService.requireOwned).toHaveBeenCalledWith(SCOPE, 'mem-1');
      expect(skillLinkService.updateStrength).not.toHaveBeenCalled();
      expect(result).toEqual({ success: true });
    });

    it('updateSkillLink without strength: 403 for a non-author', async () => {
      memoriesService.requireOwned.mockRejectedValue(new ForbiddenException('memories.forbidden'));

      await expect(
        controller.updateSkillLink(mockReq, 'mem-1', SKILL_UUID, {} as any),
      ).rejects.toThrow(ForbiddenException);
    });

    it('updateSkillLink without strength: 404 for an invisible memory', async () => {
      memoriesService.requireOwned.mockRejectedValue(new NotFoundException('memories.not_found'));

      await expect(
        controller.updateSkillLink(mockReq, 'mem-1', SKILL_UUID, {} as any),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // ALY-36 AC-02/AC-03: real HTTP stack (pipes + route order), service mocked.
  describe('HTTP: id validation, route order, 403/404 pass-through', () => {
    const UUID = '3f000000-0000-4000-8000-000000000001';
    let app: INestApplication;

    beforeEach(async () => {
      const moduleRef = await Test.createTestingModule({
        controllers: [MemoriesController],
        providers: [
          { provide: MemoriesService, useValue: memoriesService },
          { provide: SmartMemoryService, useValue: smartMemoryService },
          { provide: MemoryGraphService, useValue: graphService },
          { provide: MemorySkillLinkService, useValue: skillLinkService },
          { provide: RelocationService, useValue: relocationService },
          { provide: I18nService, useValue: createMockI18nService() },
        ],
      })
        .overrideGuard(MemoryScopeGuard).useValue({ canActivate: () => true })
        .overrideGuard(AuthGuard)
        .useValue({
          canActivate: (ctx: any) => {
            ctx.switchToHttp().getRequest().user = mockReq.user;
            return true;
          },
        })
        .compile();
      app = moduleRef.createNestApplication();
      await app.init();
    });

    afterEach(async () => {
      await app.close();
    });

    async function buildAppWithRealService(repo: Record<string, jest.Mock>): Promise<INestApplication> {
      const moduleRef = await Test.createTestingModule({
        controllers: [MemoriesController],
        providers: [
          { provide: MemoriesService, useValue: new MemoriesService(repo as any, {} as any, {} as any, {} as any) },
          { provide: SmartMemoryService, useValue: smartMemoryService },
          { provide: MemoryGraphService, useValue: graphService },
          { provide: MemorySkillLinkService, useValue: skillLinkService },
          { provide: RelocationService, useValue: relocationService },
          { provide: I18nService, useValue: createMockI18nService() },
        ],
      })
        .overrideGuard(MemoryScopeGuard).useValue({ canActivate: () => true })
        .overrideGuard(AuthGuard)
        .useValue({
          canActivate: (ctx: any) => {
            ctx.switchToHttp().getRequest().user = mockReq.user;
            return true;
          },
        })
        .compile();
      const a = moduleRef.createNestApplication();
      await a.init();
      return a;
    }

    it.each([
      ['patch', '/memories/not-a-uuid'],
      ['delete', '/memories/not-a-uuid'],
      ['post', '/memories/not-a-uuid/access'],
      ['post', '/memories/not-a-uuid/skill-links'],
      ['delete', '/memories/not-a-uuid/skill-links/sk-1'],
      ['patch', '/memories/not-a-uuid/skill-links/sk-1'],
      ['delete', `/memories/${SKILL_UUID}/skill-links/not-a-uuid`],
      ['patch', `/memories/${SKILL_UUID}/skill-links/not-a-uuid`],
      ['get', '/memories/not-a-uuid'],
      ['get', '/memories/not-a-uuid/graph'],
      ['get', '/memories/not-a-uuid/relations'],
    ])('%s %s answers 400 for a malformed id and never reaches a service', async (method, url) => {
      const res = await (request(app.getHttpServer()) as any)[method](url).send({});
      expect(res.status).toBe(400);
      expect(memoriesService.update).not.toHaveBeenCalled();
      expect(memoriesService.delete).not.toHaveBeenCalled();
      expect(memoriesService.updateAccessCount).not.toHaveBeenCalled();
      expect(memoriesService.getReadable).not.toHaveBeenCalled();
      expect(skillLinkService.createLink).not.toHaveBeenCalled();
      expect(graphService.getGraph).not.toHaveBeenCalled();
      expect(graphService.getRelations).not.toHaveBeenCalled();
    });

    it('static routes still win over :id (stats / preferences / graph are not UUID-validated)', async () => {
      memoriesService.getStats.mockResolvedValue({ total: 0 });
      memoriesService.getPreferencesBriefing.mockResolvedValue({ items: [] });
      graphService.getFullGraph.mockResolvedValue({ nodes: [], edges: [] });
      relocationService.listCandidates.mockResolvedValue({ candidates: [], total: 0, alreadyPrompted: false });

      for (const url of ['/memories/stats', '/memories/preferences', '/memories/graph', '/memories/relocation-candidates']) {
        const res = await request(app.getHttpServer()).get(url);
        expect(res.status).toBe(200);
      }
      expect(memoriesService.getStats).toHaveBeenCalled();
      expect(memoriesService.getReadable).not.toHaveBeenCalled();
    });

    it('GET /memories/preferences ignores x-tenant-id and ?tenantId and uses the guard-resolved tenant (ALY-193 AC-14)', async () => {
      memoriesService.getPreferencesBriefing.mockResolvedValue({ items: [] });

      const res = await request(app.getHttpServer())
        .get('/memories/preferences?tenantId=tenant-other')
        .set('x-tenant-id', 'tenant-other');

      expect(res.status).toBe(200);
      expect(memoriesService.getPreferencesBriefing).toHaveBeenCalledWith('user-1', 'tenant-1');
    });

    describe('AC-01: graph and relations read a teammate team memory (real MemoryGraphService)', () => {
      const build = async (visible: boolean) => {
        const memoriesRepo = {
          getVisible: jest.fn().mockResolvedValue(visible ? { id: UUID, user_id: 'mate' } : null),
          getOwned: jest.fn(),
        };
        const relationsRepo = {
          withQueryTimeout: jest.fn(async (cb: any) => cb({})),
          findGraph: jest.fn().mockResolvedValue({ nodes: [], maxDepthReached: 0 }),
          findEdges: jest.fn().mockResolvedValue([]),
          findDirectRelations: jest.fn().mockResolvedValue([]),
        };
        const moduleRef = await Test.createTestingModule({
          controllers: [MemoriesController],
          providers: [
            { provide: MemoriesService, useValue: memoriesService },
            { provide: SmartMemoryService, useValue: smartMemoryService },
            { provide: MemoryGraphService, useValue: new MemoryGraphService(memoriesRepo as any, relationsRepo as any) },
            { provide: MemorySkillLinkService, useValue: skillLinkService },
            { provide: RelocationService, useValue: relocationService },
            { provide: I18nService, useValue: createMockI18nService() },
          ],
        })
          .overrideGuard(MemoryScopeGuard).useValue({ canActivate: () => true })
          .overrideGuard(AuthGuard)
          .useValue({
            canActivate: (ctx: any) => {
              ctx.switchToHttp().getRequest().user = mockReq.user;
              return true;
            },
          })
          .compile();
        const a = moduleRef.createNestApplication();
        await a.init();
        return { a, memoriesRepo, relationsRepo };
      };

      it('a member gets 200 from /:id/graph and /:id/relations with the request scope passed through', async () => {
        const { a, memoriesRepo, relationsRepo } = await build(true);
        try {
          expect((await request(a.getHttpServer()).get(`/memories/${UUID}/graph`)).status).toBe(200);
          expect((await request(a.getHttpServer()).get(`/memories/${UUID}/relations`)).status).toBe(200);
          expect(memoriesRepo.getVisible).toHaveBeenCalledWith(SCOPE, UUID, { includeInvalidated: true });
          expect(memoriesRepo.getOwned).not.toHaveBeenCalled();
          expect(relationsRepo.findGraph).toHaveBeenCalledWith(UUID, SCOPE, expect.anything(), expect.anything());
          expect(relationsRepo.findDirectRelations).toHaveBeenCalledWith(UUID, SCOPE, expect.anything());
        } finally {
          await a.close();
        }
      });

      it('an outsider gets 404 from both routes', async () => {
        const { a, relationsRepo } = await build(false);
        try {
          expect((await request(a.getHttpServer()).get(`/memories/${UUID}/graph`)).status).toBe(404);
          expect((await request(a.getHttpServer()).get(`/memories/${UUID}/relations`)).status).toBe(404);
          expect(relationsRepo.findGraph).not.toHaveBeenCalled();
          expect(relationsRepo.findDirectRelations).not.toHaveBeenCalled();
        } finally {
          await a.close();
        }
      });
    });

    it('PATCH with a valid UUID reaches the service with the caller scope', async () => {
      memoriesService.update.mockResolvedValue({ id: UUID, updated_at: new Date('2026-05-10T10:00:00Z') });
      const res = await request(app.getHttpServer()).patch(`/memories/${UUID}`).send({ title: 'X' });
      expect(res.status).toBe(200);
      expect(memoriesService.update).toHaveBeenCalledWith(SCOPE, UUID, { title: 'X' }, undefined);
    });

    it('a non-author gets 403 memories.forbidden on PATCH/DELETE/access/skill-link/relocation', async () => {
      const forbidden = () => new ForbiddenException('memories.forbidden');
      memoriesService.update.mockRejectedValue(forbidden());
      memoriesService.delete.mockRejectedValue(forbidden());
      memoriesService.updateAccessCount.mockRejectedValue(forbidden());
      skillLinkService.createLink.mockRejectedValue(forbidden());
      skillLinkService.deleteLink.mockRejectedValue(forbidden());
      skillLinkService.updateStrength.mockRejectedValue(forbidden());
      relocationService.applyRelocations.mockRejectedValue(forbidden());

      const server = app.getHttpServer();
      const calls = [
        () => request(server).patch(`/memories/${UUID}`).send({ title: 'X' }),
        () => request(server).delete(`/memories/${UUID}`),
        () => request(server).post(`/memories/${UUID}/access`),
        () => request(server).post(`/memories/${UUID}/skill-links`).send({ skill_id: SKILL_UUID }),
        () => request(server).delete(`/memories/${UUID}/skill-links/${SKILL_UUID}`),
        () => request(server).patch(`/memories/${UUID}/skill-links/${SKILL_UUID}`).send({ strength: 0.5 }),
        () => request(server).post('/memories/relocation-candidates/apply').send({
          relocations: [{ memoryId: UUID, sector: 'decisions' }],
        }),
      ];
      for (const call of calls) {
        const res = await call();
        expect(res.status).toBe(403);
        expect(JSON.stringify(res.body)).toContain('memories.forbidden');
        expect(JSON.stringify(res.body)).not.toContain('user-');
      }
    });

    it('REAL requireOwned: nonexistent and invisible ids yield byte-identical 404 bodies over HTTP', async () => {
      const repo = { getOwned: jest.fn().mockResolvedValue(null), getVisible: jest.fn() };
      const realApp = await buildAppWithRealService(repo);
      try {
        const nonexistent = '3f000000-0000-4000-8000-0000000000aa';
        const invisible = '3f000000-0000-4000-8000-0000000000bb';
        // Both are "null" for the caller: nonexistent has no row; invisible has a
        // row the visibility predicate filters out. The service cannot tell them apart.
        repo.getVisible.mockResolvedValue(null);
        const a = await request(realApp.getHttpServer()).patch(`/memories/${nonexistent}`).send({ title: 'X' });
        const b = await request(realApp.getHttpServer()).patch(`/memories/${invisible}`).send({ title: 'X' });
        expect(a.status).toBe(404);
        expect(b.status).toBe(404);
        expect(a.text).toBe(b.text);
        expect(a.body.message).toBe('memories.not_found');
        expect(repo.getVisible).toHaveBeenCalledTimes(2);
      } finally {
        await realApp.close();
      }
    });

    it('REAL requireOwned: a visible non-authored memory is 403 with no author in the body', async () => {
      const repo = {
        getOwned: jest.fn().mockResolvedValue(null),
        getVisible: jest.fn().mockResolvedValue({ id: UUID, user_id: 'author-user-id-9' }),
      };
      const realApp = await buildAppWithRealService(repo);
      try {
        const res = await request(realApp.getHttpServer()).delete(`/memories/${UUID}`);
        expect(res.status).toBe(403);
        expect(res.body.message).toBe('memories.forbidden');
        expect(res.text).not.toContain('author-user-id-9');
      } finally {
        await realApp.close();
      }
    });

    it('all memory id routes declare ParseUUIDPipe on :id (mutations, GET :id, skill-links)', () => {
      const names = ['findOne', 'update', 'remove', 'updateAccess', 'createSkillLink', 'deleteSkillLink', 'getSkillLinks', 'updateSkillLink'];
      for (const name of names) {
        const meta = Reflect.getMetadata(ROUTE_ARGS_METADATA, MemoriesController, name) ?? {};
        const idArg: any = Object.values(meta).find((m: any) => m.data === 'id');
        expect(idArg?.pipes ?? []).toContain(ParseUUIDPipe);
      }
    });

    it('CreateMemorySkillLinkDto rejects a non-UUID skill_id', async () => {
      const { validate } = await import('class-validator');
      const { plainToInstance } = await import('class-transformer');
      const { CreateMemorySkillLinkDto } = await import(
        '../../../../modules/memories/dto/memory-skill-link.dto.js'
      );
      const bad = await validate(plainToInstance(CreateMemorySkillLinkDto, { skill_id: 'sk-1' }));
      const good = await validate(plainToInstance(CreateMemorySkillLinkDto, { skill_id: SKILL_UUID }));
      expect(bad.map((e) => e.property)).toEqual(['skill_id']);
      expect(good).toEqual([]);
    });

    it('skillId on delete/update declares ParseUUIDPipe; the create body takes a UUID skill_id', () => {
      for (const name of ['deleteSkillLink', 'updateSkillLink']) {
        const meta = Reflect.getMetadata(ROUTE_ARGS_METADATA, MemoriesController, name) ?? {};
        const arg: any = Object.values(meta).find((m: any) => m.data === 'skillId');
        expect(arg?.pipes ?? []).toContain(ParseUUIDPipe);
      }
    });
  });
});
