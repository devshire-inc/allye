import { Test, TestingModule } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../../../database/prisma.service.js';
import {
  ApiCatalogRepository,
  CreateSpecificationInput,
  CreateVersionInput,
  ExtractedEndpoint,
  ExtractedServer,
} from '../../../../../modules/api-catalog/infrastructure/api-catalog.repository.js';
import { EmbeddingsService } from '../../../../../modules/embeddings/embeddings.service.js';

const TEST_TENANT_ID = 'test-tenant-id';
const TEST_TEAM_ID = 'test-team-id';
const TEST_USER_ID = 'test-user-id';
const TEST_SPEC_ID = 'spec-001';
const TEST_VERSION_ID = 'ver-001';
const TEST_UUID = '550e8400-e29b-41d4-a716-446655440000';

const VIS = { userId: 'u-1', teamIds: ['t-1'], hasManagePermission: false };
const mockEmbeddingsService = {
  batchGenerateEmbeddings: jest.fn(),
  formatEmbeddingForPg: jest.fn(),
  batchGenerateEmbeddingsV2Preflip: jest.fn().mockResolvedValue(null), // ALY-38.10: v2 leg, null = v1 only
  recordV2WriteFailure: jest.fn(), // ALY-38.10: the writer counts unusable v2 results
};

const createMockPrisma = () => ({
  apiSpecification: {
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    count: jest.fn(),
  },
  apiVersion: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    create: jest.fn(),
    findMany: jest.fn(),
    update: jest.fn(),
  },
  apiEnvironment: {
    count: jest.fn(),
    updateMany: jest.fn(),
    findMany: jest.fn(),
    findUnique: jest.fn(),
    create: jest.fn(),
    createMany: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    aggregate: jest.fn(),
  },
  apiEndpointEmbedding: {
    createMany: jest.fn(),
    updateMany: jest.fn(),
    findMany: jest.fn(),
  },
  $queryRaw: jest.fn(),
  $executeRaw: jest.fn(),
  $transaction: jest.fn(),
});

/** Full SQL text of a `$queryRaw` tagged-template call, nested Prisma.sql fragments included. */
const rawSqlText = (call: unknown[]): string => {
  const [strings, ...values] = call as [string[], ...unknown[]];
  return strings.reduce(
    (acc, part, i) => acc + part + (i < values.length ? ((values[i] as { sql?: string })?.sql ?? '?') : ''),
    '',
  );
};

