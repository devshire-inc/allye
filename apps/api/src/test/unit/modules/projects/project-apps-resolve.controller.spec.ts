import 'reflect-metadata';
import { ArgumentMetadata, HttpStatus } from '@nestjs/common';
import { GUARDS_METADATA, HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { ClientModule, ModuleAction } from '@prisma/client';
import { ProjectAppsResolveController } from '../../../../modules/projects/project-apps-resolve.controller.js';
import { ResolveRepositoryDto } from '../../../../modules/projects/dto/resolve-repository.dto.js';
import { ProjectsModule } from '../../../../modules/projects/projects.module.js';
import { ProjectAppsResolveService } from '../../../../modules/projects/project-apps-resolve.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { TenantSecurityGuard } from '../../../../access/permissions/guards/tenant-security.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';
import { registeredRouteFor } from '../../../../access/permissions/mcp-delegation-routes.js';
import { createValidationPipe } from '../../../../common/http/api-error.js';
import { TEST_TEAM_ID, TEST_TENANT_ID, TEST_USER_ID } from '../../../factories.js';

const SECRET = 'ghp_RAWSECRET987';

describe('ProjectAppsResolveController (ALY-15 BR-10, D-13)', () => {
  const handler = ProjectAppsResolveController.prototype.resolve;

  it('serves POST /api/project-apps/resolve with 200', () => {
    expect(registeredRouteFor({ getClass: () => ProjectAppsResolveController, getHandler: () => handler } as any))
      .toEqual({ method: 'POST', route: '/api/project-apps/resolve' });
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(HttpStatus.OK);
  });

  it('is guarded by AuthGuard, TenantSecurityGuard and PermissionsGuard with projects:select', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, ProjectAppsResolveController)).toEqual([
      AuthGuard,
      TenantSecurityGuard,
      PermissionsGuard,
    ]);
    expect(Reflect.getMetadata('permissions', handler)).toEqual([
      { module: ClientModule.projects, action: ModuleAction.select },
    ]);
  });

  it('is registered in ProjectsModule with its service', () => {
    expect(Reflect.getMetadata('controllers', ProjectsModule)).toContain(ProjectAppsResolveController);
    expect(Reflect.getMetadata('providers', ProjectsModule)).toContain(ProjectAppsResolveService);
  });

  it('passes the caller context and the URL to the service and wraps the result', async () => {
    const data = { repository_url: 'github.com/org/repo', status: 'not_found', match: null, candidates: [] };
    const service = { resolve: jest.fn().mockResolvedValue(data) };
    const controller = new ProjectAppsResolveController(service as any);
    const req = { user: { tenantId: TEST_TENANT_ID, userId: TEST_USER_ID, teamId: null, teamIds: [TEST_TEAM_ID] } };

    const result = await controller.resolve({ repository_url: 'git@github.com:org/repo.git' }, req);

    expect(service.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TEST_TENANT_ID, userId: TEST_USER_ID, teamIds: [TEST_TEAM_ID] }),
      'git@github.com:org/repo.git',
    );
    expect(result).toEqual({ statusCode: HttpStatus.OK, message: 'Repository resolved', data });
  });

  describe('body validation (AC-21: never echoes the raw value)', () => {
    const pipe = createValidationPipe();
    const meta: ArgumentMetadata = { type: 'body', metatype: ResolveRepositoryDto, data: '' };
    const validate = (body: unknown) => pipe.transform(body, meta);

    it('accepts a string URL', async () => {
      await expect(validate({ repository_url: 'https://github.com/org/repo' })).resolves.toEqual({
        repository_url: 'https://github.com/org/repo',
      });
    });

    it.each([
      ['missing', {}],
      ['not a string', { repository_url: 42 }],
      ['too long', { repository_url: `https://x:${SECRET}@github.com/${'a'.repeat(500)}` }],
      ['unknown field', { repository_url: 'https://github.com/org/repo', other: SECRET }],
    ])('rejects %s with VALIDATION_FAILED and no echo', async (_label, body) => {
      const error: any = await validate(body).catch((e: unknown) => e);
      expect(error.getStatus()).toBe(400);
      expect(error.getResponse()).toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(JSON.stringify(error.getResponse())).not.toContain(SECRET);
      expect(JSON.stringify(error.getResponse())).not.toContain('aaaaaaaaaa');
    });
  });
});
