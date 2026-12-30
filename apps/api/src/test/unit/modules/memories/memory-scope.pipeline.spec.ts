import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { I18nService } from 'nestjs-i18n';
import request from 'supertest';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';
import { PermissionsService } from '../../../../access/permissions/permissions.service.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { EmbeddingsController } from '../../../../modules/embeddings/embeddings.controller.js';
import { EmbeddingsService } from '../../../../modules/embeddings/embeddings.service.js';
import { EmbeddingsRepository } from '../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import { MemoriesController } from '../../../../modules/memories/memories.controller.js';
import { MemoriesService } from '../../../../modules/memories/memories.service.js';
import { MemoryGraphService } from '../../../../modules/memories/memory-graph.service.js';
import { MemorySkillLinkService } from '../../../../modules/memories/memory-skill-link.service.js';
import { MemoryScopeGuard } from '../../../../modules/memories/memory-scope.guard.js';
import { RelocationService } from '../../../../modules/memories/relocation.service.js';
import { SmartMemoryService } from '../../../../modules/memories/smart-memory.service.js';
import { SkillsController } from '../../../../modules/skills/skills.controller.js';
import { SkillsService } from '../../../../modules/skills/skills.service.js';
import { SkillCorrelationService } from '../../../../modules/skills/skill-correlation.service.js';
import { SkillDistributionService } from '../../../../modules/skills/skill-distribution.service.js';
import { CanonicalSkillValidator } from '../../../../modules/skills/canonical-skill/canonical-skill.validator.js';
import { createMockI18nService } from '../../../mocks.js';

/**
 * ALY-36.16: the REAL MemoryScopeGuard behind the REAL Nest request path. AuthGuard is a stub
 * (401 without the x-user header, otherwise sets req.user); permissions are fakes.
 */
const SKILL_ID = '11111111-1111-4111-8111-111111111111';
const MEM_ID = '22222222-2222-4222-8222-222222222222';

describe('MemoryScopeGuard through the Nest pipeline', () => {
  const original = process.env.MEMORY_SCOPE_ENFORCEMENT;
  let app: INestApplication;
  let hasPermission: jest.Mock;
  let count: jest.Mock;
  let warn: jest.SpyInstance;

  beforeAll(async () => {
    hasPermission = jest.fn();
    count = jest.fn();
    const moduleRef = await Test.createTestingModule({
      controllers: [MemoriesController, EmbeddingsController, SkillsController],
      providers: [
        MemoryScopeGuard,
        { provide: PermissionsService, useValue: { hasPermission: (...a: unknown[]) => hasPermission(...a) } },
        { provide: PrismaService, useValue: { accessGroupPermission: { count: (...a: unknown[]) => count(...a) } } },
        { provide: MemoriesService, useValue: { getReadable: jest.fn().mockResolvedValue({ id: MEM_ID }) } },
        { provide: SmartMemoryService, useValue: {} },
        { provide: MemoryGraphService, useValue: {} },
        { provide: MemorySkillLinkService, useValue: { getSkillMemoryLinks: jest.fn().mockResolvedValue([]) } },
        { provide: RelocationService, useValue: {} },
        { provide: I18nService, useValue: createMockI18nService() },
        {
          provide: EmbeddingsService,
          useValue: {
            generateQueryEmbedding: jest.fn().mockResolvedValue([0.1]),
            formatEmbeddingForPg: jest.fn().mockReturnValue('[0.1]'),
            generateDocumentEmbedding: jest.fn(),
          },
        },
        {
          provide: EmbeddingsRepository,
          useValue: {
            searchSimilar: jest.fn().mockResolvedValue([]),
            getMemoriesWithoutEmbedding: jest.fn().mockResolvedValue([]),
          },
        },
        { provide: SkillsService, useValue: {} },
        { provide: SkillCorrelationService, useValue: {} },
        { provide: SkillDistributionService, useValue: {} },
        { provide: CanonicalSkillValidator, useValue: {} },
      ],
    })
      .overrideGuard(AuthGuard)
      .useValue({
        canActivate: (ctx: any) => {
          const req = ctx.switchToHttp().getRequest();
          if (!req.headers['x-user']) throw new UnauthorizedException();
          req.user = { userId: req.headers['x-user'], tenantId: 'tenant-1', teamIds: [] };
          return true;
        },
      })
      .overrideGuard(PermissionsGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    await app.init();
  });
  afterAll(async () => {
    await app.close();
    if (original === undefined) delete process.env.MEMORY_SCOPE_ENFORCEMENT;
    else process.env.MEMORY_SCOPE_ENFORCEMENT = original;
  });
  beforeEach(() => {
    hasPermission.mockReset();
    count.mockReset();
    warn = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  const cases: Array<[string, 'get' | 'post', string, string, string]> = [
    ['memories route', 'get', `/api/memories/${MEM_ID}`, 'GET /api/memories/:id', 'memories:select'],
    ['index memories', 'post', '/api/embeddings/index/memories', 'POST /api/embeddings/index/memories', 'memories:update'],
    ['embeddings search', 'post', '/api/embeddings/search', 'POST /api/embeddings/search', 'memories:select'],
    ['skill memory-links', 'get', `/api/skills/${SKILL_ID}/memory-links`, 'GET /api/skills/:id/memory-links', 'memories:select'],
  ];
  const call = (method: 'get' | 'post', url: string, user = 'user-1') => {
    const r = request(app.getHttpServer())[method](url);
    if (method === 'post') r.send({ query: 'q' });
    return user ? r.set('x-user', user) : r;
  };

  describe.each(cases)('%s', (_n, method, url, route, scope) => {
    it('on: denied user gets 403 naming the scope; granted user gets 200', async () => {
      process.env.MEMORY_SCOPE_ENFORCEMENT = 'on';
      hasPermission.mockResolvedValue(false);
      count.mockResolvedValue(1);
      const denied = await call(method, url);
      expect(denied.status).toBe(403);
      const body = JSON.stringify(denied.body);
      expect(body).toContain('MISSING_PERMISSION');
      expect(body).toContain('memories.scope_required');
      expect(body).toContain(scope);
      hasPermission.mockResolvedValue(true);
      expect((await call(method, url)).status).toBeLessThan(300);
    });

    it('log: denied user passes and the would-deny carries exactly route, user id and scope', async () => {
      process.env.MEMORY_SCOPE_ENFORCEMENT = 'log';
      hasPermission.mockResolvedValue(false);
      count.mockResolvedValue(1);
      expect((await call(method, url)).status).toBeLessThan(300);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith('memory_scope.would_deny', {
        service: 'MemoryScopeGuard',
        method: 'canActivate',
        user: { id: 'user-1' },
        data: { event: 'memory_scope.would_deny', route, scope },
      });
    });

    it('off: never resolves permissions', async () => {
      process.env.MEMORY_SCOPE_ENFORCEMENT = 'off';
      expect((await call(method, url)).status).toBeLessThan(300);
      expect(hasPermission).not.toHaveBeenCalled();
      expect(count).not.toHaveBeenCalled();
    });

    it('on: an unauthenticated request is 401 before any scope check', async () => {
      process.env.MEMORY_SCOPE_ENFORCEMENT = 'on';
      const res = await call(method, url, '');
      expect(res.status).toBe(401);
      expect(hasPermission).not.toHaveBeenCalled();
    });
  });
});