describe('ApiCatalogRepository', () => {
  let repository: ApiCatalogRepository;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ApiCatalogRepository,
        { provide: PrismaService, useValue: prisma },
        { provide: EmbeddingsService, useValue: mockEmbeddingsService },
      ],
    }).compile();

    repository = module.get<ApiCatalogRepository>(ApiCatalogRepository);
    jest.clearAllMocks();
  });

  // ─── findBySlug() ─────────────────────────────────────────────────────

  describe('findBySlug()', () => {
    it('should find a specification by tenant and slug excluding deleted', async () => {
      const spec = { id: TEST_SPEC_ID, slug: 'my-api', tenant_id: TEST_TENANT_ID, deleted_at: null };
      prisma.apiSpecification.findFirst.mockResolvedValue(spec);

      const result = await repository.findBySlug(TEST_TENANT_ID, 'my-api');

      expect(result).toEqual(spec);
      expect(prisma.apiSpecification.findFirst).toHaveBeenCalledWith({
        where: {
          tenant_id: TEST_TENANT_ID,
          slug: 'my-api',
          deleted_at: null,
        },
      });
    });

    it('should return null when slug is not found', async () => {
      prisma.apiSpecification.findFirst.mockResolvedValue(null);

      const result = await repository.findBySlug(TEST_TENANT_ID, 'nonexistent');

      expect(result).toBeNull();
    });
  });

  // ─── findByIdOrSlug() ─────────────────────────────────────────────────

  describe('findByIdOrSlug()', () => {
    it('should query by id when input is a UUID', async () => {
      const spec = { id: TEST_UUID, slug: 'my-api' };
      prisma.apiSpecification.findFirst.mockResolvedValue(spec);

      const result = await repository.findByIdOrSlug(TEST_TENANT_ID, TEST_UUID);

      expect(result).toEqual(spec);
      expect(prisma.apiSpecification.findFirst).toHaveBeenCalledWith({
        where: {
          id: TEST_UUID,
          tenant_id: TEST_TENANT_ID,
          deleted_at: null,
        },
        include: {
          current_version: true,
          environments: { orderBy: { position: 'asc' } },
        },
      });
    });

    it('should query by slug when input is not a UUID', async () => {
      const spec = { id: TEST_SPEC_ID, slug: 'my-api' };
      prisma.apiSpecification.findFirst.mockResolvedValue(spec);

      const result = await repository.findByIdOrSlug(TEST_TENANT_ID, 'my-api');

      expect(result).toEqual(spec);
      expect(prisma.apiSpecification.findFirst).toHaveBeenCalledWith({
        where: {
          slug: 'my-api',
          tenant_id: TEST_TENANT_ID,
          deleted_at: null,
        },
        include: {
          current_version: true,
          environments: { orderBy: { position: 'asc' } },
        },
      });
    });

    it('should return null when not found', async () => {
      prisma.apiSpecification.findFirst.mockResolvedValue(null);

      const result = await repository.findByIdOrSlug(TEST_TENANT_ID, 'nonexistent');

      expect(result).toBeNull();
    });
  });

  // ─── findByIdOrSlugWithDetails() ──────────────────────────────────────

  describe('findByIdOrSlugWithDetails()', () => {
    it('should query by id with full details when input is UUID', async () => {
      const spec = { id: TEST_UUID, slug: 'my-api', team: { id: TEST_TEAM_ID, name: 'Team' } };
      prisma.apiSpecification.findFirst.mockResolvedValue(spec);

      const result = await repository.findByIdOrSlugWithDetails(TEST_TENANT_ID, TEST_UUID);

      expect(result).toEqual(spec);
      const call = prisma.apiSpecification.findFirst.mock.calls[0][0];
      expect(call.where.id).toBe(TEST_UUID);
      expect(call.where.slug).toBeUndefined();
      expect(call.include.team).toBeDefined();
      expect(call.include.creator).toBeDefined();
      expect(call.include._count).toBeDefined();
    });

    it('should query by slug with full details when input is not UUID', async () => {
      prisma.apiSpecification.findFirst.mockResolvedValue(null);

      await repository.findByIdOrSlugWithDetails(TEST_TENANT_ID, 'my-api-slug');

      const call = prisma.apiSpecification.findFirst.mock.calls[0][0];
      expect(call.where.slug).toBe('my-api-slug');
      expect(call.where.id).toBeUndefined();
    });
  });

  // ─── findById() ────────────────────────────────────────────────────────

  describe('findById()', () => {
    it('should find a specification by id with current_version and environments', async () => {
      const spec = {
        id: TEST_SPEC_ID,
        current_version: { id: TEST_VERSION_ID, version: '1.0.0' },
        environments: [{ id: 'env-1', name: 'Production', base_url: 'https://api.example.com' }],
      };
      prisma.apiSpecification.findUnique.mockResolvedValue(spec);

      const result = await repository.findById(TEST_SPEC_ID);

      expect(result).toEqual(spec);
      expect(prisma.apiSpecification.findUnique).toHaveBeenCalledWith({
        where: { id: TEST_SPEC_ID },
        include: {
          current_version: true,
          environments: {
            orderBy: { position: 'asc' },
          },
        },
      });
    });
  });

  // ─── findByIdWithDetails() ─────────────────────────────────────────────

  describe('findByIdWithDetails()', () => {
    it('should find spec with full relational details', async () => {
      const spec = {
        id: TEST_SPEC_ID,
        current_version: {
          endpoint_embeddings: [{ id: 'emb-1', path: '/users', method: 'get' }],
        },
        environments: [],
        team: { id: TEST_TEAM_ID, name: 'Team' },
        creator: { id: TEST_USER_ID, name: 'User' },
        _count: { versions: 2, environments: 1 },
      };
      prisma.apiSpecification.findUnique.mockResolvedValue(spec);

      const result = await repository.findByIdWithDetails(TEST_SPEC_ID);

      expect(result).toEqual(spec);
      const call = prisma.apiSpecification.findUnique.mock.calls[0][0];
      expect(call.include.current_version.include.endpoint_embeddings).toBeDefined();
      expect(call.include.team).toBeDefined();
      expect(call.include.creator).toBeDefined();
      expect(call.include._count).toBeDefined();
    });

    it('should return null when spec not found', async () => {
      prisma.apiSpecification.findUnique.mockResolvedValue(null);

      const result = await repository.findByIdWithDetails('nonexistent');

      expect(result).toBeNull();
    });
  });

  // ─── findVersionById() ────────────────────────────────────────────────

  describe('findVersionById()', () => {
    it('should return version with specification relation', async () => {
      const version = {
        id: TEST_VERSION_ID,
        version: '1.0.0',
        specification: { id: TEST_SPEC_ID, tenant_id: TEST_TENANT_ID, deleted_at: null },
      };
      prisma.apiVersion.findUnique.mockResolvedValue(version);

      const result = await repository.findVersionById(TEST_VERSION_ID);

      expect(result).toEqual(version);
      expect(prisma.apiVersion.findUnique).toHaveBeenCalledWith({
        where: { id: TEST_VERSION_ID },
        include: {
          specification: {
            select: { id: true, tenant_id: true, deleted_at: true },
          },
        },
      });
    });
  });

  // ─── getOpenApiSpec() ─────────────────────────────────────────────────

  describe('getOpenApiSpec()', () => {
    it('should return version directly when versionId is provided', async () => {
      const version = { id: TEST_VERSION_ID, version: '2.0.0', openapi_spec: {}, openapi_version: 'OPENAPI_3_0' };
      prisma.apiVersion.findFirst.mockResolvedValue(version);

      const result = await repository.getOpenApiSpec(TEST_SPEC_ID, TEST_VERSION_ID);

      expect(result).toEqual(version);
      expect(prisma.apiVersion.findFirst).toHaveBeenCalledWith({
        where: { id: TEST_VERSION_ID, specification_id: TEST_SPEC_ID },
        select: { id: true, version: true, openapi_spec: true, openapi_version: true },
      });
      expect(prisma.apiSpecification.findUnique).not.toHaveBeenCalled();
    });

    it('should return current_version from spec when no versionId', async () => {
      const currentVersion = { id: 'cv-1', version: '1.0.0', openapi_spec: {}, openapi_version: 'OPENAPI_3_0' };
      prisma.apiSpecification.findUnique.mockResolvedValue({ current_version: currentVersion });

      const result = await repository.getOpenApiSpec(TEST_SPEC_ID);

      expect(result).toEqual(currentVersion);
      expect(prisma.apiSpecification.findUnique).toHaveBeenCalledWith({
        where: { id: TEST_SPEC_ID },
        select: {
          current_version: {
            select: { id: true, version: true, openapi_spec: true, openapi_version: true },
          },
        },
      });
    });

    it('should return undefined when spec has no current_version', async () => {
      prisma.apiSpecification.findUnique.mockResolvedValue({ current_version: null });

      const result = await repository.getOpenApiSpec(TEST_SPEC_ID);

      expect(result).toBeNull();
    });

    it('should return undefined when spec not found', async () => {
      prisma.apiSpecification.findUnique.mockResolvedValue(null);

      const result = await repository.getOpenApiSpec(TEST_SPEC_ID);

      expect(result).toBeUndefined();
    });
  });

  // ─── list() ───────────────────────────────────────────────────────────

  describe('list()', () => {
    const baseOptions = { limit: 10, offset: 0 };

    it('should return items and total with basic options', async () => {
      const items = [{ id: 'spec-1', title: 'API 1' }];
      prisma.apiSpecification.findMany.mockResolvedValue(items);
      prisma.apiSpecification.count.mockResolvedValue(1);

      const result = await repository.list(TEST_TENANT_ID, baseOptions);

      expect(result).toEqual({ items, total: 1 });
      const call = prisma.apiSpecification.findMany.mock.calls[0][0];
      expect(call.where.tenant_id).toBe(TEST_TENANT_ID);
      expect(call.where.deleted_at).toBeNull();
      expect(call.orderBy).toEqual({ updated_at: 'desc' });
      expect(call.take).toBe(10);
      expect(call.skip).toBe(0);
    });

    it('should filter by single status', async () => {
      prisma.apiSpecification.findMany.mockResolvedValue([]);
      prisma.apiSpecification.count.mockResolvedValue(0);

      await repository.list(TEST_TENANT_ID, { ...baseOptions, status: 'published' as any });

      const call = prisma.apiSpecification.findMany.mock.calls[0][0];
      expect(call.where.lifecycle_status).toBe('published');
    });

    it('should filter by array of statuses', async () => {
      prisma.apiSpecification.findMany.mockResolvedValue([]);
      prisma.apiSpecification.count.mockResolvedValue(0);

      await repository.list(TEST_TENANT_ID, {
        ...baseOptions,
        status: ['published', 'beta'] as any,
      });

      const call = prisma.apiSpecification.findMany.mock.calls[0][0];
      expect(call.where.lifecycle_status).toEqual({ in: ['published', 'beta'] });
    });

    it('should filter by query using OR condition', async () => {
      prisma.apiSpecification.findMany.mockResolvedValue([]);
      prisma.apiSpecification.count.mockResolvedValue(0);

      await repository.list(TEST_TENANT_ID, { ...baseOptions, query: 'payments' });

      const call = prisma.apiSpecification.findMany.mock.calls[0][0];
      expect(call.where.OR).toEqual([
        { title: { contains: 'payments', mode: 'insensitive' } },
        { description: { contains: 'payments', mode: 'insensitive' } },
        { slug: { contains: 'payments', mode: 'insensitive' } },
      ]);
    });

    it('should filter by tags', async () => {
      prisma.apiSpecification.findMany.mockResolvedValue([]);
      prisma.apiSpecification.count.mockResolvedValue(0);

      await repository.list(TEST_TENANT_ID, { ...baseOptions, tags: ['payment', 'v2'] });

      const call = prisma.apiSpecification.findMany.mock.calls[0][0];
      expect(call.where.tags).toEqual({ hasSome: ['payment', 'v2'] });
    });

    it('should not add tags filter when empty array', async () => {
      prisma.apiSpecification.findMany.mockResolvedValue([]);
      prisma.apiSpecification.count.mockResolvedValue(0);

      await repository.list(TEST_TENANT_ID, { ...baseOptions, tags: [] });

      const call = prisma.apiSpecification.findMany.mock.calls[0][0];
      expect(call.where.tags).toBeUndefined();
    });

    it('should filter by teamId', async () => {
      prisma.apiSpecification.findMany.mockResolvedValue([]);
      prisma.apiSpecification.count.mockResolvedValue(0);

      await repository.list(TEST_TENANT_ID, { ...baseOptions, teamId: TEST_TEAM_ID });

      const call = prisma.apiSpecification.findMany.mock.calls[0][0];
      expect(call.where.team_id).toBe(TEST_TEAM_ID);
    });

    it('should filter by openapiVersion', async () => {
      prisma.apiSpecification.findMany.mockResolvedValue([]);
      prisma.apiSpecification.count.mockResolvedValue(0);

      await repository.list(TEST_TENANT_ID, {
        ...baseOptions,
        openapiVersion: ['OPENAPI_3_0', 'OPENAPI_3_1'],
      });

      const call = prisma.apiSpecification.findMany.mock.calls[0][0];
      expect(call.where.current_version).toEqual({
        openapi_version: { in: ['OPENAPI_3_0', 'OPENAPI_3_1'] },
      });
    });

    it('should filter by createdAfter and createdBefore', async () => {
      prisma.apiSpecification.findMany.mockResolvedValue([]);
      prisma.apiSpecification.count.mockResolvedValue(0);

      const after = new Date('2025-01-01');
      const before = new Date('2025-12-31');
      await repository.list(TEST_TENANT_ID, {
        ...baseOptions,
        createdAfter: after,
        createdBefore: before,
      });

      const call = prisma.apiSpecification.findMany.mock.calls[0][0];
      expect(call.where.created_at).toEqual({ gte: after, lte: before });
    });

    it('should filter by createdAfter only', async () => {
      prisma.apiSpecification.findMany.mockResolvedValue([]);
      prisma.apiSpecification.count.mockResolvedValue(0);

      const after = new Date('2025-01-01');
      await repository.list(TEST_TENANT_ID, { ...baseOptions, createdAfter: after });

      const call = prisma.apiSpecification.findMany.mock.calls[0][0];
      expect(call.where.created_at).toEqual({ gte: after });
    });

    it('should filter by createdBy', async () => {
      prisma.apiSpecification.findMany.mockResolvedValue([]);
      prisma.apiSpecification.count.mockResolvedValue(0);

      await repository.list(TEST_TENANT_ID, { ...baseOptions, createdBy: TEST_USER_ID });

      const call = prisma.apiSpecification.findMany.mock.calls[0][0];
      expect(call.where.created_by).toBe(TEST_USER_ID);
    });

    it('should apply custom sortBy and sortOrder', async () => {
      prisma.apiSpecification.findMany.mockResolvedValue([]);
      prisma.apiSpecification.count.mockResolvedValue(0);

      await repository.list(TEST_TENANT_ID, {
        ...baseOptions,
        sortBy: 'title',
        sortOrder: 'asc',
      });

      const call = prisma.apiSpecification.findMany.mock.calls[0][0];
      expect(call.orderBy).toEqual({ title: 'asc' });
    });

    it('should apply draft visibility filter for non-manage users', async () => {
      prisma.apiSpecification.findMany.mockResolvedValue([]);
      prisma.apiSpecification.count.mockResolvedValue(0);

      await repository.list(TEST_TENANT_ID, {
        ...baseOptions,
        hasManagePermission: false,
        currentUserId: TEST_USER_ID,
        currentUserTeamIds: [TEST_TEAM_ID],
      });

      const call = prisma.apiSpecification.findMany.mock.calls[0][0];
      expect(call.where.OR).toEqual(
        expect.arrayContaining([
          { lifecycle_status: { not: 'draft' } },
          { lifecycle_status: 'draft', team_id: { in: [TEST_TEAM_ID] } },
          { lifecycle_status: 'draft', created_by: TEST_USER_ID },
        ]),
      );
    });

    it('should combine query + draft visibility with AND', async () => {
      prisma.apiSpecification.findMany.mockResolvedValue([]);
      prisma.apiSpecification.count.mockResolvedValue(0);

      await repository.list(TEST_TENANT_ID, {
        ...baseOptions,
        query: 'search',
        hasManagePermission: false,
        currentUserId: TEST_USER_ID,
        currentUserTeamIds: [TEST_TEAM_ID],
      });

      const call = prisma.apiSpecification.findMany.mock.calls[0][0];
      expect(call.where.AND).toBeDefined();
      expect(call.where.AND).toHaveLength(2);
      expect(call.where.OR).toBeUndefined();
      expect(call.where.AND[1].OR).toEqual([
        { lifecycle_status: { not: 'draft' } },
        { lifecycle_status: 'draft', team_id: { in: [TEST_TEAM_ID] } },
        { lifecycle_status: 'draft', created_by: TEST_USER_ID },
      ]);
    });

    it('should include drafts of every given team when several team ids are passed', async () => {
      prisma.apiSpecification.findMany.mockResolvedValue([]);
      prisma.apiSpecification.count.mockResolvedValue(0);

      await repository.list(TEST_TENANT_ID, {
        ...baseOptions,
        hasManagePermission: false,
        currentUserId: TEST_USER_ID,
        currentUserTeamIds: ['team-a', 'team-b'],
      });

      const call = prisma.apiSpecification.findMany.mock.calls[0][0];
      expect(call.where.OR).toEqual([
        { lifecycle_status: { not: 'draft' } },
        { lifecycle_status: 'draft', team_id: { in: ['team-a', 'team-b'] } },
        { lifecycle_status: 'draft', created_by: TEST_USER_ID },
      ]);
    });

    it('should omit the team draft branch when the team id list is empty', async () => {
      prisma.apiSpecification.findMany.mockResolvedValue([]);
      prisma.apiSpecification.count.mockResolvedValue(0);

      await repository.list(TEST_TENANT_ID, {
        ...baseOptions,
        hasManagePermission: false,
        currentUserId: TEST_USER_ID,
        currentUserTeamIds: [],
      });

      const call = prisma.apiSpecification.findMany.mock.calls[0][0];
      expect(call.where.OR).toEqual([
        { lifecycle_status: { not: 'draft' } },
        { lifecycle_status: 'draft', created_by: TEST_USER_ID },
      ]);
    });

    it('should apply draft visibility without team when currentUserTeamIds is absent', async () => {
      prisma.apiSpecification.findMany.mockResolvedValue([]);
      prisma.apiSpecification.count.mockResolvedValue(0);

      await repository.list(TEST_TENANT_ID, {
        ...baseOptions,
        hasManagePermission: false,
        currentUserId: TEST_USER_ID,
      });

      const call = prisma.apiSpecification.findMany.mock.calls[0][0];
      expect(call.where.OR).toEqual([
        { lifecycle_status: { not: 'draft' } },
        { lifecycle_status: 'draft', created_by: TEST_USER_ID },
      ]);
    });

    it('should not apply draft filter when user has manage permission', async () => {
      prisma.apiSpecification.findMany.mockResolvedValue([]);
      prisma.apiSpecification.count.mockResolvedValue(0);

      await repository.list(TEST_TENANT_ID, {
        ...baseOptions,
        hasManagePermission: true,
        currentUserId: TEST_USER_ID,
      });

      const call = prisma.apiSpecification.findMany.mock.calls[0][0];
      expect(call.where.OR).toBeUndefined();
      expect(call.where.AND).toBeUndefined();
    });

    it('should filter hasEndpoints=true', async () => {
      const items = [
        { id: 's1', current_version: { _count: { endpoint_embeddings: 5 } } },
        { id: 's2', current_version: { _count: { endpoint_embeddings: 0 } } },
        { id: 's3', current_version: null },
      ];
      prisma.apiSpecification.findMany.mockResolvedValue(items);
      prisma.apiSpecification.count.mockResolvedValue(3);

      const result = await repository.list(TEST_TENANT_ID, { ...baseOptions, hasEndpoints: true });

      expect(result.items).toHaveLength(1);
      expect(result.items[0].id).toBe('s1');
      expect(result.total).toBe(1);
    });

    it('should filter hasEndpoints=false', async () => {
      const items = [
        { id: 's1', current_version: { _count: { endpoint_embeddings: 5 } } },
        { id: 's2', current_version: { _count: { endpoint_embeddings: 0 } } },
      ];
      prisma.apiSpecification.findMany.mockResolvedValue(items);
      prisma.apiSpecification.count.mockResolvedValue(2);

      const result = await repository.list(TEST_TENANT_ID, { ...baseOptions, hasEndpoints: false });

      expect(result.items).toHaveLength(1);
      expect(result.items[0].id).toBe('s2');
      expect(result.total).toBe(1);
    });
  });

  // ─── createSpecification() ─────────────────────────────────────────────

  describe('createSpecification()', () => {
    it('should create a new API specification with all fields mapped', async () => {
      const input: CreateSpecificationInput = {
        tenantId: TEST_TENANT_ID,
        teamId: TEST_TEAM_ID,
        slug: 'payments-api',
        title: 'Payments API',
        description: 'Handle payments',
        originalTitle: 'Payments API',
        originalDescription: 'Handle payments',
        tags: ['payments', 'financial'],
        createdBy: TEST_USER_ID,
      };
      const created = { id: TEST_SPEC_ID, ...input };
      prisma.apiSpecification.create.mockResolvedValue(created);

      const result = await repository.createSpecification(input);

      expect(result).toEqual(created);
      expect(prisma.apiSpecification.create).toHaveBeenCalledWith({
        data: {
          tenant_id: TEST_TENANT_ID,
          team_id: TEST_TEAM_ID,
          slug: 'payments-api',
          title: 'Payments API',
          description: 'Handle payments',
          original_title: 'Payments API',
          original_description: 'Handle payments',
          tags: ['payments', 'financial'],
          created_by: TEST_USER_ID,
        },
      });
    });
  });

  // ─── createVersion() ──────────────────────────────────────────────────

  describe('createVersion()', () => {
    it('should create a new API version with spec data', async () => {
      const input: CreateVersionInput = {
        specificationId: TEST_SPEC_ID,
        version: '2.0.0',
        openapiSpec: { openapi: '3.0.0', info: { title: 'API', version: '2.0.0' } },
        openapiVersion: 'OPENAPI_3_0' as any,
        changelog: 'Major version bump',
        createdBy: TEST_USER_ID,
      };
      const created = { id: TEST_VERSION_ID, ...input };
      prisma.apiVersion.create.mockResolvedValue(created);

      const result = await repository.createVersion(input);

      expect(result).toEqual(created);
      expect(prisma.apiVersion.create).toHaveBeenCalledWith({
        data: {
          specification_id: TEST_SPEC_ID,
          version: '2.0.0',
          openapi_spec: { openapi: '3.0.0', info: { title: 'API', version: '2.0.0' } },
          openapi_version: 'OPENAPI_3_0',
          changelog: 'Major version bump',
          created_by: TEST_USER_ID,
        },
      });
    });
  });

  // ─── updateCurrentVersion() ───────────────────────────────────────────

  describe('updateCurrentVersion()', () => {
    it('should update the current version id on the spec', async () => {
      prisma.apiSpecification.update.mockResolvedValue({ id: TEST_SPEC_ID });

      await repository.updateCurrentVersion(TEST_SPEC_ID, TEST_VERSION_ID);

      expect(prisma.apiSpecification.update).toHaveBeenCalledWith({
        where: { id: TEST_SPEC_ID },
        data: { current_version_id: TEST_VERSION_ID },
      });
    });
  });

  // ─── createEnvironments() ─────────────────────────────────────────────

  describe('createEnvironments()', () => {
    it('should create default environment when servers list is empty', async () => {
      await repository.createEnvironments(TEST_SPEC_ID, []);

      expect(prisma.apiEnvironment.create).toHaveBeenCalledWith({
        data: {
          specification_id: TEST_SPEC_ID,
          name: 'Default',
          base_url: 'http://localhost:3000',
          position: 0,
        },
      });
      expect(prisma.apiEnvironment.createMany).not.toHaveBeenCalled();
    });

    it('should create environments from servers array', async () => {
      const servers: ExtractedServer[] = [
        { url: 'https://api.prod.com', description: 'Production' },
        { url: 'https://api.staging.com', variables: { base: 'v1' } },
      ];

      await repository.createEnvironments(TEST_SPEC_ID, servers);

      expect(prisma.apiEnvironment.createMany).toHaveBeenCalledWith({
        data: [
          {
            specification_id: TEST_SPEC_ID,
            name: 'Production',
            base_url: 'https://api.prod.com',
            variables: {},
            position: 0,
          },
          {
            specification_id: TEST_SPEC_ID,
            name: 'Server 2',
            base_url: 'https://api.staging.com',
            variables: { base: 'v1' },
            position: 1,
          },
        ],
      });
      expect(prisma.apiEnvironment.create).not.toHaveBeenCalled();
    });
  });

  // ─── createEndpointEmbeddings() ───────────────────────────────────────

  describe('createEndpointEmbeddings()', () => {
    it('should do nothing when endpoints is empty', async () => {
      await repository.createEndpointEmbeddings(TEST_VERSION_ID, []);

      expect(prisma.apiEndpointEmbedding.createMany).not.toHaveBeenCalled();
    });

    it('should save endpoints without embeddings and trigger background generation', async () => {
      const endpoints: ExtractedEndpoint[] = [
        { path: '/users', method: 'get', summary: 'List users', tags: ['users'], deprecated: false },
      ];

      prisma.apiEndpointEmbedding.findMany.mockResolvedValue([
        { id: 'emb-1', path: '/users', method: 'get' },
      ]);
      mockEmbeddingsService.batchGenerateEmbeddings.mockResolvedValue([
        { embedding: [0.1, 0.2, 0.3], model: 'gemini-embedding-001', dimensions: 3 },
      ]);
      mockEmbeddingsService.formatEmbeddingForPg.mockReturnValue('[0.1,0.2,0.3]');
      prisma.$executeRaw.mockResolvedValue(1);

      await repository.createEndpointEmbeddings(TEST_VERSION_ID, endpoints);

      // saveEndpointsWithoutEmbeddings should have been called
      expect(prisma.apiEndpointEmbedding.createMany).toHaveBeenCalledWith({
        data: [
          {
            version_id: TEST_VERSION_ID,
            path: '/users',
            method: 'get',
            summary: 'List users',
            description: null,
            operation_id: null,
            tags: ['users'],
          },
        ],
      });

      // Wait for background task to complete
      await new Promise((r) => setTimeout(r, 100));
    });

    describe('ALY-37: background indexing is tenant-attributed', () => {
      const endpoints: ExtractedEndpoint[] = [
        { path: '/users', method: 'get', summary: 'List users', tags: [], deprecated: false },
      ];
      const setup = () => {
        prisma.apiEndpointEmbedding.findMany.mockResolvedValue([{ id: 'emb-1', path: '/users', method: 'get' }]);
        mockEmbeddingsService.batchGenerateEmbeddings.mockResolvedValue([
          { embedding: [0.1], model: 'gemini-embedding-001', dimensions: 1 },
        ]);
        mockEmbeddingsService.formatEmbeddingForPg.mockReturnValue('[0.1]');
        prisma.$executeRaw.mockResolvedValue(1);
      };

      it('passes the importing actor context to the batch embedding', async () => {
        setup();
        await repository.createEndpointEmbeddings(TEST_VERSION_ID, endpoints, { tenantId: 't-1', userId: 'u-1' });
        await new Promise((r) => setTimeout(r, 50));
        expect(mockEmbeddingsService.batchGenerateEmbeddings).toHaveBeenCalledWith(
          [expect.any(String)],
          'RETRIEVAL_DOCUMENT',
          { context: { tenantId: 't-1', userId: 'u-1', background: true } },
        );
      });

      it('without an actor the indexing still works, untenanted', async () => {
        setup();
        await repository.createEndpointEmbeddings(TEST_VERSION_ID, endpoints);
        await new Promise((r) => setTimeout(r, 50));
        expect(mockEmbeddingsService.batchGenerateEmbeddings).toHaveBeenCalledWith(
          [expect.any(String)],
          'RETRIEVAL_DOCUMENT',
          undefined,
        );
        expect(prisma.$executeRaw).toHaveBeenCalled();
      });
    });

    describe('embedding label (D-04)', () => {
      const endpoints: ExtractedEndpoint[] = [
        { path: '/users', method: 'get', summary: 'List users', tags: [], deprecated: false },
      ];
      const run = async (model: unknown) => {
        prisma.apiEndpointEmbedding.findMany.mockResolvedValue([{ id: 'emb-1', path: '/users', method: 'get' }]);
        mockEmbeddingsService.batchGenerateEmbeddings.mockResolvedValue([
          { embedding: [0.1, 0.2, 0.3], model, dimensions: 3 },
        ]);
        mockEmbeddingsService.formatEmbeddingForPg.mockReturnValue('[0.1,0.2,0.3]');
        prisma.$executeRaw.mockResolvedValue(1);
        await repository.createEndpointEmbeddings(TEST_VERSION_ID, endpoints);
        await new Promise((r) => setTimeout(r, 50));
      };
      const bound = () => (prisma.$executeRaw.mock.calls[0] ?? []).slice(1);

      it('binds gemini-embedding-001 byte for byte on the default path', async () => {
        await run('gemini-embedding-001');
        expect(bound()).toContain('gemini-embedding-001');
      });

      it('binds the label returned with the vector', async () => {
        await run('or:google/gemini-embedding-001');
        expect(bound()).toContain('or:google/gemini-embedding-001');
        expect(bound()).not.toContain('gemini-embedding-001');
      });

      it.each([
        ['51 chars', 'x'.repeat(51)],
        ['blank', '  '],
        ['missing', undefined],
      ])('does not write an endpoint whose label is %s, and logs its id', async (_n, bad) => {
        const err = jest.spyOn(console, 'error').mockImplementation();
        try {
          await run(bad);
          expect(prisma.$executeRaw).not.toHaveBeenCalled();
          expect(err.mock.calls.some((c) => String(c.join(' ')).includes('emb-1'))).toBe(true);
        } finally {
          err.mockRestore();
        }
      });
    });

    it('should handle background embedding generation failure gracefully', async () => {
      const endpoints: ExtractedEndpoint[] = [
        { path: '/users', method: 'get', tags: [], deprecated: false },
      ];

      prisma.apiEndpointEmbedding.findMany.mockRejectedValue(new Error('DB error'));

      const consoleSpy = jest.spyOn(console, 'error').mockImplementation();

      await repository.createEndpointEmbeddings(TEST_VERSION_ID, endpoints);

      // Wait for background task to fail
      await new Promise((r) => setTimeout(r, 100));

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('Background embedding generation failed'),
        expect.any(String),
      );
      consoleSpy.mockRestore();
    });
  });

  // ─── updateEndpointInSpec() ───────────────────────────────────────────

  describe('updateEndpointInSpec()', () => {
    it('should update endpoint fields in the OpenAPI spec JSON', async () => {
      const spec = {
        openapi_spec: {
          paths: {
            '/users': {
              get: { summary: 'Old summary', description: 'Old desc', tags: ['old'] },
            },
          },
        },
      };
      prisma.apiVersion.findUnique.mockResolvedValue(spec);
      prisma.apiVersion.update.mockResolvedValue(spec);
      prisma.$executeRaw.mockResolvedValue(1);

      const result = await repository.updateEndpointInSpec(TEST_VERSION_ID, '/users', 'GET', {
        summary: 'New summary',
        description: 'New desc',
        tags: ['new'],
        deprecated: true,
      });

      expect(result).toEqual({
        path: '/users',
        method: 'GET',
        summary: 'New summary',
        description: 'New desc',
        tags: ['new'],
        deprecated: true,
      });

      // Check spec was updated in-place
      expect(prisma.apiVersion.update).toHaveBeenCalledWith({
        where: { id: TEST_VERSION_ID },
        data: { openapi_spec: expect.any(Object) },
      });

      // Check embedding sync (ALY-38.10: one raw statement that also NULLs v2;
      // the statement itself is asserted in api-catalog-embedding-dual-write.spec.ts)
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      expect(prisma.apiEndpointEmbedding.updateMany).not.toHaveBeenCalled();
    });

    it('should return null when version not found', async () => {
      prisma.apiVersion.findUnique.mockResolvedValue(null);

      const result = await repository.updateEndpointInSpec(TEST_VERSION_ID, '/users', 'GET', {
        summary: 'New',
      });

      expect(result).toBeNull();
    });

    it('should return null when path not in spec', async () => {
      prisma.apiVersion.findUnique.mockResolvedValue({
        openapi_spec: { paths: {} },
      });

      const result = await repository.updateEndpointInSpec(TEST_VERSION_ID, '/missing', 'GET', {
        summary: 'New',
      });

      expect(result).toBeNull();
    });

    it('should return null when method not in path', async () => {
      prisma.apiVersion.findUnique.mockResolvedValue({
        openapi_spec: { paths: { '/users': { post: {} } } },
      });

      const result = await repository.updateEndpointInSpec(TEST_VERSION_ID, '/users', 'GET', {
        summary: 'New',
      });

      expect(result).toBeNull();
    });

    it('should return null when paths is undefined', async () => {
      prisma.apiVersion.findUnique.mockResolvedValue({
        openapi_spec: {},
      });

      const result = await repository.updateEndpointInSpec(TEST_VERSION_ID, '/users', 'GET', {
        summary: 'New',
      });

      expect(result).toBeNull();
    });

    it('should only update provided fields', async () => {
      const operation = { summary: 'Old', description: 'Old', tags: ['old'], deprecated: false };
      prisma.apiVersion.findUnique.mockResolvedValue({
        openapi_spec: { paths: { '/users': { get: { ...operation } } } },
      });
      prisma.apiVersion.update.mockResolvedValue({});
      prisma.apiEndpointEmbedding.updateMany.mockResolvedValue({ count: 1 });

      await repository.updateEndpointInSpec(TEST_VERSION_ID, '/users', 'GET', {
        summary: 'Updated',
      });

      const updatedSpec = prisma.apiVersion.update.mock.calls[0][0].data.openapi_spec;
      expect(updatedSpec.paths['/users'].get.summary).toBe('Updated');
      // original values not explicitly overridden remain from the object
      expect(updatedSpec.paths['/users'].get.description).toBe('Old');
    });
  });

  // ─── delete() ──────────────────────────────────────────────────────────

  describe('delete()', () => {
    it('should soft delete by setting deleted_at and renaming slug', async () => {
      prisma.apiSpecification.findUnique.mockResolvedValue({ slug: 'my-api' });
      const updated = { id: TEST_SPEC_ID, deleted_at: expect.any(Date), slug: expect.stringContaining('deleted-') };
      prisma.apiSpecification.update.mockResolvedValue(updated);

      const result = await repository.delete(TEST_SPEC_ID);

      expect(prisma.apiSpecification.findUnique).toHaveBeenCalledWith({
        where: { id: TEST_SPEC_ID },
        select: { slug: true },
      });
      expect(prisma.apiSpecification.update).toHaveBeenCalledWith({
        where: { id: TEST_SPEC_ID },
        data: {
          deleted_at: expect.any(Date),
          slug: expect.stringContaining('deleted-'),
        },
      });
      const updateCall = prisma.apiSpecification.update.mock.calls[0][0];
      expect(updateCall.data.slug).toContain('my-api');
    });

    it('should handle spec not found (no slug rename)', async () => {
      prisma.apiSpecification.findUnique.mockResolvedValue(null);
      prisma.apiSpecification.update.mockResolvedValue({ id: TEST_SPEC_ID });

      await repository.delete(TEST_SPEC_ID);

      const updateCall = prisma.apiSpecification.update.mock.calls[0][0];
      expect(updateCall.data.deleted_at).toEqual(expect.any(Date));
      expect(updateCall.data.slug).toBeUndefined();
    });
  });

  // ─── listEnvironments() ───────────────────────────────────────────────

  describe('listEnvironments()', () => {
    it('should return environments ordered by position', async () => {
      const envs = [
        { id: 'env-1', name: 'Prod', position: 0 },
        { id: 'env-2', name: 'Staging', position: 1 },
      ];
      prisma.apiEnvironment.findMany.mockResolvedValue(envs);

      const result = await repository.listEnvironments(TEST_SPEC_ID);

      expect(result).toEqual(envs);
      expect(prisma.apiEnvironment.findMany).toHaveBeenCalledWith({
        where: { specification_id: TEST_SPEC_ID },
        orderBy: { position: 'asc' },
      });
    });
  });

  // ─── findEnvironmentById() ────────────────────────────────────────────

  describe('findEnvironmentById()', () => {
    it('should return environment with specification details', async () => {
      const env = {
        id: 'env-1',
        specification: { id: TEST_SPEC_ID, tenant_id: TEST_TENANT_ID, team_id: TEST_TEAM_ID, deleted_at: null },
      };
      prisma.apiEnvironment.findUnique.mockResolvedValue(env);

      const result = await repository.findEnvironmentById('env-1');

      expect(result).toEqual(env);
      expect(prisma.apiEnvironment.findUnique).toHaveBeenCalledWith({
        where: { id: 'env-1' },
        include: {
          specification: {
            select: { id: true, tenant_id: true, team_id: true, deleted_at: true },
          },
        },
      });
    });
  });

  // ─── createEnvironment() ──────────────────────────────────────────────

  describe('createEnvironment()', () => {
    it('should create environment at next position', async () => {
      prisma.apiEnvironment.aggregate.mockResolvedValue({ _max: { position: 2 } });
      prisma.apiEnvironment.create.mockResolvedValue({ id: 'new-env' });

      const result = await repository.createEnvironment({
        specificationId: TEST_SPEC_ID,
        name: 'Staging',
        baseUrl: 'https://staging.api.com',
        variables: { version: 'v2' },
      });

      expect(result).toEqual({ id: 'new-env' });
      expect(prisma.apiEnvironment.create).toHaveBeenCalledWith({
        data: {
          specification_id: TEST_SPEC_ID,
          name: 'Staging',
          base_url: 'https://staging.api.com',
          variables: { version: 'v2' },
          position: 3,
        },
      });
    });

    it('should start at position 0 when no environments exist', async () => {
      prisma.apiEnvironment.aggregate.mockResolvedValue({ _max: { position: null } });
      prisma.apiEnvironment.create.mockResolvedValue({ id: 'new-env' });

      await repository.createEnvironment({
        specificationId: TEST_SPEC_ID,
        name: 'First',
        baseUrl: 'http://localhost',
      });

      const call = prisma.apiEnvironment.create.mock.calls[0][0];
      expect(call.data.position).toBe(0);
      expect(call.data.variables).toEqual({});
    });
  });

  // ─── updateEnvironment() ──────────────────────────────────────────────

  describe('updateEnvironment()', () => {
    it('should update environment fields', async () => {
      prisma.apiEnvironment.update.mockResolvedValue({ id: 'env-1' });

      await repository.updateEnvironment('env-1', {
        name: 'Updated',
        baseUrl: 'https://new.api.com',
        variables: { key: 'val' },
      });

      expect(prisma.apiEnvironment.update).toHaveBeenCalledWith({
        where: { id: 'env-1' },
        data: {
          name: 'Updated',
          base_url: 'https://new.api.com',
          variables: { key: 'val' },
        },
      });
    });
  });

  // ─── deleteEnvironment() ──────────────────────────────────────────────

  describe('deleteEnvironment()', () => {
    it('should delete environment by id', async () => {
      prisma.apiEnvironment.delete.mockResolvedValue({ id: 'env-1' });

      await repository.deleteEnvironment('env-1');

      expect(prisma.apiEnvironment.delete).toHaveBeenCalledWith({
        where: { id: 'env-1' },
      });
    });
  });

  // ─── reorderEnvironments() ────────────────────────────────────────────

  describe('reorderEnvironments()', () => {
    it('should reorder environments of this API inside one transaction', async () => {
      prisma.apiEnvironment.count.mockResolvedValue(3);
      prisma.$transaction.mockImplementation((work: (tx: unknown) => unknown) => work(prisma));

      await repository.reorderEnvironments(TEST_SPEC_ID, ['env-2', 'env-1', 'env-3']);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      for (const [position, id] of ['env-2', 'env-1', 'env-3'].entries()) {
        expect(prisma.apiEnvironment.updateMany).toHaveBeenCalledWith({
          where: { id, specification_id: TEST_SPEC_ID },
          data: { position },
        });
      }
    });
  });

  // ─── listVersions() ──────────────────────────────────────────────────

  describe('listVersions()', () => {
    it('should list versions with creator and endpoint count', async () => {
      const versions = [
        { id: 'v1', version: '1.0.0', creator: { id: TEST_USER_ID, name: 'User' }, _count: { endpoint_embeddings: 5 } },
      ];
      prisma.apiVersion.findMany.mockResolvedValue(versions);

      const result = await repository.listVersions(TEST_SPEC_ID);

      expect(result).toEqual(versions);
      const call = prisma.apiVersion.findMany.mock.calls[0][0];
      expect(call.where).toEqual({ specification_id: TEST_SPEC_ID });
      expect(call.orderBy).toEqual({ created_at: 'desc' });
      expect(call.select.creator).toBeDefined();
      expect(call.select._count).toBeDefined();
    });
  });

  // ─── findVersionBySpecAndVersion() ────────────────────────────────────

  describe('findVersionBySpecAndVersion()', () => {
    it('should find version by spec id and version string', async () => {
      const version = { id: 'v1', version: '1.0.0' };
      prisma.apiVersion.findFirst.mockResolvedValue(version);

      const result = await repository.findVersionBySpecAndVersion(TEST_SPEC_ID, '1.0.0');

      expect(result).toEqual(version);
      expect(prisma.apiVersion.findFirst).toHaveBeenCalledWith({
        where: { specification_id: TEST_SPEC_ID, version: '1.0.0' },
      });
    });
  });

  // ─── getLatestVersion() ───────────────────────────────────────────────

  describe('getLatestVersion()', () => {
    it('should return latest version ordered by created_at desc', async () => {
      prisma.apiVersion.findFirst.mockResolvedValue({ version: '3.0.0' });

      const result = await repository.getLatestVersion(TEST_SPEC_ID);

      expect(result).toEqual({ version: '3.0.0' });
      expect(prisma.apiVersion.findFirst).toHaveBeenCalledWith({
        where: { specification_id: TEST_SPEC_ID },
        orderBy: { created_at: 'desc' },
        select: { version: true },
      });
    });
  });

  // ─── updateSpecification() ────────────────────────────────────────────

  describe('updateSpecification()', () => {
    it('should update spec fields with updated_at', async () => {
      prisma.apiSpecification.update.mockResolvedValue({ id: TEST_SPEC_ID });

      await repository.updateSpecification(TEST_SPEC_ID, {
        title: 'New Title',
        tags: ['new'],
      });

      const call = prisma.apiSpecification.update.mock.calls[0][0];
      expect(call.where).toEqual({ id: TEST_SPEC_ID });
      expect(call.data.title).toBe('New Title');
      expect(call.data.tags).toEqual(['new']);
      expect(call.data.updated_at).toEqual(expect.any(Date));
    });
  });

  // ─── findDeletedById() ────────────────────────────────────────────────

  describe('findDeletedById()', () => {
    it('should find a deleted spec by id', async () => {
      const spec = { id: TEST_SPEC_ID, deleted_at: new Date() };
      prisma.apiSpecification.findFirst.mockResolvedValue(spec);

      const result = await repository.findDeletedById(TEST_SPEC_ID);

      expect(result).toEqual(spec);
      expect(prisma.apiSpecification.findFirst).toHaveBeenCalledWith({
        where: { id: TEST_SPEC_ID, deleted_at: { not: null } },
      });
    });
  });

  // ─── findBySlugExcludingId() ──────────────────────────────────────────

  describe('findBySlugExcludingId()', () => {
    it('should find spec by slug excluding a specific id', async () => {
      prisma.apiSpecification.findFirst.mockResolvedValue({ id: 'other-id', slug: 'my-api' });

      const result = await repository.findBySlugExcludingId(TEST_TENANT_ID, 'my-api', TEST_SPEC_ID);

      expect(result).toEqual({ id: 'other-id', slug: 'my-api' });
      expect(prisma.apiSpecification.findFirst).toHaveBeenCalledWith({
        where: {
          tenant_id: TEST_TENANT_ID,
          slug: 'my-api',
          deleted_at: null,
          id: { not: TEST_SPEC_ID },
        },
      });
    });
  });

  // ─── restore() ────────────────────────────────────────────────────────

  describe('restore()', () => {
    it('should set deleted_at to null', async () => {
      prisma.apiSpecification.update.mockResolvedValue({ id: TEST_SPEC_ID, deleted_at: null });

      const result = await repository.restore(TEST_SPEC_ID);

      expect(result.deleted_at).toBeNull();
      expect(prisma.apiSpecification.update).toHaveBeenCalledWith({
        where: { id: TEST_SPEC_ID },
        data: { deleted_at: null },
      });
    });
  });

  // ─── searchText() ─────────────────────────────────────────────────────

  describe('searchText()', () => {
    it('should return empty results when query sanitizes to empty', async () => {
      const result = await repository.searchText(TEST_TENANT_ID, '!!!', { limit: 10, offset: 0, visibility: VIS });

      expect(result).toEqual({ items: [], total: 0 });
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('should execute text search query and transform results', async () => {
      const rawItems = [
        {
          id: 's1',
          slug: 'payments',
          title: 'Payments API',
          description: 'Handle payments',
          tags: ['pay'],
          lifecycle_status: 'published',
          created_at: new Date(),
          updated_at: new Date(),
          current_version_id: 'v1',
          version: '1.0.0',
          openapi_version: 'OPENAPI_3_0',
          team_id: TEST_TEAM_ID,
          team_name: 'Team',
          rank: 0.5,
        },
      ];
      prisma.$queryRaw.mockResolvedValueOnce(rawItems).mockResolvedValueOnce([{ count: BigInt(1) }]);

      const result = await repository.searchText(TEST_TENANT_ID, 'payments api', { limit: 10, offset: 0, visibility: VIS });

      expect(result.total).toBe(1);
      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toEqual(
        expect.objectContaining({
          id: 's1',
          slug: 'payments',
          current_version: { id: 'v1', version: '1.0.0', openapi_version: 'OPENAPI_3_0' },
          team: { id: TEST_TEAM_ID, name: 'Team' },
          relevance: 0.5,
        }),
      );
    });

    it('should handle results without current_version or team', async () => {
      const rawItems = [
        {
          id: 's1',
          slug: 'api',
          title: 'API',
          description: null,
          tags: [],
          lifecycle_status: 'draft',
          created_at: new Date(),
          updated_at: new Date(),
          current_version_id: null,
          version: null,
          openapi_version: null,
          team_id: null,
          team_name: null,
          rank: 0.3,
        },
      ];
      prisma.$queryRaw.mockResolvedValueOnce(rawItems).mockResolvedValueOnce([{ count: BigInt(1) }]);

      const result = await repository.searchText(TEST_TENANT_ID, 'api', { limit: 10, offset: 0, visibility: VIS });

      expect(result.items[0].current_version).toBeNull();
      expect(result.items[0].team).toBeNull();
    });

    it('should pass status and tags filters', async () => {
      prisma.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ count: BigInt(0) }]);

      await repository.searchText(TEST_TENANT_ID, 'test', {
        limit: 10,
        offset: 0,
        visibility: VIS,
        status: 'published' as any,
        tags: ['tag1'],
      });

      expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
      for (const call of prisma.$queryRaw.mock.calls) {
        expect(rawSqlText(call)).not.toContain('api_lifecycle_status');
        expect(rawSqlText(call)).not.toContain('::api_lifecycle');
      }
      expect(rawSqlText(prisma.$queryRaw.mock.calls[0])).toContain('::"ApiLifecycleStatus"');
    });
  });

  // ─── searchEndpoints() ────────────────────────────────────────────────

  describe('searchEndpoints()', () => {
    it('should return empty results when query sanitizes to empty', async () => {
      const result = await repository.searchEndpoints(TEST_TENANT_ID, '!!!', { limit: 10, offset: 0, visibility: VIS });

      expect(result).toEqual({ items: [], total: 0 });
    });

    it('should search endpoints and transform results', async () => {
      const rawItems = [
        {
          id: 'e1',
          path: '/users',
          method: 'get',
          summary: 'List users',
          description: 'Returns all users',
          operation_id: 'listUsers',
          tags: ['users'],
          specification_id: 's1',
          spec_slug: 'user-api',
          spec_title: 'User API',
          spec_version: '1.0.0',
          rank: 0.8,
        },
      ];
      prisma.$queryRaw.mockResolvedValueOnce(rawItems).mockResolvedValueOnce([{ count: BigInt(1) }]);

      const result = await repository.searchEndpoints(TEST_TENANT_ID, 'users', { limit: 10, offset: 0, visibility: VIS });

      expect(result.total).toBe(1);
      expect(result.items[0]).toEqual(
        expect.objectContaining({
          id: 'e1',
          path: '/users',
          method: 'get',
          operationId: 'listUsers',
          specification: { id: 's1', slug: 'user-api', title: 'User API', version: '1.0.0' },
          relevance: 0.8,
        }),
      );
    });

    it('should pass specificationId and method filters', async () => {
      prisma.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ count: BigInt(0) }]);

      await repository.searchEndpoints(TEST_TENANT_ID, 'users', {
        limit: 10,
        offset: 0,
        visibility: VIS,
        specificationId: 's1',
        method: 'POST',
      });

      expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    });
  });

  // ─── semanticSearchApis() ─────────────────────────────────────────────

  describe('semanticSearchApis()', () => {
    it('should execute semantic search and transform results', async () => {
      const rawItems = [
        {
          id: 's1',
          slug: 'payments',
          title: 'Payments',
          description: null,
          tags: [],
          lifecycle_status: 'published',
          created_at: new Date(),
          updated_at: new Date(),
          current_version_id: 'v1',
          version: '1.0.0',
          openapi_version: 'OPENAPI_3_0',
          team_id: TEST_TEAM_ID,
          team_name: 'Team',
          similarity: 0.92,
          matched_endpoint_path: '/pay',
          matched_endpoint_method: 'post',
          matched_endpoint_summary: 'Create payment',
        },
      ];
      prisma.$queryRaw.mockResolvedValueOnce(rawItems).mockResolvedValueOnce([{ count: BigInt(1) }]);

      const result = await repository.semanticSearchApis(TEST_TENANT_ID, [0.1, 0.2], {
        limit: 10,
        offset: 0,
        visibility: VIS,
      });

      expect(result.total).toBe(1);
      expect(result.items[0]).toEqual(
        expect.objectContaining({
          id: 's1',
          similarity: 0.92,
          matchedEndpoint: { path: '/pay', method: 'post', summary: 'Create payment' },
          current_version: { id: 'v1', version: '1.0.0', openapi_version: 'OPENAPI_3_0' },
          team: { id: TEST_TEAM_ID, name: 'Team' },
        }),
      );
    });

    it('should handle results without matched endpoint, version, or team', async () => {
      const rawItems = [
        {
          id: 's1',
          slug: 'api',
          title: 'API',
          description: null,
          tags: [],
          lifecycle_status: 'draft',
          created_at: new Date(),
          updated_at: new Date(),
          current_version_id: null,
          version: null,
          openapi_version: null,
          team_id: null,
          team_name: null,
          similarity: 0.75,
          matched_endpoint_path: null,
          matched_endpoint_method: null,
          matched_endpoint_summary: null,
        },
      ];
      prisma.$queryRaw.mockResolvedValueOnce(rawItems).mockResolvedValueOnce([{ count: BigInt(1) }]);

      const result = await repository.semanticSearchApis(TEST_TENANT_ID, [0.1], { limit: 10, offset: 0, visibility: VIS });

      expect(result.items[0].matchedEndpoint).toBeNull();
      expect(result.items[0].current_version).toBeNull();
      expect(result.items[0].team).toBeNull();
    });

    it('should use default threshold of 0.7 when not provided', async () => {
      prisma.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ count: BigInt(0) }]);

      await repository.semanticSearchApis(TEST_TENANT_ID, [0.1], { limit: 10, offset: 0, visibility: VIS });

      expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    });

    it('should pass status and tags filters', async () => {
      prisma.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ count: BigInt(0) }]);

      await repository.semanticSearchApis(TEST_TENANT_ID, [0.1], {
        limit: 10,
        offset: 0,
        visibility: VIS,
        threshold: 0.5,
        status: 'published' as any,
        tags: ['tag1'],
      });

      expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
      for (const call of prisma.$queryRaw.mock.calls) {
        expect(rawSqlText(call)).not.toContain('api_lifecycle_status');
        expect(rawSqlText(call)).not.toContain('::api_lifecycle');
      }
      expect(rawSqlText(prisma.$queryRaw.mock.calls[0])).toContain('::"ApiLifecycleStatus"');
    });
  });

  // ─── semanticSearchEndpoints() ────────────────────────────────────────

  describe('semanticSearchEndpoints()', () => {
    it('should execute semantic endpoint search and transform results', async () => {
      const rawItems = [
        {
          id: 'e1',
          path: '/users',
          method: 'get',
          summary: 'List users',
          description: null,
          operation_id: 'listUsers',
          tags: ['users'],
          specification_id: 's1',
          spec_slug: 'user-api',
          spec_title: 'User API',
          spec_version: '1.0.0',
          similarity: 0.88,
        },
      ];
      prisma.$queryRaw.mockResolvedValueOnce(rawItems).mockResolvedValueOnce([{ count: BigInt(1) }]);

      const result = await repository.semanticSearchEndpoints(TEST_TENANT_ID, [0.1, 0.2], {
        limit: 10,
        offset: 0,
        visibility: VIS,
      });

      expect(result.total).toBe(1);
      expect(result.items[0]).toEqual(
        expect.objectContaining({
          id: 'e1',
          path: '/users',
          operationId: 'listUsers',
          specification: { id: 's1', slug: 'user-api', title: 'User API', version: '1.0.0' },
          similarity: 0.88,
        }),
      );
    });

    it('should use default threshold when not provided', async () => {
      prisma.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ count: BigInt(0) }]);

      await repository.semanticSearchEndpoints(TEST_TENANT_ID, [0.1], { limit: 10, offset: 0, visibility: VIS });

      expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    });

    it('should pass specificationId and method filters', async () => {
      prisma.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ count: BigInt(0) }]);

      await repository.semanticSearchEndpoints(TEST_TENANT_ID, [0.1], {
        limit: 10,
        offset: 0,
        visibility: VIS,
        specificationId: 's1',
        method: 'POST',
      });

      expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    });
  });
});

