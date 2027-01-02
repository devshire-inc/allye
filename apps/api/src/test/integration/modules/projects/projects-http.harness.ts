import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { applyRequestDefaults } from '../../../../config/request-defaults.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { TeamScopeGuard } from '../../../../access/permissions/guards/team-scope.guard.js';
import { TeamRequiredInterceptor } from '../../../../access/permissions/interceptors/team-required.interceptor.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { GlobalExceptionsFilter } from '../../../../common/http/exceptions.filter.js';
import { createValidationPipe } from '../../../../common/http/api-error.js';
import { applyJsonBodyLimit } from '../../../../config/body-parser.js';
import type { NestExpressApplication } from '@nestjs/platform-express';

/**
 * HTTP-boundary harness for the Projects module: real controllers, DTO validation, real
 * PermissionsGuard/TenantSecurityGuard; the user's permissions come from the `x-test-perms` header
 * (comma-separated "module:action"), resolved through a mocked PrismaService.accessGroupPermission.findMany (guard)
 * and accessGroupPermission.findFirst (PermissionsService.hasPermission).
 * Teams: `x-test-teams` (comma-separated, default "team-1") are the caller's teams; `x-test-team` is the
 * active team (X-Team-Id) — default: the single team when there is one, `none` → no active team.
 */
export class FakeAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    if (!req.headers.authorization) throw new UnauthorizedException();
    const teamIds = String(req.headers['x-test-teams'] ?? 'team-1')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    const active = req.headers['x-test-team'] as string | undefined;
    req.user = {
      userId: 'user-1',
      tenantId: 'tenant-1',
      teamId: active === 'none' ? undefined : (active ?? (teamIds.length === 1 ? teamIds[0] : undefined)),
      teamIds,
      isMcpDelegation: req.headers['x-test-mcp'] === '1',
    };
    return true;
  }
}

export function permissionsPrismaUser(permissions: string[]) {
  return {
    id: 'user-1',
    tenant_users: [
      {
        access_groups: [
          {
            group: {
              group_permissions: permissions.map((p) => {
                const [module, action] = p.split(':');
                return { module, action };
              }),
            },
          },
        ],
      },
    ],
  };
}

export async function createProjectsHttpApp(options: {
  controllers: any[];
  providers: any[];
  prisma: Record<string, any>;
  /** Registers the production JSON parser with this limit (API-F2-13); default Nest parser otherwise. */
  jsonBodyLimit?: string;
  /** Keep the real TeamScopeGuard (needs PermissionsService among the providers); overridden otherwise. */
  realTeamScopeGuard?: boolean;
  /** Registers the real TeamRequiredInterceptor as a global interceptor, as app.module.ts does (APP_INTERCEPTOR). */
  realTeamRequiredInterceptor?: boolean;
}): Promise<INestApplication> {
  let currentPerms: string[] = [];
  const prisma = {
    ...options.prisma,
    user: { findFirst: jest.fn(async () => permissionsPrismaUser(currentPerms)) },
    tenantUser: options.prisma.tenantUser ?? { findFirst: jest.fn(async () => ({ id: 'tenant-user-1' })) },
    accessGroupPermission: {
      // PermissionsService.hasPermission: one findFirst on module + action
      findFirst: jest.fn(async ({ where }: { where: { module: string; action: string } }) =>
        currentPerms.includes(`${where.module}:${where.action}`) ? { id: 'perm' } : null,
      ),
      // PermissionsGuard (ALY-180): the whole granted set in one findMany
      findMany: jest.fn(async () =>
        currentPerms.map((p) => {
          const [module, action] = p.split(':');
          return { module, action };
        }),
      ),
      ...options.prisma.accessGroupPermission,
    },
  };
  let builder = Test.createTestingModule({
    controllers: options.controllers,
    providers: [...options.providers, { provide: PrismaService, useValue: prisma }],
  })
    .overrideGuard(AuthGuard)
    .useClass(FakeAuthGuard);
  if (!options.realTeamScopeGuard) builder = builder.overrideGuard(TeamScopeGuard).useValue({ canActivate: () => true });
  const moduleRef = await builder.compile();

  const app = moduleRef.createNestApplication<NestExpressApplication>();
  applyRequestDefaults(app);
  if (options.jsonBodyLimit) applyJsonBodyLimit(app, options.jsonBodyLimit);
  app.use((req: any, _res: any, next: () => void) => {
    currentPerms = String(req.headers['x-test-perms'] ?? '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    next();
  });
  app.useGlobalPipes(createValidationPipe());
  app.useGlobalFilters(new GlobalExceptionsFilter());
  if (options.realTeamRequiredInterceptor) {
    app.useGlobalInterceptors(new TeamRequiredInterceptor(prisma as unknown as PrismaService));
  }
  await app.init();
  return app;
}
