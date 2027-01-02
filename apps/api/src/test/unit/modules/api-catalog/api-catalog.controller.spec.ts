import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { ApiCatalogController } from '../../../../modules/api-catalog/api-catalog.controller.js';
import { ApiCatalogService } from '../../../../modules/api-catalog/api-catalog.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';
import { TeamScopeGuard } from '../../../../access/permissions/guards/team-scope.guard.js';

describe('ApiCatalogController', () => {
  let controller: ApiCatalogController;
  let service: Record<string, jest.Mock>;

  const mockReq = {
    user: {
      userId: 'user-1',
      tenantId: 'tenant-1',
      teamId: 'team-1',
      teamIds: ['team-1', 'team-2'],
    },
  };

  const VISIBILITY = { userId: 'user-1', teamIds: ['team-1', 'team-2'], hasManagePermission: false };

  const expectedUserContext = {
    userId: 'user-1',
    tenantId: 'tenant-1',
    teamId: 'team-1',
    teamIds: ['team-1', 'team-2'],
  };

  beforeEach(async () => {
    service = {
      list: jest.fn(),
      getVisibility: jest.fn().mockResolvedValue(VISIBILITY),
      searchApis: jest.fn(),
      searchEndpoints: jest.fn(),
      semanticSearchApis: jest.fn(),
      semanticSearchEndpoints: jest.fn(),
      get: jest.fn(),
      getOpenApiSpec: jest.fn(),
      importFromFile: jest.fn(),
      importFromUrl: jest.fn(),
      update: jest.fn(),
      updateEndpoint: jest.fn(),
      delete: jest.fn(),
      restore: jest.fn(),
      listEnvironments: jest.fn(),
      createEnvironment: jest.fn(),
      reorderEnvironments: jest.fn(),
      updateEnvironment: jest.fn(),
      deleteEnvironment: jest.fn(),
      listVersions: jest.fn(),
      createVersion: jest.fn(),
      activateVersion: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [ApiCatalogController],
      providers: [
        { provide: ApiCatalogService, useValue: service },
      ],
    })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionsGuard).useValue({ canActivate: () => true })
      .overrideGuard(TeamScopeGuard).useValue({ canActivate: () => true })
      .compile();

    controller = module.get<ApiCatalogController>(ApiCatalogController);
  });

  describe('list', () => {
    it('should list specifications with default options', () => {
      const expected = { data: [], total: 0 };
      service.list.mockReturnValue(expected);

      const result = controller.list(mockReq, {});

      expect(service.list).toHaveBeenCalledWith(
        expectedUserContext,
        expect.objectContaining({ limit: 20, offset: 0 }),
      );
      expect(result).toEqual(expected);
    });

    it('should parse query params for list', () => {
      service.list.mockReturnValue({ data: [] });

      controller.list(mockReq, {
        limit: '50',
        offset: '10',
        sortBy: 'title',
        sortOrder: 'desc',
        query: 'payment',
        tags: 'api,rest',
        hasEndpoints: 'true',
        createdAfter: '2024-01-01',
        createdBefore: '2024-12-31',
        createdBy: 'user-2',
        teamId: 'team-2',
        status: 'published',
        openapiVersion: 'v3_0',
      });

      expect(service.list).toHaveBeenCalledWith(
        expectedUserContext,
        expect.objectContaining({
          limit: 50,
          offset: 10,
          sortBy: 'title',
          sortOrder: 'desc',
          query: 'payment',
          hasEndpoints: true,
          createdBy: 'user-2',
          teamId: 'team-2',
        }),
      );
    });

    it('should ignore invalid sortBy values', () => {
      service.list.mockReturnValue({ data: [] });

      controller.list(mockReq, { sortBy: 'invalid_field' });

      expect(service.list).toHaveBeenCalledWith(
        expectedUserContext,
        expect.objectContaining({ sortBy: undefined }),
      );
    });

    describe('team_id', () => {
      const TEAM_UUID = '6f9619ff-8b86-4d11-b42d-00c04fc964ff';

      it('passes a valid team_id lowercased as teamFilter', () => {
        service.list.mockReturnValue({ data: [] });

        controller.list(mockReq, { team_id: TEAM_UUID.toUpperCase() });

        expect(service.list).toHaveBeenCalledWith(
          expectedUserContext,
          expect.objectContaining({ teamFilter: TEAM_UUID }),
        );
      });

      it('passes team_id next to an unchanged legacy teamId', () => {
        service.list.mockReturnValue({ data: [] });

        controller.list(mockReq, { team_id: TEAM_UUID, teamId: 'team-2' });

        expect(service.list).toHaveBeenCalledWith(
          expectedUserContext,
          expect.objectContaining({ teamFilter: TEAM_UUID, teamId: 'team-2' }),
        );
      });

      it.each([
        ['a malformed string', 'not-a-uuid'],
        ['a loose non-RFC UUID', '11111111-1111-1111-1111-111111111111'],
        ['a padded UUID', ` ${TEAM_UUID} `],
        ['an array', [TEAM_UUID, TEAM_UUID]],
        ['an object', { id: TEAM_UUID }],
      ])('throws BadRequestException synchronously for %s', (_label, teamId) => {
        expect(() => controller.list(mockReq, { team_id: teamId })).toThrow(
          new BadRequestException('team_id must be a UUID'),
        );
        expect(service.list).not.toHaveBeenCalled();
      });

      it.each([
        ['absent', {}],
        ['empty', { team_id: '' }],
      ])('omits the teamFilter key when team_id is %s', (_label, query) => {
        service.list.mockReturnValue({ data: [] });

        controller.list(mockReq, query);

        expect(Object.keys(service.list.mock.calls[0][1])).not.toContain('teamFilter');
      });

      it('keeps the options of a legacy teamId alone exactly as before', () => {
        service.list.mockReturnValue({ data: [] });

        controller.list(mockReq, { teamId: ' team-2 ' });

        expect(service.list.mock.calls[0][1]).toStrictEqual({
          limit: 20,
          offset: 0,
          status: undefined,
          query: undefined,
          tags: undefined,
          teamId: 'team-2',
          openapiVersion: undefined,
          createdAfter: undefined,
          createdBefore: undefined,
          createdBy: undefined,
          hasEndpoints: undefined,
          sortBy: undefined,
          sortOrder: undefined,
        });
      });
    });
  });

  describe('searchApis', () => {
    it('should search APIs', async () => {
      const expected = { data: [{ id: 'spec-1' }] };
      service.searchApis.mockReturnValue(expected);

      const result = await controller.searchApis(mockReq, { q: 'users', limit: '10' });

      expect(service.searchApis).toHaveBeenCalledWith(
        'tenant-1',
        'users',
        expect.objectContaining({ limit: 10, visibility: VISIBILITY }),
      );
      expect(result).toEqual(expected);
    });

    it('should throw BadRequestException when q is empty', async () => {
      await expect(controller.searchApis(mockReq, { q: '' })).rejects.toThrow(BadRequestException);
    });

    it('should throw BadRequestException when q is missing', async () => {
      await expect(controller.searchApis(mockReq, {})).rejects.toThrow(BadRequestException);
    });
  });

  describe('searchEndpoints', () => {
    it('should search endpoints', async () => {
      const expected = { data: [{ id: 'ep-1' }] };
      service.searchEndpoints.mockReturnValue(expected);

      const result = await controller.searchEndpoints(mockReq, { q: 'GET /users', method: 'get', specificationId: 'spec-1' });

      expect(service.searchEndpoints).toHaveBeenCalledWith(
        'tenant-1',
        'GET /users',
        expect.objectContaining({ method: 'get', specificationId: 'spec-1', visibility: VISIBILITY }),
      );
      expect(result).toEqual(expected);
    });

    it('should throw BadRequestException when q is empty', async () => {
      await expect(controller.searchEndpoints(mockReq, { q: '   ' })).rejects.toThrow(BadRequestException);
    });
  });

  describe('semanticSearchApis', () => {
    it('should perform semantic search on APIs', async () => {
      service.semanticSearchApis.mockReturnValue({ data: [] });

      await controller.semanticSearchApis(mockReq, { q: 'find user authentication', threshold: '0.8', tags: 'auth' });

      expect(service.semanticSearchApis).toHaveBeenCalledWith(
        'tenant-1',
        'find user authentication',
        expect.objectContaining({ threshold: 0.8, visibility: VISIBILITY }),
        'user-1',
      );
    });

    it('should throw BadRequestException when q is missing', async () => {
      await expect(controller.semanticSearchApis(mockReq, {})).rejects.toThrow(BadRequestException);
    });
  });

  describe('semanticSearchEndpoints', () => {
    it('should perform semantic search on endpoints', async () => {
      service.semanticSearchEndpoints.mockReturnValue({ data: [] });

      await controller.semanticSearchEndpoints(mockReq, { q: 'create payment', specificationId: 'spec-1', method: 'post', threshold: '0.75' });

      expect(service.semanticSearchEndpoints).toHaveBeenCalledWith(
        'tenant-1',
        'create payment',
        expect.objectContaining({ threshold: 0.75, specificationId: 'spec-1', method: 'post', visibility: VISIBILITY }),
        'user-1',
      );
    });

    it('should throw BadRequestException when q is missing', async () => {
      await expect(controller.semanticSearchEndpoints(mockReq, {})).rejects.toThrow(BadRequestException);
    });
  });

  describe('get', () => {
    it('should get specification by ID', () => {
      const expected = { id: 'spec-1', title: 'My API' };
      service.get.mockReturnValue(expected);

      const result = controller.get(mockReq, 'spec-1');

      expect(service.get).toHaveBeenCalledWith('spec-1', expectedUserContext);
      expect(result).toEqual(expected);
    });

    it('should pass all the caller teams when no active team is resolved', () => {
      service.get.mockReturnValue({});

      controller.get(
        { user: { userId: 'user-1', tenantId: 'tenant-1', teamIds: ['team-1', 'team-2'] } },
        'spec-1',
      );

      expect(service.get).toHaveBeenCalledWith('spec-1', {
        userId: 'user-1',
        tenantId: 'tenant-1',
        teamId: undefined,
        teamIds: ['team-1', 'team-2'],
      });
    });

    it('should default teamIds to an empty list when absent', () => {
      service.get.mockReturnValue({});

      controller.get({ user: { userId: 'user-1', tenantId: 'tenant-1' } }, 'spec-1');

      expect(service.get).toHaveBeenCalledWith(
        'spec-1',
        expect.objectContaining({ teamIds: [] }),
      );
    });
  });

  describe('getOpenApiSpec', () => {
    it('should get OpenAPI spec with defaults', () => {
      const expected = { openapi: '3.0.0' };
      service.getOpenApiSpec.mockReturnValue(expected);

      const result = controller.getOpenApiSpec(mockReq, 'spec-1');

      expect(service.getOpenApiSpec).toHaveBeenCalledWith('spec-1', expectedUserContext, undefined, undefined);
      expect(result).toEqual(expected);
    });

    it('should pass versionId and format', () => {
      service.getOpenApiSpec.mockReturnValue({});

      controller.getOpenApiSpec(mockReq, 'spec-1', 'v-1', 'yaml');

      expect(service.getOpenApiSpec).toHaveBeenCalledWith('spec-1', expectedUserContext, 'v-1', 'yaml');
    });
  });

  describe('importFile', () => {
    it('should import from file', () => {
      const dto = { slug: 'my-api', mode: 'create' };
      const file = { buffer: Buffer.from('{"openapi":"3.0.0"}'), originalname: 'api.json' } as Express.Multer.File;
      service.importFromFile.mockReturnValue({ id: 'spec-1' });

      const result = controller.importFile(mockReq, file, dto as any);

      expect(service.importFromFile).toHaveBeenCalledWith(
        '{"openapi":"3.0.0"}',
        dto,
        expectedUserContext,
      );
      expect(result).toEqual({ id: 'spec-1' });
    });

    it('should throw BadRequestException when file is missing', () => {
      expect(() => controller.importFile(mockReq, undefined as any, {} as any))
        .toThrow(BadRequestException);
    });
  });

  describe('importUrl', () => {
    it('should import from URL', () => {
      const dto = { url: 'https://example.com/api.json', slug: 'ext-api' };
      service.importFromUrl.mockReturnValue({ id: 'spec-2' });

      const result = controller.importUrl(mockReq, dto as any);

      expect(service.importFromUrl).toHaveBeenCalledWith(dto, expectedUserContext);
      expect(result).toEqual({ id: 'spec-2' });
    });
  });

  describe('update', () => {
    it('should update specification metadata', () => {
      const dto = { title: 'Updated API' };
      service.update.mockReturnValue({ id: 'spec-1', title: 'Updated API' });

      const result = controller.update(mockReq, 'spec-1', dto as any);

      expect(service.update).toHaveBeenCalledWith('spec-1', expectedUserContext, dto);
      expect(result).toEqual({ id: 'spec-1', title: 'Updated API' });
    });
  });

  describe('updateEndpoint', () => {
    it('should update an endpoint with full path reconstruction', () => {
      const dto = { summary: 'Updated endpoint' };
      service.updateEndpoint.mockReturnValue({ success: true });

      const result = controller.updateEndpoint(mockReq, 'spec-1', 'get', ['users', '{id}'], dto as any);

      expect(service.updateEndpoint).toHaveBeenCalledWith(
        'spec-1', '/users/{id}', 'get', expectedUserContext, dto,
      );
      expect(result).toEqual({ success: true });
    });
  });

  describe('delete', () => {
    it('should delete a specification', () => {
      service.delete.mockReturnValue({ success: true });

      const result = controller.delete(mockReq, 'spec-1');

      expect(service.delete).toHaveBeenCalledWith('spec-1', expectedUserContext);
      expect(result).toEqual({ success: true });
    });
  });

  describe('restore', () => {
    it('should restore a deleted specification', () => {
      service.restore.mockReturnValue({ success: true });

      const result = controller.restore(mockReq, 'spec-1');

      expect(service.restore).toHaveBeenCalledWith('spec-1', expectedUserContext);
      expect(result).toEqual({ success: true });
    });
  });

  describe('environments', () => {
    it('should list environments', () => {
      const envs = [{ id: 'env-1', name: 'Production' }];
      service.listEnvironments.mockReturnValue(envs);

      const result = controller.listEnvironments(mockReq, 'spec-1');

      expect(service.listEnvironments).toHaveBeenCalledWith('spec-1', expectedUserContext);
      expect(result).toEqual(envs);
    });

    it('should create an environment', () => {
      const dto = { name: 'Staging', url: 'https://staging.example.com' };
      service.createEnvironment.mockReturnValue({ id: 'env-2' });

      const result = controller.createEnvironment(mockReq, 'spec-1', dto as any);

      expect(service.createEnvironment).toHaveBeenCalledWith('spec-1', expectedUserContext, dto);
      expect(result).toEqual({ id: 'env-2' });
    });

    it('should reorder environments', () => {
      const dto = { environmentIds: ['env-2', 'env-1'] };
      service.reorderEnvironments.mockReturnValue({ success: true });

      const result = controller.reorderEnvironments(mockReq, 'spec-1', dto as any);

      expect(service.reorderEnvironments).toHaveBeenCalledWith('spec-1', expectedUserContext, ['env-2', 'env-1']);
      expect(result).toEqual({ success: true });
    });

    it('should update an environment', () => {
      const dto = { name: 'Updated Env' };
      service.updateEnvironment.mockReturnValue({ id: 'env-1' });

      const result = controller.updateEnvironment(mockReq, 'env-1', dto as any);

      expect(service.updateEnvironment).toHaveBeenCalledWith('env-1', expectedUserContext, dto);
      expect(result).toEqual({ id: 'env-1' });
    });

    it('should delete an environment', () => {
      service.deleteEnvironment.mockReturnValue({ success: true });

      const result = controller.deleteEnvironment(mockReq, 'env-1');

      expect(service.deleteEnvironment).toHaveBeenCalledWith('env-1', expectedUserContext);
      expect(result).toEqual({ success: true });
    });
  });

  describe('versions', () => {
    it('should list versions', () => {
      const versions = [{ id: 'v-1', version: '1.0.0', isCurrent: true }];
      service.listVersions.mockReturnValue(versions);

      const result = controller.listVersions(mockReq, 'spec-1');

      expect(service.listVersions).toHaveBeenCalledWith('spec-1', expectedUserContext);
      expect(result).toEqual(versions);
    });

    it('should create a version from file', () => {
      const dto = { version: '2.0.0', changelog: 'Major update' };
      const file = { buffer: Buffer.from('{"openapi":"3.1.0"}'), originalname: 'v2.json' } as Express.Multer.File;
      service.createVersion.mockReturnValue({ id: 'v-2' });

      const result = controller.createVersion(mockReq, 'spec-1', file, dto as any);

      expect(service.createVersion).toHaveBeenCalledWith(
        'spec-1', '{"openapi":"3.1.0"}', expectedUserContext, dto,
      );
      expect(result).toEqual({ id: 'v-2' });
    });

    it('should throw BadRequestException when file is missing for version', () => {
      expect(() => controller.createVersion(mockReq, 'spec-1', undefined as any, {} as any))
        .toThrow(BadRequestException);
    });

    it('should activate a version', () => {
      service.activateVersion.mockReturnValue({ success: true });

      const result = controller.activateVersion(mockReq, 'spec-1', 'v-2');

      expect(service.activateVersion).toHaveBeenCalledWith('spec-1', 'v-2', expectedUserContext);
      expect(result).toEqual({ success: true });
    });
  });

  describe('search visibility wiring (ALY-153.3)', () => {
    const routes = [
      ['searchApis', { q: 'users' }],
      ['searchEndpoints', { q: 'users' }],
      ['semanticSearchApis', { q: 'users' }],
      ['semanticSearchEndpoints', { q: 'users' }],
    ] as const;

    it.each(routes)('%s resolves the visibility once and forwards the exact object', async (name, query) => {
      const vis = { userId: 'user-1', teamIds: ['team-9'], hasManagePermission: true };
      service.getVisibility.mockResolvedValue(vis);
      service[name].mockReturnValue({ data: [] });

      await (controller as any)[name](mockReq, { ...query });

      expect(service.getVisibility).toHaveBeenCalledTimes(1);
      expect(service.getVisibility).toHaveBeenCalledWith(expectedUserContext);
      expect(service[name].mock.calls[0][2].visibility).toBe(vis);
    });

    it.each(routes)('%s rejects a missing or blank q before looking up the visibility', async (name) => {
      for (const q of [undefined, '', '   ']) {
        await expect((controller as any)[name](mockReq, { q })).rejects.toThrow(BadRequestException);
      }
      expect(service.getVisibility).not.toHaveBeenCalled();
      expect(service[name]).not.toHaveBeenCalled();
    });

    it.each(routes)('%s fails closed when the visibility lookup fails (AC-13)', async (name, query) => {
      const boom = new Error('permissions down');
      service.getVisibility.mockRejectedValue(boom);

      await expect((controller as any)[name](mockReq, { ...query })).rejects.toBe(boom);
      expect(service[name]).not.toHaveBeenCalled();
    });
  });
});