// ─── ALY-153.2: draft visibility fragment in all eight statements ────────
describe('draft visibility in search SQL (AC-15)', () => {
  const FRAGMENT =
    "AND (s.lifecycle_status <> 'draft' OR s.created_by = $USER OR s.team_id = ANY($TEAMS::text[]))";
  let prisma: ReturnType<typeof createMockPrisma>;
  let repository: ApiCatalogRepository;

  beforeEach(async () => {
    prisma = createMockPrisma();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ApiCatalogRepository,
        { provide: PrismaService, useValue: prisma },
        { provide: EmbeddingsService, useValue: mockEmbeddingsService },
      ],
    }).compile();
    repository = module.get(ApiCatalogRepository);
    prisma.$queryRaw.mockImplementation(async (strings: any) =>
      String(strings?.[0] ?? '').includes('COUNT') ? [{ count: BigInt(0) }] : [],
    );
  });

  const user = { userId: 'user-X', teamIds: ['team-A', 'team-B'], hasManagePermission: false };
  const manager = { ...user, hasManagePermission: true };
  const base = { limit: 10, offset: 0 };

  const calls: Array<[string, (v: any) => Promise<unknown>]> = [
    ['searchText', (v) => repository.searchText(TEST_TENANT_ID, 'pay', { ...base, visibility: v })],
    ['searchEndpoints', (v) => repository.searchEndpoints(TEST_TENANT_ID, 'pay', { ...base, visibility: v })],
    ['semanticSearchApis', (v) => repository.semanticSearchApis(TEST_TENANT_ID, [0.1], { ...base, visibility: v })],
    ['semanticSearchEndpoints', (v) => repository.semanticSearchEndpoints(TEST_TENANT_ID, [0.1], { ...base, visibility: v })],
  ];

  const stmts = () =>
    prisma.$queryRaw.mock.calls.map((c: any[]) => {
      const q = Prisma.sql(c[0], ...c.slice(1)); // tagged-template call -> flattened text + bound values
      return { text: q.text, values: q.values };
    });

  it.each(calls)('%s: data and count statements carry the fragment and bound values', async (_n, run) => {
    await run(user);
    const all = stmts();
    expect(all).toHaveLength(2);
    for (const q of all) {
      const i = q.values.indexOf('user-X');
      expect(i).toBeGreaterThan(-1);
      expect(q.values[i + 1]).toEqual(['team-A', 'team-B']);
      expect(q.text).toContain(
        FRAGMENT.replace('$USER', `$${i + 1}`).replace('$TEAMS', `$${i + 2}`),
      );
      // the fragment filters candidates: it comes before any ORDER BY / LIMIT
      const at = q.text.indexOf("lifecycle_status <> 'draft'");
      for (const kw of ['ORDER BY', 'LIMIT']) {
        const k = q.text.indexOf(kw);
        if (k !== -1) expect(at).toBeLessThan(k);
      }
      // sits after the tenant predicate inside the same WHERE
      expect(q.text.indexOf('s.tenant_id =')).toBeLessThan(q.text.indexOf('s.lifecycle_status <> \'draft\''));
    }
  });

  it.each(calls)('%s: empty teamIds binds an empty array, not NULL', async (_n, run) => {
    await run({ ...user, teamIds: [] });
    for (const q of stmts()) {
      const i = q.values.indexOf('user-X');
      expect(q.values[i + 1]).toEqual([]);
    }
  });

  it.each(calls)('%s: manager gets no predicate of its own visibility', async (_n, run) => {
    await run(manager);
    const all = stmts();
    expect(all).toHaveLength(2);
    for (const q of all) {
      expect(q.text).not.toContain("lifecycle_status <> 'draft'");
      expect(q.text).toContain("AND NOT (s.lifecycle_status = 'draft' AND EXISTS (SELECT 1 FROM teams closed"); // ALY-361 BR-05
      expect(q.values).not.toContain('user-X');
    }
  });

  it('a repository error is propagated, never turned into an empty/unfiltered result', async () => {
    prisma.$queryRaw.mockRejectedValue(new Error('boom'));
    await expect(calls[2][1](user)).rejects.toThrow('boom');
  });
});
