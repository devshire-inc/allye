import { Controller, Delete, ExecutionContext, ForbiddenException, Get, HttpException, Post, UnauthorizedException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '../../../../../access/permissions/guards/auth.guard.js';
import { JwtService, TokenNotAcceptedException } from '../../../../../access/jwt/jwt.service.js';
import { PatService } from '../../../../../access/pat/pat.service.js';
import { PrismaService } from '../../../../../database/prisma.service.js';
import { SupabaseService } from '../../../../../access/supabase/supabase.service.js';
import * as userContextCache from '../../../../../common/cache/user-context.cache.js';
import { GlobalExceptionsFilter } from '../../../../../common/http/exceptions.filter.js';
import { LoggerService } from '../../../../../common/logging/logger.service.js';
import { ALLOW_QUERY_TOKEN } from '../../../../../access/permissions/decorators/allow-query-token.decorator.js';
import { RequireSudo } from '../../../../../access/permissions/decorators/sudo.decorator.js';
import { HookCredentialsController } from '../../../../../access/hook-credentials/hook-credentials.controller.js';
import { hookCredentialInvalid, hookRouteForbidden, membershipInactive } from '../../../../../access/hook-credentials/hook-errors.js';

import { PasskeyTable, turnPasskeysOn } from '../../../../support/passkey-table.js';

/** Real Nest metadata, so the guard resolves the route key exactly as in production (ALY-222.4). */
@Controller('skills')
class SkillsFixtureController {
  @Get('export/merged') merged() {}
  @Get() list() {}
  @Post() create() {}
  @Post('validate') validate() {}
  @Post('import/list') importList() {}
  @Post(':id/distributions/results') results() {}
  @Post(':id/distributions/:distributionId/execution-context') executionContext() {}
  @Post(':id/releases/:releaseId/compatibility') compatibility() {}
  @Post(':id/releases/:releaseId/artifact/compatibility') artifactCompatibility() {}
}
@Controller('api-catalog')
class CatalogFixtureController {
  @Get() list() {}
  @Post('import/url') importUrl() {}
}
@Controller('projects')
class ProjectsFixtureController {
  @Get() list() {}
  @Post() create() {}
  @Post(':id/archive') archive() {}
}
@Controller('events')
class EventsFixtureController {
  @Get('stream') stream() {}
}
@Controller('memories')
class MemoriesFixtureController {
  @Post('save') save() {}
  @Post('search') search() {}
  @Get() list() {}
  @Delete(':id') remove() {}
}

describe('AuthGuard', () => {
  // The PAT scope rule has its own spec; here the tokens carry no scopes. Blocks that test a header mode set it.
  const HEADER_ENV = { PAT_SCOPE_MODE: 'log', TEAM_HEADER_MODE: 'warn' };
  const savedEnv = Object.fromEntries(Object.keys(HEADER_ENV).map((name) => [name, process.env[name]]));
  beforeEach(() => { Object.assign(process.env, HEADER_ENV); });
  afterAll(() => {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  let guard: AuthGuard;
  let jwtService: { verifyBearer: jest.Mock; verifySkillDistributionExecutionBearer: jest.Mock };
  let reflector: { getAllAndOverride: jest.Mock };
  let patService: { resolveBearer: jest.Mock };
  let passkeys: PasskeyTable;
  let prismaService: { passkey: PasskeyTable; user: { findFirst: jest.Mock }; team: { findMany: jest.Mock; findFirst: jest.Mock } };
  let supabaseService: { listMfaFactors: jest.Mock };

  beforeEach(async () => {
    jwtService = { verifyBearer: jest.fn(), verifySkillDistributionExecutionBearer: jest.fn().mockResolvedValue(null) };
    reflector = { getAllAndOverride: jest.fn() };
    patService = { resolveBearer: jest.fn() };
    passkeys = new PasskeyTable();
    prismaService = { passkey: passkeys, user: { findFirst: jest.fn() }, team: { findMany: jest.fn(), findFirst: jest.fn().mockResolvedValue(null) } };
    supabaseService = { listMfaFactors: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthGuard,
        { provide: JwtService, useValue: jwtService },
        { provide: PatService, useValue: patService },
        { provide: PrismaService, useValue: prismaService },
        { provide: SupabaseService, useValue: supabaseService },
        { provide: Reflector, useValue: reflector },
      ],
    }).compile();

    guard = module.get<AuthGuard>(AuthGuard);

    // Clear user context cache between tests
    userContextCache.clearAllUserContext();
  });

  /** The handler the stream route resolves to: it carries @AllowQueryToken() metadata, nothing else does. */
  const streamHandler = () => undefined;
  function allowQueryTokenOn(handler: object) {
    reflector.getAllAndOverride.mockImplementation((key: string, targets: object[]) =>
      key === ALLOW_QUERY_TOKEN && targets.includes(handler) ? true : undefined,
    );
  }

  function createMockContext(overrides: {
    headers?: Record<string, string>;
    query?: Record<string, unknown>;
    user?: any;
    mcpDelegation?: Record<string, unknown>;
    handler?: object;
    method?: string;
    originalUrl?: string;
    route?: { path: string };
    controller?: Function;
    body?: unknown;
  } = {}): ExecutionContext {
    const req = {
      headers: overrides.headers || {},
      query: overrides.query || {},
      user: overrides.user,
      mcpDelegation: overrides.mcpDelegation,
      method: overrides.method,
      originalUrl: overrides.originalUrl,
      route: overrides.route,
      body: overrides.body,
    };
    return {
      switchToHttp: () => ({
        getRequest: () => req,
      }),
      getHandler: () => overrides.handler ?? {},
      getClass: () => overrides.controller ?? AuthGuard,
    } as unknown as ExecutionContext;
  }

  describe('MCP delegation projection', () => {
    it('uses only the global guard projection without PAT, JWT, DB, Supabase or user cache lookups', async () => {
      const principal = {
        userId: 'delegated-user',
        tenantId: 'delegated-tenant',
        teamId: 'delegated-team',
        teamIds: ['delegated-team'],
        grantId: 'opaque-grant',
        clientId: 'public-client',
        resource: 'https://mcp.allye.app/mcp',
        scopes: ['mcp:tools'],
        isMcpDelegation: true,
      };
      const context = createMockContext({ mcpDelegation: principal });

      await expect(guard.canActivate(context)).resolves.toBe(true);

      const request = context.switchToHttp().getRequest() as { user?: Record<string, unknown> };
      // ALY-192 C1: the projection gains the additive principal kind read by step-up.
      expect(request.user).toEqual({ ...principal, principal: 'delegation' });
      expect(patService.resolveBearer).not.toHaveBeenCalled();
      expect(jwtService.verifyBearer).not.toHaveBeenCalled();
      expect(prismaService.user.findFirst).not.toHaveBeenCalled();
      expect(supabaseService.listMfaFactors).not.toHaveBeenCalled();
      expect(userContextCache.getUserContext('delegated-user')).toBeNull();
    });
  });

  describe('non-member X-Team-Id (AC-09)', () => {
    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
      warnSpy = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
    });

    afterEach(() => {
      warnSpy.mockRestore();
    });

    function rejectionCalls() {
      return warnSpy.mock.calls.filter(([message]) => message === 'x_team_id.rejected');
    }

    it('treats a non-member X-Team-Id on PAT as absent and logs route and caller id without the token', async () => {
      patService.resolveBearer.mockResolvedValue({
        ownerId: 'owner-1',
        tenantId: 'tenant-1',
        teamIds: ['team-1'],
      });

      const context = createMockContext({
        headers: { authorization: 'Bearer pat_secret123', 'x-team-id': 'team-999' },
        method: 'GET',
        originalUrl: '/api/projects?token=pat_secret123',
        route: { path: '/api/projects' },
      });

      await guard.canActivate(context);
      const req = context.switchToHttp().getRequest() as any;

      // Same as no header: single team auto-resolves
      expect(req.user.teamId).toBe('team-1');
      expect(rejectionCalls()).toHaveLength(1);
      const [, logContext] = rejectionCalls()[0];
      expect(logContext).toEqual(
        expect.objectContaining({
          user: expect.objectContaining({ id: 'owner-1' }),
          data: expect.objectContaining({ event: 'x_team_id.rejected', route: 'GET /api/projects', auth: 'pat' }),
        }),
      );
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('pat_secret123');
    });

    it('treats a non-member teamId query on JWT as absent and logs route and caller id without the token', async () => {
      jwtService.verifyBearer.mockResolvedValue({ userId: 'user-1', tenantId: 'tenant-1', mfaVerifiedAt: null });
      prismaService.user.findFirst.mockResolvedValue({
        status: 'active',
        tenant_users: [{ status: 'active', tenant: { id: 'tenant-1', status: 'active', mfa_required: false } }],
        team_members: [
          { team_id: 'team-1', team: { tenant_id: 'tenant-1' } },
          { team_id: 'team-2', team: { tenant_id: 'tenant-1' } },
        ],
      });

      const context = createMockContext({
        query: { token: 'jwt-secret-token', teamId: 'team-999' },
        method: 'GET',
        originalUrl: '/api/events/stream?token=jwt-secret-token&teamId=team-999',
        handler: streamHandler,
      });

      await guard.canActivate(context);
      const req = context.switchToHttp().getRequest() as any;

      // Multiple teams, header treated as absent → no active team
      expect(req.user.teamId).toBeUndefined();
      expect(req.user.teamIds).toEqual(['team-1', 'team-2']);
      expect(rejectionCalls()).toHaveLength(1);
      const [, logContext] = rejectionCalls()[0];
      expect(logContext).toEqual(
        expect.objectContaining({
          user: expect.objectContaining({ id: 'user-1' }),
          data: expect.objectContaining({ event: 'x_team_id.rejected', route: 'GET /api/events/stream', auth: 'jwt' }),
        }),
      );
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('jwt-secret-token');
    });

    it('does not log when the X-Team-Id is one of the caller teams or absent', async () => {
      patService.resolveBearer.mockResolvedValue({
        ownerId: 'owner-1',
        tenantId: 'tenant-1',
        teamIds: ['team-1', 'team-2'],
      });

      await guard.canActivate(
        createMockContext({ headers: { authorization: 'Bearer pat_abc', 'x-team-id': 'team-2' } }),
      );
      await guard.canActivate(createMockContext({ headers: { authorization: 'Bearer pat_abc' } }));

      expect(rejectionCalls()).toHaveLength(0);
    });

    it('memory route: records rejectedTeamId and logs the event-only line instead of the user-bearing one (AC-26)', async () => {
      patService.resolveBearer.mockResolvedValue({ ownerId: 'owner-1', tenantId: 'tenant-1', teamIds: ['team-1'] });
      const context = createMockContext({
        headers: { authorization: 'Bearer pat_abc', 'x-team-id': 'team-999' },
        method: 'POST',
        originalUrl: '/api/memories/save',
      });

      await guard.canActivate(context);

      expect((context.switchToHttp().getRequest() as any).rejectedTeamId).toBe('team-999');
      expect(rejectionCalls()).toHaveLength(0);
      expect(warnSpy.mock.calls.filter(([m]) => m === 'team_header.ignored')).toHaveLength(1);
    });

    it('non-memory route: no rejectedTeamId, legacy log unchanged (AC-26)', async () => {
      patService.resolveBearer.mockResolvedValue({ ownerId: 'owner-1', tenantId: 'tenant-1', teamIds: ['team-1'] });
      const context = createMockContext({
        headers: { authorization: 'Bearer pat_abc', 'x-team-id': 'team-999' },
        method: 'GET',
        originalUrl: '/api/projects',
      });

      await guard.canActivate(context);

      expect((context.switchToHttp().getRequest() as any).rejectedTeamId).toBeUndefined();
      expect(rejectionCalls()).toHaveLength(1);
    });

    it('enforce on a JWT memory route stays a 403 (not rewrapped as 401)', async () => {
      const previous = process.env.TEAM_HEADER_MODE;
      process.env.TEAM_HEADER_MODE = 'enforce';
      try {
        jwtService.verifyBearer.mockResolvedValue({ userId: 'user-1', tenantId: 'tenant-1', mfaVerifiedAt: null });
        prismaService.user.findFirst.mockResolvedValue({
          status: 'active',
          tenant_users: [{ status: 'active', tenant: { id: 'tenant-1', status: 'active', mfa_required: false } }],
          team_members: [{ team_id: 'team-1', team: { tenant_id: 'tenant-1' } }],
        });
        const context = createMockContext({
          headers: { authorization: 'Bearer jwt', 'x-team-id': 'team-999' },
          originalUrl: '/api/memories',
        });

        await expect(guard.canActivate(context)).rejects.toMatchObject({ status: 403 });
      } finally {
        if (previous === undefined) delete process.env.TEAM_HEADER_MODE;
        else process.env.TEAM_HEADER_MODE = previous;
      }
    });

    it('leaves the MCP delegation path unchanged (no rejection log)', async () => {
      const context = createMockContext({
        headers: { 'x-team-id': 'team-999' },
        mcpDelegation: {
          isMcpDelegation: true,
          userId: 'user-1',
          tenantId: 'tenant-1',
          teamId: 'team-1',
          teamIds: ['team-1'],
        },
      });

      await guard.canActivate(context);

      expect(rejectionCalls()).toHaveLength(0);
      expect((context.switchToHttp().getRequest() as any).user.teamId).toBe('team-1');
    });
  });

  describe('PAT authentication', () => {
    it('should authenticate via PAT when resolveBearer returns a user', async () => {
      const patUser = {
        ownerId: 'owner-1',
        tenantId: 'tenant-1',
        teamIds: ['team-1'],
      };
      patService.resolveBearer.mockResolvedValue(patUser);

      const context = createMockContext({
        headers: { authorization: 'Bearer pat_abc123' },
      });

      const result = await guard.canActivate(context);
      const req = context.switchToHttp().getRequest() as any;

      expect(result).toBe(true);
      expect(req.user.userId).toBe('owner-1');
      expect(req.user.tenantId).toBe('tenant-1');
      expect(req.user.isPat).toBe(true);
      expect(req.user.teamIds).toEqual(['team-1']);
    });

    it('should expose the token row id as patId so an open stream can re-check it (ALY-99 AC-03)', async () => {
      patService.resolveBearer.mockResolvedValue({ ownerId: 'owner-1', tenantId: 'tenant-1', teamIds: ['team-1'], patId: 'pat-9' });
      const context = createMockContext({ headers: { authorization: 'Bearer pat_abc123' } });

      await guard.canActivate(context);

      expect((context.switchToHttp().getRequest() as any).user.patId).toBe('pat-9');
    });

    it('should expose the verified token scopes as patScopes, never as delegation scopes (ALY-202 BR-15)', async () => {
      patService.resolveBearer.mockResolvedValue({
        ownerId: 'owner-1',
        tenantId: 'tenant-1',
        teamIds: ['team-1'],
        scopes: ['agent_runs:read'],
      });
      const context = createMockContext({ headers: { authorization: 'Bearer pat_abc123' } });

      await guard.canActivate(context);
      const req = context.switchToHttp().getRequest() as any;

      expect(req.user.patScopes).toEqual(['agent_runs:read']);
      expect(req.user.scopes).toBeUndefined();
    });

    it('should throw UnauthorizedException when PAT user has no tenantId', async () => {
      patService.resolveBearer.mockResolvedValue({
        ownerId: 'owner-1',
        tenantId: null,
        teamIds: [],
      });

      const context = createMockContext({
        headers: { authorization: 'Bearer pat_abc123' },
      });

      await expect(guard.canActivate(context)).rejects.toThrow(UnauthorizedException);
      await expect(guard.canActivate(context)).rejects.toThrow(
        'User not associated with any tenant',
      );
    });

    it('should resolve PAT teamId from X-Team-Id header when valid', async () => {
      patService.resolveBearer.mockResolvedValue({
        ownerId: 'owner-1',
        tenantId: 'tenant-1',
        teamIds: ['team-1', 'team-2'],
      });

      const context = createMockContext({
        headers: {
          authorization: 'Bearer pat_abc123',
          'x-team-id': 'team-2',
        },
      });

      await guard.canActivate(context);
      const req = context.switchToHttp().getRequest() as any;

      expect(req.user.teamId).toBe('team-2');
    });

    it('should not resolve PAT teamId from X-Team-Id when not in teamIds', async () => {
      patService.resolveBearer.mockResolvedValue({
        ownerId: 'owner-1',
        tenantId: 'tenant-1',
        teamIds: ['team-1', 'team-2'],
      });

      const context = createMockContext({
        headers: {
          authorization: 'Bearer pat_abc123',
          'x-team-id': 'team-999',
        },
      });

      await guard.canActivate(context);
      const req = context.switchToHttp().getRequest() as any;

      expect(req.user.teamId).toBeUndefined();
    });

    it('should auto-resolve PAT teamId when user has single team', async () => {
      patService.resolveBearer.mockResolvedValue({
        ownerId: 'owner-1',
        tenantId: 'tenant-1',
        teamIds: ['team-only'],
      });

      const context = createMockContext({
        headers: { authorization: 'Bearer pat_abc123' },
      });

      await guard.canActivate(context);
      const req = context.switchToHttp().getRequest() as any;

      expect(req.user.teamId).toBe('team-only');
    });

    it('should leave PAT teamId undefined when user has multiple teams and no header', async () => {
      patService.resolveBearer.mockResolvedValue({
        ownerId: 'owner-1',
        tenantId: 'tenant-1',
        teamIds: ['team-1', 'team-2'],
      });

      const context = createMockContext({
        headers: { authorization: 'Bearer pat_abc123' },
      });

      await guard.canActivate(context);
      const req = context.switchToHttp().getRequest() as any;

      expect(req.user.teamId).toBeUndefined();
    });

    it('should use query.teamId as fallback for PAT', async () => {
      patService.resolveBearer.mockResolvedValue({
        ownerId: 'owner-1',
        tenantId: 'tenant-1',
        teamIds: ['team-1', 'team-2'],
      });

      const context = createMockContext({
        headers: { authorization: 'Bearer pat_abc123' },
        query: { teamId: 'team-1' },
      });

      await guard.canActivate(context);
      const req = context.switchToHttp().getRequest() as any;

      expect(req.user.teamId).toBe('team-1');
    });

    it('should handle PAT with empty teamIds array', async () => {
      patService.resolveBearer.mockResolvedValue({
        ownerId: 'owner-1',
        tenantId: 'tenant-1',
        teamIds: null,
      });

      const context = createMockContext({
        headers: { authorization: 'Bearer pat_abc123' },
      });

      await guard.canActivate(context);
      const req = context.switchToHttp().getRequest() as any;

      expect(req.user.teamIds).toEqual([]);
    });
  });

  describe('JWT authentication', () => {
    beforeEach(() => {
      patService.resolveBearer.mockResolvedValue(null);
    });

    it('should authenticate via JWT and load user context from DB', async () => {
      jwtService.verifyBearer.mockResolvedValue({
        userId: 'user-1',
        tenantId: 'tenant-1',
        mfaVerifiedAt: null,
      });

      prismaService.user.findFirst.mockResolvedValue({
        status: 'active',
        tenant_users: [{ status: 'active', tenant: { id: 'tenant-1', status: 'active', mfa_required: false } }],
        team_members: [
          { team_id: 'team-1', team: { tenant_id: 'tenant-1' } },
        ],
      });

      const context = createMockContext({
        headers: { authorization: 'Bearer jwt-token' },
      });

      const result = await guard.canActivate(context);
      const req = context.switchToHttp().getRequest() as any;

      expect(result).toBe(true);
      expect(req.user.tenantId).toBe('tenant-1');
      expect(req.user.teamIds).toEqual(['team-1']);
      expect(req.user.teamId).toBe('team-1');
    });

    it('should use cached user context when available', async () => {
      const cachedContext: userContextCache.UserContext = {
        userId: 'user-1',
        tenantId: 'tenant-1',
        teamId: 'team-1',
        teamIds: ['team-1'],
        tenantMfaRequired: false,
        anyTenantMfaRequired: false,
      };
      userContextCache.setUserContext('user-1', cachedContext);

      jwtService.verifyBearer.mockResolvedValue({
        userId: 'user-1',
        tenantId: 'tenant-1',
        mfaVerifiedAt: null,
      });

      const context = createMockContext({
        headers: { authorization: 'Bearer jwt-token' },
      });

      prismaService.user.findFirst.mockResolvedValue({
        status: 'active',
        tenant_users: [{ status: 'active', tenant: { id: 'tenant-1', status: 'active' } }],
        team_members: [{ team_id: 'team-1', team: { tenant_id: 'tenant-1' } }],
      });

      await expect(guard.canActivate(context)).resolves.toBe(true);

      // A cache hit makes exactly one status read (ALY-192 D-04): no loader, no Supabase call
      expect(prismaService.user.findFirst).toHaveBeenCalledTimes(1);
      expect(prismaService.user.findFirst).toHaveBeenCalledWith({
        where: { id: 'user-1' },
        select: {
          status: true,
          tenant_users: {
            where: { tenant_id: 'tenant-1', status: 'active' },
            select: { status: true, tenant: { select: { id: true, status: true } } },
          },
          team_members: { where: { team: { deleted_at: null } }, select: { team_id: true, team: { select: { tenant_id: true } } } },
        },
      });
      expect(supabaseService.listMfaFactors).not.toHaveBeenCalled();
      const req = context.switchToHttp().getRequest() as any;
      expect(req.user).toMatchObject({ tenantId: 'tenant-1', teamIds: ['team-1'], teamId: 'team-1' });
    });

    it('should fall back to DB when cache has no tenantId', async () => {
      const incompleteContext: userContextCache.UserContext = {
        userId: 'user-1',
        tenantId: undefined,
        teamIds: [],
      };
      userContextCache.setUserContext('user-1', incompleteContext);

      jwtService.verifyBearer.mockResolvedValue({
        userId: 'user-1',
        tenantId: 'tenant-1',
        mfaVerifiedAt: null,
      });

      prismaService.user.findFirst.mockResolvedValue({
        status: 'active',
        tenant_users: [{ status: 'active', tenant: { id: 'tenant-1', status: 'active', mfa_required: false } }],
        team_members: [
          { team_id: 'team-1', team: { tenant_id: 'tenant-1' } },
        ],
      });

      const context = createMockContext({
        headers: { authorization: 'Bearer jwt-token' },
      });

      await guard.canActivate(context);

      expect(prismaService.user.findFirst).toHaveBeenCalled();
    });

    it('should use query.token as fallback for Authorization header (SSE)', async () => {
      jwtService.verifyBearer.mockResolvedValue({
        userId: 'user-1',
        tenantId: 'tenant-1',
        mfaVerifiedAt: null,
      });

      prismaService.user.findFirst.mockResolvedValue({
        status: 'active',
        tenant_users: [{ status: 'active', tenant: { id: 'tenant-1', status: 'active', mfa_required: false } }],
        team_members: [
          { team_id: 'team-1', team: { tenant_id: 'tenant-1' } },
        ],
      });

      allowQueryTokenOn(streamHandler);
      const context = createMockContext({
        query: { token: 'sse-jwt-token' },
        method: 'GET',
        handler: streamHandler,
      });

      await guard.canActivate(context);

      expect(jwtService.verifyBearer).toHaveBeenCalledWith('Bearer sse-jwt-token');
    });

    it('should resolve teamId from X-Team-Id header for JWT users', async () => {
      jwtService.verifyBearer.mockResolvedValue({
        userId: 'user-1',
        tenantId: 'tenant-1',
        mfaVerifiedAt: null,
      });

      prismaService.user.findFirst.mockResolvedValue({
        status: 'active',
        tenant_users: [{ status: 'active', tenant: { id: 'tenant-1', status: 'active', mfa_required: false } }],
        team_members: [
          { team_id: 'team-1', team: { tenant_id: 'tenant-1' } },
          { team_id: 'team-2', team: { tenant_id: 'tenant-1' } },
        ],
      });

      const context = createMockContext({
        headers: {
          authorization: 'Bearer jwt-token',
          'x-team-id': 'team-2',
        },
      });

      await guard.canActivate(context);
      const req = context.switchToHttp().getRequest() as any;

      expect(req.user.teamId).toBe('team-2');
    });

    it('should serve the organization signed into the session and only its teams, not the oldest one (ALY-331 AC-05)', async () => {
      jwtService.verifyBearer.mockResolvedValue({
        userId: 'user-1',
        tenantId: 'tenant-2',
        mfaVerifiedAt: null,
      });
      prismaService.user.findFirst.mockResolvedValue({
        status: 'active',
        tenant_users: [
          { status: 'active', tenant: { id: 'tenant-1', status: 'active', mfa_required: false } },
          { status: 'active', tenant: { id: 'tenant-2', status: 'active', mfa_required: false } },
        ],
        team_members: [
          { team_id: 'team-1', team: { tenant_id: 'tenant-1' } },
          { team_id: 'team-2', team: { tenant_id: 'tenant-2' } },
        ],
      });

      const context = createMockContext({
        headers: {
          authorization: 'Bearer jwt-token',
          'x-team-id': 'team-2',
        },
      });

      await guard.canActivate(context);
      const req = context.switchToHttp().getRequest() as any;

      expect(req.user.tenantId).toBe('tenant-2');
      expect(req.user.teamIds).toEqual(['team-2']);
      expect(req.user.teamId).toBe('team-2');
    });

    it('should refuse a session of an organization the person is no longer in, never serving another one (ALY-331 AC-06)', async () => {
      jwtService.verifyBearer.mockResolvedValue({ userId: 'user-1', tenantId: 'tenant-2', mfaVerifiedAt: null });
      prismaService.user.findFirst.mockResolvedValue({
        status: 'active',
        tenant_users: [{ status: 'active', tenant: { id: 'tenant-1', status: 'active', mfa_required: false } }],
        team_members: [],
      });

      const context = createMockContext({
        headers: { authorization: 'Bearer jwt-token' },
      });

      await expect(guard.canActivate(context)).rejects.toThrow(
        'You are no longer a member of this organization. Ask an admin of it to invite you again.',
      );
    });

    it('should leave teamId undefined for multi-team JWT user without header', async () => {
      jwtService.verifyBearer.mockResolvedValue({
        userId: 'user-1',
        tenantId: 'tenant-1',
        mfaVerifiedAt: null,
      });

      prismaService.user.findFirst.mockResolvedValue({
        status: 'active',
        tenant_users: [{ status: 'active', tenant: { id: 'tenant-1', status: 'active', mfa_required: false } }],
        team_members: [
          { team_id: 'team-1', team: { tenant_id: 'tenant-1' } },
          { team_id: 'team-2', team: { tenant_id: 'tenant-1' } },
        ],
      });

      const context = createMockContext({
        headers: { authorization: 'Bearer jwt-token' },
      });

      await guard.canActivate(context);
      const req = context.switchToHttp().getRequest() as any;

      expect(req.user.teamId).toBeUndefined();
    });

    it('should ignore X-Team-Id header if team is not in user teamIds', async () => {
      jwtService.verifyBearer.mockResolvedValue({
        userId: 'user-1',
        tenantId: 'tenant-1',
        mfaVerifiedAt: null,
      });

      prismaService.user.findFirst.mockResolvedValue({
        status: 'active',
        tenant_users: [{ status: 'active', tenant: { id: 'tenant-1', status: 'active', mfa_required: false } }],
        team_members: [
          { team_id: 'team-1', team: { tenant_id: 'tenant-1' } },
        ],
      });

      const context = createMockContext({
        headers: {
          authorization: 'Bearer jwt-token',
          'x-team-id': 'team-999',
        },
      });

      await guard.canActivate(context);
      const req = context.switchToHttp().getRequest() as any;

      // Single team auto-resolves to team-1 regardless of invalid header
      expect(req.user.teamId).toBe('team-1');
    });

    it('should throw UnauthorizedException when JWT verification fails', async () => {
      jwtService.verifyBearer.mockRejectedValue(new HttpException('Invalid token', 401));

      const context = createMockContext({
        headers: { authorization: 'Bearer bad-token' },
      });

      const error = await guard.canActivate(context).catch((e) => e);
      expect(error).toBeInstanceOf(UnauthorizedException);
      expect(error.message).toBe('Invalid token');
    });

    describe('infrastructure failures answer 503 AUTH_UNAVAILABLE (ALY-286 AC-09, AC-10)', () => {
      let errorSpy: jest.SpyInstance;
      beforeEach(() => {
        errorSpy = jest.spyOn(LoggerService, 'logError').mockImplementation(() => undefined);
      });
      afterEach(() => errorSpy.mockRestore());

      it.each([
        ['plain Error', () => new Error('connection refused to db.internal:5432')],
        ['prisma-like error', () => Object.assign(new Error("Can't reach database server"), { code: 'P1001' })],
        ['HttpException 500', () => new HttpException('boom internal detail', 500)],
        ['HttpException 503', () => new HttpException('upstream detail', 503)],
      ])('maps a %s to 503 with a safe body and one error log', async (_name, build) => {
        jwtService.verifyBearer.mockRejectedValue(build());
        const context = createMockContext({ headers: { authorization: 'Bearer some-token' } });

        const error = await guard.canActivate(context).catch((e) => e);

        expect(error).toBeInstanceOf(HttpException);
        expect(error.getStatus()).toBe(503);
        expect(error.getResponse()).toEqual({ code: 'AUTH_UNAVAILABLE', message: 'Authentication is temporarily unavailable' });
        expect(JSON.stringify(error.getResponse())).not.toMatch(/connection|db\.internal|detail|boom|reach/);
        expect(errorSpy).toHaveBeenCalledTimes(1);
      });

      it('writes exactly one error line from guard through the global filter', async () => {
        jwtService.verifyBearer.mockRejectedValue(new Error('pool timeout'));
        const context = createMockContext({ headers: { authorization: 'Bearer some-token' } });
        const error = await guard.canActivate(context).catch((e) => e);
        const json = jest.fn();
        const res = { status: jest.fn().mockReturnValue({ json }) };
        const host = { switchToHttp: () => ({ getRequest: () => ({ url: '/api/x', method: 'GET' }), getResponse: () => res }) };

        new GlobalExceptionsFilter().catch(error, host as any);

        expect(res.status).toHaveBeenCalledWith(503);
        expect(errorSpy).toHaveBeenCalledTimes(1);
      });

      it.each([400, 429])('keeps an HttpException %i status', async (status) => {
        jwtService.verifyBearer.mockRejectedValue(new HttpException('nope', status));
        const context = createMockContext({ headers: { authorization: 'Bearer some-token' } });
        const error = await guard.canActivate(context).catch((e) => e);
        expect(error.getStatus()).toBe(status);
        expect(errorSpy).not.toHaveBeenCalled();
      });

      it('keeps a 403 HttpException as a 403 without an error log', async () => {
        jwtService.verifyBearer.mockRejectedValue(new HttpException('Forbidden thing', 403));
        const context = createMockContext({ headers: { authorization: 'Bearer some-token' } });

        const error = await guard.canActivate(context).catch((e) => e);

        expect(error.getStatus()).toBe(403);
        expect(errorSpy).not.toHaveBeenCalled();
      });
    });

    it('should re-throw UnauthorizedException directly when JWT throws it', async () => {
      jwtService.verifyBearer.mockRejectedValue(
        new UnauthorizedException('Token expired'),
      );

      const context = createMockContext({
        headers: { authorization: 'Bearer expired-token' },
      });

      await expect(guard.canActivate(context)).rejects.toThrow('Token expired');
    });

    it('should throw UnauthorizedException when no authorization provided', async () => {
      jwtService.verifyBearer.mockRejectedValue(new HttpException('No token', 401));

      const context = createMockContext({});

      await expect(guard.canActivate(context)).rejects.toThrow(UnauthorizedException);
    });
  });

  describe('MFA enforcement', () => {
    beforeEach(() => {
      patService.resolveBearer.mockResolvedValue(null);
    });

    it('should throw MFA_ENROLLMENT_REQUIRED when tenant requires MFA but user not enrolled', async () => {
      jwtService.verifyBearer.mockResolvedValue({
        userId: 'user-1',
        tenantId: 'tenant-1',
        mfaVerifiedAt: null,
      });

      prismaService.user.findFirst.mockResolvedValue({
        status: 'active',
        tenant_users: [{ status: 'active', tenant: { id: 'tenant-1', status: 'active', mfa_required: true } }],
        team_members: [
          { team_id: 'team-1', team: { tenant_id: 'tenant-1' } },
        ],
      });

      supabaseService.listMfaFactors.mockResolvedValue({
        factors: [],
      });

      const context = createMockContext({
        headers: { authorization: 'Bearer jwt-token' },
      });

      await expect(guard.canActivate(context)).rejects.toThrow(UnauthorizedException);
      try {
        await guard.canActivate(context);
      } catch (e: any) {
        expect(e.getResponse()).toEqual(
          expect.objectContaining({ code: 'MFA_ENROLLMENT_REQUIRED' }),
        );
      }
    });

    it('should allow access when tenant requires MFA and user is enrolled', async () => {
      jwtService.verifyBearer.mockResolvedValue({
        userId: 'user-1',
        tenantId: 'tenant-1',
        mfaVerifiedAt: new Date().toISOString(),
      });

      prismaService.user.findFirst.mockResolvedValue({
        status: 'active',
        tenant_users: [{ status: 'active', tenant: { id: 'tenant-1', status: 'active', mfa_required: true } }],
        team_members: [
          { team_id: 'team-1', team: { tenant_id: 'tenant-1' } },
        ],
      });

      supabaseService.listMfaFactors.mockResolvedValue({
        factors: [{ factor_type: 'totp', status: 'verified' }],
      });

      const context = createMockContext({
        headers: { authorization: 'Bearer jwt-token' },
      });

      const result = await guard.canActivate(context);
      expect(result).toBe(true);
    });

    it('should not check MFA factors when tenant does not require MFA', async () => {
      jwtService.verifyBearer.mockResolvedValue({
        userId: 'user-1',
        tenantId: 'tenant-1',
        mfaVerifiedAt: null,
      });

      prismaService.user.findFirst.mockResolvedValue({
        status: 'active',
        tenant_users: [{ status: 'active', tenant: { id: 'tenant-1', status: 'active', mfa_required: false } }],
        team_members: [
          { team_id: 'team-1', team: { tenant_id: 'tenant-1' } },
        ],
      });

      const context = createMockContext({
        headers: { authorization: 'Bearer jwt-token' },
      });

      await guard.canActivate(context);

      expect(supabaseService.listMfaFactors).not.toHaveBeenCalled();
    });

    it.each<[string | null, string]>([
      [null, 'refuses with 503 a session that never proved a second factor'],
      [new Date().toISOString(), 'lets in a session that already proved one'],
    ])('when the factors cannot be read (mfaVerifiedAt %s): %s', async (mfaVerifiedAt) => {
      jwtService.verifyBearer.mockResolvedValue({
        userId: 'user-1',
        tenantId: 'tenant-1',
        mfaVerifiedAt,
      });

      prismaService.user.findFirst.mockResolvedValue({
        status: 'active',
        tenant_users: [{ status: 'active', tenant: { id: 'tenant-1', status: 'active', mfa_required: true } }],
        team_members: [
          { team_id: 'team-1', team: { tenant_id: 'tenant-1' } },
        ],
      });

      supabaseService.listMfaFactors.mockRejectedValue(new Error('Supabase error'));

      const context = createMockContext({
        headers: { authorization: 'Bearer jwt-token' },
      });

      const answer = guard.canActivate(context);
      if (mfaVerifiedAt) await expect(answer).resolves.toBe(true);
      else await expect(answer).rejects.toMatchObject({ status: 503 });
    });

    it('should throw MFA_ENROLLMENT_REQUIRED when factors exist but none verified', async () => {
      jwtService.verifyBearer.mockResolvedValue({
        userId: 'user-1',
        tenantId: 'tenant-1',
        mfaVerifiedAt: null,
      });

      prismaService.user.findFirst.mockResolvedValue({
        status: 'active',
        tenant_users: [{ status: 'active', tenant: { id: 'tenant-1', status: 'active', mfa_required: true } }],
        team_members: [
          { team_id: 'team-1', team: { tenant_id: 'tenant-1' } },
        ],
      });

      supabaseService.listMfaFactors.mockResolvedValue({
        factors: [{ factor_type: 'totp', status: 'unverified' }],
      });

      const context = createMockContext({
        headers: { authorization: 'Bearer jwt-token' },
      });

      await expect(guard.canActivate(context)).rejects.toThrow(UnauthorizedException);
    });
  });

  describe('skill distribution execution authentication', () => {
    const executionClaims = {
      typ: 'skill_distribution_execution' as const,
      actor: 'actor-1', skillId: 'skill-1', distributionId: 'distribution-1', releaseId: 'release-1',
      runtime: 'pi', target: 'workspace:/repo', expectedHash: 'a'.repeat(64), exp: 1_800_000_000,
    };

    it('rejects a valid execution token on routes not explicitly marked for complete/fail', async () => {
      jwtService.verifySkillDistributionExecutionBearer.mockResolvedValue(executionClaims);
      reflector.getAllAndOverride.mockReturnValue(false);

      await expect(guard.canActivate(createMockContext({ headers: { authorization: 'Bearer execution-token' } }))).rejects.toThrow(UnauthorizedException);
      expect(jwtService.verifyBearer).not.toHaveBeenCalled();
    });

    it('accepts a valid execution token only when the result endpoint metadata permits it', async () => {
      jwtService.verifySkillDistributionExecutionBearer.mockResolvedValue(executionClaims);
      reflector.getAllAndOverride.mockReturnValue(true);
      const context = createMockContext({ headers: { authorization: 'Bearer execution-token' } });

      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect((context.switchToHttp().getRequest() as any).user).toMatchObject({ userId: 'actor-1', isSkillDistributionExecution: true });
    });
  });

  describe('loadUserContext (via canActivate)', () => {
    beforeEach(() => {
      patService.resolveBearer.mockResolvedValue(null);
    });

    it('should filter team_members by tenant_id', async () => {
      jwtService.verifyBearer.mockResolvedValue({
        userId: 'user-1',
        tenantId: 'tenant-1',
        mfaVerifiedAt: null,
      });

      prismaService.user.findFirst.mockResolvedValue({
        status: 'active',
        tenant_users: [{ status: 'active', tenant: { id: 'tenant-1', status: 'active', mfa_required: false } }],
        team_members: [
          { team_id: 'team-1', team: { tenant_id: 'tenant-1' } },
          { team_id: 'team-other', team: { tenant_id: 'other-tenant' } },
        ],
      });

      const context = createMockContext({
        headers: { authorization: 'Bearer jwt-token' },
      });

      await guard.canActivate(context);
      const req = context.switchToHttp().getRequest() as any;

      // Should only include teams from tenant-1
      expect(req.user.teamIds).toEqual(['team-1']);
      expect(req.user.teamId).toBe('team-1');
    });

    it('should handle user not found in DB', async () => {
      jwtService.verifyBearer.mockResolvedValue({
        userId: 'user-nonexistent',
        tenantId: 'tenant-1',
        mfaVerifiedAt: null,
      });

      prismaService.user.findFirst.mockResolvedValue(null);

      const context = createMockContext({
        headers: { authorization: 'Bearer jwt-token' },
      });

      // A missing user row has no active status (ALY-192 AC-23)
      await expect(guard.canActivate(context)).rejects.toMatchObject({
        status: 401,
        response: { code: 'USER_INACTIVE' },
      });
      const req = context.switchToHttp().getRequest() as any;
      expect(req.user).toBeUndefined();
    });

    it('should handle user with no tenant_users', async () => {
      jwtService.verifyBearer.mockResolvedValue({
        userId: 'user-1',
        tenantId: 'tenant-1',
        mfaVerifiedAt: null,
      });

      prismaService.user.findFirst.mockResolvedValue({
        status: 'active',
        tenant_users: [],
        team_members: [],
      });

      const context = createMockContext({
        headers: { authorization: 'Bearer jwt-token' },
      });

      // No active membership is refused (ALY-192 BR-02)
      await expect(guard.canActivate(context)).rejects.toMatchObject({
        status: 401,
        message: 'You are no longer a member of this organization. Ask an admin of it to invite you again.',
      });
      const req = context.switchToHttp().getRequest() as any;
      expect(req.user).toBeUndefined();
    });

    it('should cache user context after loading from DB', async () => {
      jwtService.verifyBearer.mockResolvedValue({
        userId: 'user-cache-test',
        tenantId: 'tenant-1',
        mfaVerifiedAt: null,
      });

      prismaService.user.findFirst.mockResolvedValue({
        status: 'active',
        tenant_users: [{ status: 'active', tenant: { id: 'tenant-1', status: 'active', mfa_required: false } }],
        team_members: [
          { team_id: 'team-1', team: { tenant_id: 'tenant-1' } },
        ],
      });

      const context = createMockContext({
        headers: { authorization: 'Bearer jwt-token' },
      });

      await guard.canActivate(context);

      // Verify cache was set
      const cached = userContextCache.getUserContext('user-cache-test');
      expect(cached).not.toBeNull();
      expect(cached?.tenantId).toBe('tenant-1');
    });

    it('should not cache when tenantId is missing', async () => {
      jwtService.verifyBearer.mockResolvedValue({
        userId: 'user-no-tenant',
        tenantId: 'tenant-1',
        mfaVerifiedAt: null,
      });

      prismaService.user.findFirst.mockResolvedValue({
        status: 'active',
        tenant_users: [],
        team_members: [],
      });

      const context = createMockContext({
        headers: { authorization: 'Bearer jwt-token' },
      });

      await expect(guard.canActivate(context)).rejects.toMatchObject({ status: 401 });

      const cached = userContextCache.getUserContext('user-no-tenant');
      expect(cached).toBeNull();
    });
  });

  describe('?token= fallback carries API access tokens only (ALY-192 BR-05, AC-27)', () => {
    const contextRow = {
      status: 'active',
      tenant_users: [{ status: 'active', tenant: { id: 'tenant-1', status: 'active', mfa_required: false } }],
      team_members: [{ team_id: 'team-1', team: { tenant_id: 'tenant-1' } }],
    };

    beforeEach(() => {
      prismaService.user.findFirst.mockResolvedValue(contextRow);
    });

    beforeEach(() => allowQueryTokenOn(streamHandler));

    it('sends a query token straight to the access-token verifier, never to PAT or execution-token resolution', async () => {
      patService.resolveBearer.mockResolvedValue({ ownerId: 'owner-1', tenantId: 'tenant-1', teamIds: ['team-1'] });
      jwtService.verifyBearer.mockRejectedValue(new TokenNotAcceptedException('token_type'));

      await expect(guard.canActivate(createMockContext({ query: { token: 'pat_abc123' }, method: 'GET', handler: streamHandler }))).rejects.toMatchObject({
        status: 401,
        response: { code: 'TOKEN_NOT_ACCEPTED' },
      });
      expect(patService.resolveBearer).not.toHaveBeenCalled();
      expect(jwtService.verifySkillDistributionExecutionBearer).not.toHaveBeenCalled();
      expect(jwtService.verifyBearer).toHaveBeenCalledWith('Bearer pat_abc123');
    });

    it('ignores a non-string query token', async () => {
      patService.resolveBearer.mockResolvedValue(null);
      jwtService.verifyBearer.mockRejectedValue(new UnauthorizedException('Missing Authorization header'));

      await expect(guard.canActivate(createMockContext({ query: { token: ['a', 'b'] }, method: 'GET', handler: streamHandler }))).rejects.toMatchObject({ status: 401 });
      expect(patService.resolveBearer).toHaveBeenCalledWith(undefined);
      expect(jwtService.verifyBearer).toHaveBeenCalledWith(undefined);
    });

    it('uses the Authorization header when both are present, with PAT resolution as before', async () => {
      patService.resolveBearer.mockResolvedValue({ ownerId: 'owner-1', tenantId: 'tenant-1', teamIds: ['team-1'] });
      const context = createMockContext({ headers: { authorization: 'Bearer pat_header' }, query: { token: 'query-token' } });

      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(patService.resolveBearer).toHaveBeenCalledWith('Bearer pat_header');
      expect((context.switchToHttp().getRequest() as any).user.isPat).toBe(true);
    });

    it('authenticates from the query on the stream handler when no header is present', async () => {
      patService.resolveBearer.mockResolvedValue(null);
      jwtService.verifyBearer.mockResolvedValue({ userId: 'user-1', tenantId: 'tenant-1', mfaVerifiedAt: null });
      const context = createMockContext({ query: { token: 'sse-jwt' }, method: 'GET', handler: streamHandler });

      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(jwtService.verifyBearer).toHaveBeenCalledWith('Bearer sse-jwt');
    });

    it('uses the header, not the query, on the stream handler when both are present', async () => {
      patService.resolveBearer.mockResolvedValue(null);
      jwtService.verifyBearer.mockResolvedValue({ userId: 'user-1', tenantId: 'tenant-1', mfaVerifiedAt: null });
      const context = createMockContext({
        headers: { authorization: 'Bearer header-jwt' },
        query: { token: 'query-jwt' },
        method: 'GET',
        handler: streamHandler,
      });

      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(jwtService.verifyBearer).toHaveBeenCalledWith('Bearer header-jwt');
      expect(jwtService.verifyBearer).not.toHaveBeenCalledWith('Bearer query-jwt');
    });

    describe.each([
      ['GET /api/events/poll', 'GET', '/api/events/poll', {}],
      ['GET /api/projects', 'GET', '/api/projects', {}],
      ['POST /api/projects', 'POST', '/api/projects', {}],
      ['the stream with a trailing slash', 'GET', '/api/events/stream/', {}],
      ['the stream with a case change', 'GET', '/api/Events/Stream', {}],
      ['HEAD on the stream path', 'HEAD', '/api/events/stream', { stream: true }],
      ['OPTIONS on the stream path', 'OPTIONS', '/api/events/stream', { stream: true }],
    ])('refuses ?token= on %s', (_label, method, originalUrl, opts: { stream?: boolean }) => {
      it('answers 401 and never authenticates from the query', async () => {
        patService.resolveBearer.mockResolvedValue(null);
        jwtService.verifyBearer.mockRejectedValue(new UnauthorizedException('Missing Authorization header'));
        const context = createMockContext({
          query: { token: 'query-jwt' },
          method,
          originalUrl: `${originalUrl}?token=query-jwt`,
          handler: opts.stream ? streamHandler : {},
        });

        await expect(guard.canActivate(context)).rejects.toMatchObject({ status: 401 });
        expect(jwtService.verifyBearer).not.toHaveBeenCalledWith('Bearer query-jwt');
        expect((context.switchToHttp().getRequest() as any).user).toBeUndefined();
      });
    });

    it('passes TOKEN_NOT_ACCEPTED through unchanged and logs auth.rejected with its reason and the route without the query', async () => {
      const warnSpy = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
      try {
        patService.resolveBearer.mockResolvedValue(null);
        jwtService.verifyBearer.mockRejectedValue(new TokenNotAcceptedException('issuer'));
        const context = createMockContext({ query: { token: 'secret-query-token' }, method: 'GET', originalUrl: '/api/events/stream?token=secret-query-token', handler: streamHandler });

        const error = await guard.canActivate(context).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(TokenNotAcceptedException);
        expect(warnSpy).toHaveBeenCalledWith('auth.rejected', {
          service: 'AuthGuard',
          method: 'canActivate',
          data: { event: 'auth.rejected', reason: 'issuer', principal: 'jwt', route: 'GET /api/events/stream' },
        });
        expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('secret-query-token');
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe('MFA assurance (ALY-192 BR-06, AC-15)', () => {
    beforeEach(() => {
      patService.resolveBearer.mockResolvedValue(null);
      prismaService.user.findFirst.mockResolvedValue({
        status: 'active',
        tenant_users: [{ status: 'active', tenant: { id: 'tenant-1', status: 'active', mfa_required: true } }],
        team_members: [{ team_id: 'team-1', team: { tenant_id: 'tenant-1' } }],
      });
      supabaseService.listMfaFactors.mockResolvedValue({ factors: [{ factor_type: 'totp', status: 'verified' }] });
    });

    it.each<[string, unknown]>([
      ['absent', null],
      ['unparseable', 'not-a-date'],
      ['more than 60 s in the future', new Date(Date.now() + 120_000).toISOString()],
    ])('answers 401 MFA_VERIFICATION_REQUIRED for an enrolled user whose mfaVerifiedAt is %s', async (_label, mfaVerifiedAt) => {
      jwtService.verifyBearer.mockResolvedValue({ userId: 'user-1', tenantId: 'tenant-1', mfaVerifiedAt });

      await expect(guard.canActivate(createMockContext({ headers: { authorization: 'Bearer jwt-token' } }))).rejects.toMatchObject({
        status: 401,
        response: { code: 'MFA_VERIFICATION_REQUIRED', message: 'Sign in again and complete MFA.' },
      });
    });

    it('applies the check on a cached context without a factor lookup', async () => {
      userContextCache.setUserContext('user-1', {
        userId: 'user-1', tenantId: 'tenant-1', teamIds: ['team-1'], tenantMfaRequired: true, hasMfaEnrolled: true, anyTenantMfaRequired: true,
      });
      jwtService.verifyBearer.mockResolvedValue({ userId: 'user-1', tenantId: 'tenant-1', mfaVerifiedAt: undefined });

      await expect(guard.canActivate(createMockContext({ headers: { authorization: 'Bearer jwt-token' } }))).rejects.toMatchObject({
        response: { code: 'MFA_VERIFICATION_REQUIRED' },
      });
      // One status read (ALY-192 D-04), no loader and no factor lookup
      expect(prismaService.user.findFirst).toHaveBeenCalledTimes(1);
      expect(prismaService.user.findFirst.mock.calls[0][0].select.tenant_users.where).toEqual({ tenant_id: 'tenant-1', status: 'active' });
      expect(supabaseService.listMfaFactors).not.toHaveBeenCalled();
    });

    it('logs mfa_lookup_failed with the user id only when the factor lookup fails', async () => {
      const warnSpy = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
      try {
        jwtService.verifyBearer.mockResolvedValue({ userId: 'user-1', tenantId: 'tenant-1', mfaVerifiedAt: null });
        supabaseService.listMfaFactors.mockRejectedValue(new Error('Supabase error with upstream detail'));

        await expect(guard.canActivate(createMockContext({ headers: { authorization: 'Bearer jwt-token' } }))).rejects.toMatchObject({ status: 503 });
        expect(warnSpy).toHaveBeenCalledWith('mfa_lookup_failed', {
          service: 'AuthGuard',
          method: 'loadUserContext',
          user: { id: 'user-1' },
          data: { event: 'mfa_lookup_failed' },
        });
        expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('upstream detail');
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe('a passkey in place of the authenticator app (ALY-404 BR-04, AC-04, AC-17, NFR-02)', () => {
    const PROVEN = new Date().toISOString();
    const row = (requires: boolean, otherRequires = false) => ({
      status: 'active',
      tenant_users: [
        { status: 'active', tenant: { id: 'tenant-1', status: 'active', mfa_required: requires } },
        { status: 'active', tenant: { id: 'tenant-2', status: 'active', mfa_required: otherRequires } },
      ],
      team_members: [{ team_id: 'team-1', team: { tenant_id: 'tenant-1' } }],
    });
    class SudoFixtureController {
      @RequireSudo() act() {}
    }
    let restore: () => void;
    beforeEach(() => {
      restore = turnPasskeysOn();
      patService.resolveBearer.mockResolvedValue(null);
      prismaService.user.findFirst.mockResolvedValue(row(true));
      supabaseService.listMfaFactors.mockResolvedValue({ factors: [] });
    });
    afterEach(() => restore());
    const ask = (mfaVerifiedAt?: string, handler: object = {}) => {
      jwtService.verifyBearer.mockResolvedValue({ userId: 'user-1', tenantId: 'tenant-1', mfaVerifiedAt });
      return guard.canActivate(createMockContext({ headers: { authorization: 'Bearer jwt-token' }, handler }));
    };

    it('a proven session goes on without the provider, and the next request reads no passkey again', async () => {
      passkeys.add({ user_id: 'user-1' });
      supabaseService.listMfaFactors.mockRejectedValue(new Error('provider down'));
      await expect(ask(PROVEN)).resolves.toBe(true);
      await expect(ask(PROVEN)).resolves.toBe(true);
      expect(supabaseService.listMfaFactors).not.toHaveBeenCalled();
      expect(passkeys.reads).toBe(1);
    });

    it('a session without the proof signs in again, and is not sent to a set-up', async () => {
      passkeys.add({ user_id: 'user-1' });
      await expect(ask()).rejects.toMatchObject({ status: 401, response: { code: 'MFA_VERIFICATION_REQUIRED' } });
    });

    it('without a passkey of this host the authenticator app decides as before', async () => {
      passkeys.add({ user_id: 'user-1', rp_id: 'beta.example.test' });
      await expect(ask(PROVEN)).rejects.toMatchObject({ status: 401, response: { code: 'MFA_ENROLLMENT_REQUIRED' } });
      supabaseService.listMfaFactors.mockResolvedValue({ factors: [{ factor_type: 'totp', status: 'verified' }] });
      userContextCache.clearAllUserContext();
      await expect(ask(PROVEN)).resolves.toBe(true);
    });

    it('passkeys that cannot be read are a 503, also for a proven session', async () => {
      jest.spyOn(LoggerService, 'logError').mockImplementation(() => undefined);
      passkeys.isDown = true;
      await expect(ask(PROVEN)).rejects.toMatchObject({ status: 503 });
    });

    it('an organization that does not require two steps costs no read', async () => {
      prismaService.user.findFirst.mockResolvedValue(row(false));
      passkeys.add({ user_id: 'user-1' });
      await expect(ask()).resolves.toBe(true);
      expect(passkeys.reads).toBe(0);
    });

    it('without the setting a passkey counts for nothing and is not read', async () => {
      restore();
      passkeys.add({ user_id: 'user-1' });
      await expect(ask(PROVEN)).rejects.toMatchObject({ response: { code: 'MFA_ENROLLMENT_REQUIRED' } });
      expect(passkeys.reads).toBe(0);
    });

    it('a sensitive action: a passkey alone asks for nothing, an organization that requires two steps asks for a proof of the last 2 hours', async () => {
      const sudo = SudoFixtureController.prototype.act;
      passkeys.add({ user_id: 'user-1' });
      prismaService.user.findFirst.mockResolvedValue(row(false));
      await expect(ask(undefined, sudo)).resolves.toBe(true);

      userContextCache.clearAllUserContext();
      prismaService.user.findFirst.mockResolvedValue(row(false, true));
      await expect(ask(undefined, sudo)).rejects.toMatchObject({ status: 403, response: { code: 'SUDO_REQUIRED' } });
      await expect(ask(new Date(Date.now() - 3 * 3_600_000).toISOString(), sudo)).rejects.toMatchObject({ response: { code: 'SUDO_REQUIRED' } });
      await expect(ask(PROVEN, sudo)).resolves.toBe(true);
    });
  });

  describe('hook credential branch (ALY-193.4: BR-04, AC-07, AC-08, AC-09, D-10, NFR-02)', () => {
    const HOOK_TOKEN = `alyh_${'A'.repeat(43)}`;
    const principal = {
      credentialId: 'cred-1',
      userId: 'hook-user',
      tenantId: 'hook-tenant',
      grantId: 'grant-1',
      clientId: 'client-1',
      scopes: ['memories:preferences:read', 'agent_runs:write'],
      expiresAt: new Date('2026-11-21T12:00:00.000Z'),
      absoluteExpiresAt: new Date('2027-01-20T12:00:00.000Z'),
    };

    class SudoProbe {
      @RequireSudo()
      remove() {
        return undefined;
      }
    }

    let warnSpy: jest.SpyInstance;
    let getSpy: jest.SpyInstance;
    let setSpy: jest.SpyInstance;

    beforeEach(() => {
      warnSpy = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
      getSpy = jest.spyOn(userContextCache, 'getUserContext');
      setSpy = jest.spyOn(userContextCache, 'setUserContext');
    });

    afterEach(() => {
      warnSpy.mockRestore();
      getSpy.mockRestore();
      setSpy.mockRestore();
    });

    function hookContext(req: Record<string, unknown>, handler: object = {}): ExecutionContext {
      const request = { headers: {}, rawHeaders: [], query: {}, method: 'GET', originalUrl: '/api/memories/preferences', ...req };
      return {
        switchToHttp: () => ({ getRequest: () => request }),
        getHandler: () => handler,
        getClass: () => AuthGuard,
      } as unknown as ExecutionContext;
    }

    const expectNoOtherPath = () => {
      expect(patService.resolveBearer).not.toHaveBeenCalled();
      expect(jwtService.verifyBearer).not.toHaveBeenCalled();
      expect(jwtService.verifySkillDistributionExecutionBearer).not.toHaveBeenCalled();
      expect(prismaService.user.findFirst).not.toHaveBeenCalled();
      expect(supabaseService.listMfaFactors).not.toHaveBeenCalled();
      expect(getSpy).not.toHaveBeenCalled();
      expect(setSpy).not.toHaveBeenCalled();
    };

    const hookRejections = () => warnSpy.mock.calls.filter(([message]) => message === 'hook_credential.rejected');

    it('throws the refusal recorded by HookCredentialGuard and logs hook_credential.rejected without secrets', async () => {
      const error = membershipInactive();
      const authorization = `Bearer ${HOOK_TOKEN}`;
      const context = hookContext({
        headers: { authorization },
        rawHeaders: ['Authorization', authorization],
        ip: '203.0.113.7',
        hookRefusal: { error, reason: 'membership_inactive', credentialId: 'cred-1' },
      });

      await expect(guard.canActivate(context)).rejects.toBe(error);

      expect(hookRejections()).toHaveLength(1);
      const [, payload] = hookRejections()[0];
      expect(payload).toEqual({
        service: 'AuthGuard',
        method: 'canActivate',
        data: { event: 'hook_credential.rejected', reason: 'membership_inactive', credentialId: 'cred-1', route: 'GET /api/memories/preferences' },
      });
      const logged = JSON.stringify(warnSpy.mock.calls);
      expect(logged).not.toContain(HOOK_TOKEN);
      expect(logged).not.toContain('203.0.113.7');
      expectNoOtherPath();
    });

    it.each(['invalid', 'expired', 'revoked', 'scope', 'user_inactive', 'membership_inactive', 'tenant_inactive'])(
      'logs reason %s once, with the credential id only when known',
      async (reason) => {
        const known = reason !== 'invalid';
        const error = reason === 'scope' ? hookRouteForbidden() : hookCredentialInvalid();
        const context = hookContext({
          headers: { authorization: `Bearer ${HOOK_TOKEN}` },
          hookRefusal: { error, reason, ...(known && { credentialId: 'cred-9' }) },
        });

        await expect(guard.canActivate(context)).rejects.toBe(error);

        expect(hookRejections()).toHaveLength(1);
        const data = (hookRejections()[0][1] as { data: Record<string, unknown> }).data;
        expect(data.reason).toBe(reason);
        expect('credentialId' in data).toBe(known);
        expectNoOtherPath();
      },
    );

    it('returns early on a hook principal: req.user from the principal, never PAT, JWT, identity loader, Supabase or cache', async () => {
      const context = hookContext({ headers: { authorization: `Bearer ${HOOK_TOKEN}`, 'x-team-id': 'team-1' }, hookPrincipal: principal });

      await expect(guard.canActivate(context)).resolves.toBe(true);

      expect((context.switchToHttp().getRequest() as { user: unknown }).user).toEqual({
        userId: 'hook-user',
        tenantId: 'hook-tenant',
        teamId: undefined,
        teamIds: [],
        hookCredentialId: 'cred-1',
        scopes: ['memories:preferences:read', 'agent_runs:write'],
        isHookCredential: true,
        principal: 'hook',
      });
      expectNoOtherPath();
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it.each([
      ['in the parsed header', { authorization: `Bearer ${HOOK_TOKEN}` }, [] as string[]],
      ['with two spaces', { authorization: `Bearer  ${HOOK_TOKEN}` }, [] as string[]],
      ['in a second raw header', { authorization: 'Bearer header.payload.sig' }, ['Authorization', 'Bearer header.payload.sig', 'Authorization', `bearer ${HOOK_TOKEN}`]],
    ])('answers 401 HOOK_CREDENTIAL_INVALID to an alyh_ bearer %s with neither principal nor refusal', async (_label, headers, rawHeaders) => {
      const context = hookContext({ headers, rawHeaders });

      const error = await guard.canActivate(context).then(() => undefined, (e: unknown) => e);

      expect((error as UnauthorizedException).getStatus()).toBe(401);
      expect((error as UnauthorizedException).getResponse()).toMatchObject({ code: 'HOOK_CREDENTIAL_INVALID' });
      expectNoOtherPath();
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('sends an alyh_ value carried only in ?token= to the JWT path (401 TOKEN_NOT_ACCEPTED), never to PAT', async () => {
      jwtService.verifyBearer.mockRejectedValue(new TokenNotAcceptedException('token_type'));
      allowQueryTokenOn(streamHandler);
      const context = hookContext({ query: { token: HOOK_TOKEN } }, streamHandler);

      const error = await guard.canActivate(context).then(() => undefined, (e: unknown) => e);

      expect((error as UnauthorizedException).getResponse()).toMatchObject({ code: 'TOKEN_NOT_ACCEPTED' });
      expect(jwtService.verifyBearer).toHaveBeenCalledWith(`Bearer ${HOOK_TOKEN}`);
      expect(patService.resolveBearer).not.toHaveBeenCalled();
    });

    it('refuses a hook principal on a @RequireSudo handler with 403 HOOK_CREDENTIAL_ROUTE_FORBIDDEN (AC-08)', async () => {
      const context = hookContext({ headers: { authorization: `Bearer ${HOOK_TOKEN}` }, hookPrincipal: principal }, SudoProbe.prototype.remove);

      const error = await guard.canActivate(context).then(() => undefined, (e: unknown) => e);

      expect((error as ForbiddenException).getStatus()).toBe(403);
      expect((error as ForbiddenException).getResponse()).toEqual({
        code: 'HOOK_CREDENTIAL_ROUTE_FORBIDDEN',
        message: 'This credential cannot call this route.',
      });
      const rejection = warnSpy.mock.calls.find(([message]) => message === 'auth.rejected');
      expect(rejection?.[1]).toMatchObject({ data: { reason: 'sudo_hook_forbidden', principal: 'hook' } });
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(HOOK_TOKEN);
      expectNoOtherPath();
    });
  });

  describe('device routes refuse a skill-distribution execution token (ALY-193.6 AC-16, D-22)', () => {
    const executionClaims = {
      typ: 'skill_distribution_execution' as const,
      actor: 'actor-1', skillId: 'skill-1', distributionId: 'distribution-1', releaseId: 'release-1',
      runtime: 'pi', target: 'workspace:/repo', expectedHash: 'a'.repeat(64), exp: 1_800_000_000,
    };

    it.each(['list', 'revoke'] as const)('answers 401 on HookCredentialsController.%s from its real metadata, before the handler', async (name) => {
      jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
      jwtService.verifySkillDistributionExecutionBearer.mockResolvedValue(executionClaims);
      patService.resolveBearer.mockResolvedValue(null);
      const realReflectorGuard = new AuthGuard(
        jwtService as unknown as JwtService,
        patService as unknown as PatService,
        prismaService as unknown as PrismaService,
        supabaseService as unknown as SupabaseService,
        new Reflector(),
      );
      const req = { headers: { authorization: 'Bearer execution-token' }, query: {}, method: name === 'list' ? 'GET' : 'DELETE' } as Record<string, unknown>;
      const context = {
        switchToHttp: () => ({ getRequest: () => req }),
        getHandler: () => HookCredentialsController.prototype[name],
        getClass: () => HookCredentialsController,
      } as unknown as ExecutionContext;

      await expect(realReflectorGuard.canActivate(context)).rejects.toThrow(UnauthorizedException);
      expect(req.user).toBeUndefined();
      expect(jwtService.verifyBearer).not.toHaveBeenCalled();
    });
  });

  describe('TEAM_HEADER_SCOPE: foreign X-Team-Id on header-class routes (ALY-222.4 AC-01..AC-04, AC-08)', () => {
    const FOREIGN = 'foreign-team-id-123';
    let warnSpy: jest.SpyInstance;
    const saved: Record<string, string | undefined> = {};

    function setEnv(scope?: string, mode?: string) {
      for (const [k, v] of [['TEAM_HEADER_SCOPE', scope], ['TEAM_HEADER_MODE', mode]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    beforeEach(() => {
      saved.scope = process.env.TEAM_HEADER_SCOPE;
      saved.mode = process.env.TEAM_HEADER_MODE;
      warnSpy = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
      prismaService.team.findMany.mockResolvedValue([
        { id: 'team-1', name: 'Alpha' },
        { id: 'team-2', name: 'Beta' },
      ]);
    });

    afterEach(() => {
      warnSpy.mockRestore();
      setEnv(saved.scope, saved.mode);
    });

    const rejected = () => warnSpy.mock.calls.filter(([m]) => m === 'x_team_id.rejected');

    function usePat(teamIds: string[]) {
      patService.resolveBearer.mockResolvedValue({ ownerId: 'owner-1', tenantId: 'tenant-1', teamIds });
    }
    function useJwt(teamIds: string[]) {
      jwtService.verifyBearer.mockResolvedValue({ userId: 'user-1', tenantId: 'tenant-1', mfaVerifiedAt: null });
      prismaService.user.findFirst.mockResolvedValue({
        status: 'active',
        tenant_users: [{ status: 'active', tenant: { id: 'tenant-1', status: 'active', mfa_required: false } }],
        team_members: teamIds.map((id) => ({ team_id: id, team: { tenant_id: 'tenant-1' } })),
      });
    }
    const skillsCtx = (headers: Record<string, string>) =>
      createMockContext({
        headers: { authorization: 'Bearer tok', ...headers },
        method: 'GET',
        originalUrl: '/api/skills/export/merged',
        controller: SkillsFixtureController,
        handler: SkillsFixtureController.prototype.merged,
      });

    async function expectRejectedBody(ctx: ExecutionContext, teams: Array<{ id: string; name: string }>, fix: string) {
      let error: any;
      try {
        await guard.canActivate(ctx);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(ForbiddenException);
      expect(error.getStatus()).toBe(403);
      const body = error.getResponse();
      expect(body).toEqual({
        statusCode: 403,
        code: 'TEAM_HEADER_REJECTED',
        message: expect.any(String),
        teams,
        how_to_fix: fix,
      });
      expect(JSON.stringify(body)).not.toContain(FOREIGN);
      return body;
    }

    it.each(['pat', 'jwt'])('scope=all + enforce: %s foreign header is a 403 with the D-03 body and no echo (AC-01)', async (kind) => {
      setEnv('all', 'enforce');
      if (kind === 'pat') usePat(['team-1', 'team-2']);
      else useJwt(['team-1', 'team-2']);
      const ctx = skillsCtx({ 'x-team-id': FOREIGN });

      const body = await expectRejectedBody(
        ctx,
        [{ id: 'team-1', name: 'Alpha' }, { id: 'team-2', name: 'Beta' }],
        'choose_team',
      );

      expect(body.message).toBe(
        'The X-Team-Id header does not name one of your teams. Remove it or choose one of: Alpha, Beta.',
      );
      expect(prismaService.team.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['team-1', 'team-2'] } },
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      });
      expect((ctx.switchToHttp().getRequest() as any).user?.teamId).toBeUndefined();
      expect((ctx.switchToHttp().getRequest() as any).rejectedTeamId).toBeUndefined();
    });

    it.each(['pat', 'jwt'])('%s: a failing team lookup still answers the 403 D-03 shape with no Prisma text', async (kind) => {
      setEnv('all', 'enforce');
      if (kind === 'pat') usePat(['team-1', 'team-2']);
      else useJwt(['team-1', 'team-2']);
      prismaService.team.findMany.mockRejectedValue(new Error('prisma boom connection string secret'));

      const body = await expectRejectedBody(skillsCtx({ 'x-team-id': FOREIGN }), [], 'choose_team');

      expect(body.message).toBe('The X-Team-Id header does not name one of your teams. Remove it.');
      expect(JSON.stringify(body)).not.toContain('boom');
    });

    describe('array-valued ?teamId on the stream', () => {
      const arrCtx = () =>
        createMockContext({
          headers: { authorization: 'Bearer tok' },
          query: { teamId: ['team-1', 'team-2'] },
          method: 'GET',
          originalUrl: '/api/events/stream?teamId=team-1&teamId=team-2',
          controller: EventsFixtureController,
          handler: EventsFixtureController.prototype.stream,
        });

      it('enforce: 403', async () => {
        setEnv('all', 'enforce');
        useJwt(['team-1', 'team-2']);
        await expect(guard.canActivate(arrCtx())).rejects.toMatchObject({ status: 403 });
      });

      it('warn: ignored and logged', async () => {
        setEnv('all', 'warn');
        useJwt(['team-1', 'team-2']);
        const ctx = arrCtx();
        await expect(guard.canActivate(ctx)).resolves.toBe(true);
        expect((ctx.switchToHttp().getRequest() as any).user.teamId).toBeUndefined();
        expect(rejected()).toHaveLength(1);
        expect(rejected()[0][1]).toMatchObject({ data: { class: 'header', mode: 'warn', scope: 'all' } });
      });
    });

    it('zero-team caller gets how_to_fix remove_header and the short message', async () => {
      setEnv('all', 'enforce');
      usePat([]);
      const body = await expectRejectedBody(skillsCtx({ 'x-team-id': FOREIGN }), [], 'remove_header');
      expect(body.message).toBe('The X-Team-Id header does not name one of your teams. Remove it.');
    });

    it.each(['pat', 'jwt'])('scope=all + warn: %s foreign header is ignored and logged with class, mode and scope (AC-02)', async (kind) => {
      setEnv('all', 'warn');
      if (kind === 'pat') usePat(['team-1', 'team-2']);
      else useJwt(['team-1', 'team-2']);
      const ctx = skillsCtx({ 'x-team-id': FOREIGN });

      await expect(guard.canActivate(ctx)).resolves.toBe(true);

      expect((ctx.switchToHttp().getRequest() as any).user.teamId).toBeUndefined();
      expect((ctx.switchToHttp().getRequest() as any).rejectedTeamId).toBeUndefined();
      expect(rejected()).toHaveLength(1);
      expect(rejected()[0][1]).toMatchObject({
        user: { id: kind === 'pat' ? 'owner-1' : 'user-1' },
        data: {
          event: 'x_team_id.rejected',
          route: 'GET /api/skills/export/merged',
          auth: kind,
          class: 'header',
          mode: 'warn',
          scope: 'all',
        },
      });
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(FOREIGN);
      expect(prismaService.team.findMany).not.toHaveBeenCalled();
    });

    it('scope=memories: the same foreign header on the same route passes, even in enforce', async () => {
      setEnv('memories', 'enforce');
      usePat(['team-1', 'team-2']);
      const ctx = skillsCtx({ 'x-team-id': FOREIGN });

      await expect(guard.canActivate(ctx)).resolves.toBe(true);

      expect((ctx.switchToHttp().getRequest() as any).user.teamId).toBeUndefined();
      expect(rejected()).toHaveLength(1);
      expect(rejected()[0][1].data).toEqual({ event: 'x_team_id.rejected', route: 'GET /api/skills/export/merged', auth: 'pat' });
      expect(prismaService.team.findMany).not.toHaveBeenCalled();
    });

    it('member team passes and is selected, with no log and no DB call (AC-03)', async () => {
      setEnv('all', 'enforce');
      useJwt(['team-1', 'team-2']);
      const ctx = skillsCtx({ 'x-team-id': 'team-2' });

      await expect(guard.canActivate(ctx)).resolves.toBe(true);

      expect((ctx.switchToHttp().getRequest() as any).user.teamId).toBe('team-2');
      expect(rejected()).toHaveLength(0);
      expect(prismaService.team.findMany).not.toHaveBeenCalled();
    });

    it('absent header passes for a multi-team user on GET /api/skills/export/merged (AC-10 guard level)', async () => {
      setEnv('all', 'enforce');
      useJwt(['team-1', 'team-2']);
      const ctx = skillsCtx({});

      await expect(guard.canActivate(ctx)).resolves.toBe(true);

      expect((ctx.switchToHttp().getRequest() as any).user.teamId).toBeUndefined();
      expect(rejected()).toHaveLength(0);
      expect(prismaService.team.findMany).not.toHaveBeenCalled();
    });

    it('ignores-header route (projects) with a foreign header passes under scope=all + enforce (AC-03)', async () => {
      setEnv('all', 'enforce');
      usePat(['team-1']);
      const ctx = createMockContext({
        headers: { authorization: 'Bearer tok', 'x-team-id': FOREIGN },
        method: 'GET',
        originalUrl: '/api/projects',
        controller: ProjectsFixtureController,
        handler: ProjectsFixtureController.prototype.list,
      });

      await expect(guard.canActivate(ctx)).resolves.toBe(true);

      expect((ctx.switchToHttp().getRequest() as any).user.teamId).toBe('team-1');
      expect(rejected()).toHaveLength(1);
      expect(rejected()[0][1].data).toEqual({ event: 'x_team_id.rejected', route: 'GET /api/projects', auth: 'pat' });
    });

    it('a context without registered route metadata is ignores-header: never a new 403', async () => {
      setEnv('all', 'enforce');
      usePat(['team-1']);
      const ctx = createMockContext({
        headers: { authorization: 'Bearer tok', 'x-team-id': FOREIGN },
        method: 'GET',
        originalUrl: '/api/skills/export/merged',
      });

      await expect(guard.canActivate(ctx)).resolves.toBe(true);
    });

    it.each(['all', undefined])('memory route behavior is unchanged under scope=%s (AC-04)', async (scope) => {
      setEnv(scope, 'enforce');
      useJwt(['team-1']);
      const ctx = createMockContext({
        headers: { authorization: 'Bearer tok', 'x-team-id': FOREIGN },
        method: 'POST',
        originalUrl: '/api/memories/save',
        controller: MemoriesFixtureController,
        handler: MemoriesFixtureController.prototype.save,
      });

      await expect(guard.canActivate(ctx)).rejects.toMatchObject({ status: 403, message: 'memories.team_header_rejected' });
      expect((ctx.switchToHttp().getRequest() as any).rejectedTeamId).toBe(FOREIGN);
      expect(prismaService.team.findMany).not.toHaveBeenCalled();
    });

    it('api-catalog: only the header is validated; a foreign ?teamId stays a business filter (BR-04)', async () => {
      setEnv('all', 'enforce');
      useJwt(['team-1', 'team-2']);
      const ctx = createMockContext({
        headers: { authorization: 'Bearer tok' },
        query: { teamId: FOREIGN },
        method: 'GET',
        originalUrl: `/api/api-catalog?teamId=${FOREIGN}`,
        controller: CatalogFixtureController,
        handler: CatalogFixtureController.prototype.list,
      });

      await expect(guard.canActivate(ctx)).resolves.toBe(true);

      expect((ctx.switchToHttp().getRequest() as any).user.teamId).toBeUndefined();
      expect(rejected()).toHaveLength(1);
      expect(rejected()[0][1].data).toEqual({ event: 'x_team_id.rejected', route: 'GET /api/api-catalog', auth: 'jwt' });
    });

    describe('GET /api/events/stream validates ?teamId only (AC-08)', () => {
      const streamCtx = (query: Record<string, unknown>, headers: Record<string, string> = {}) =>
        createMockContext({
          headers: { authorization: 'Bearer tok', ...headers },
          query,
          method: 'GET',
          originalUrl: '/api/events/stream',
          controller: EventsFixtureController,
          handler: EventsFixtureController.prototype.stream,
        });

      it('accepts a member ?teamId', async () => {
        setEnv('all', 'enforce');
        useJwt(['team-1', 'team-2']);
        const ctx = streamCtx({ teamId: 'team-2' });

        await expect(guard.canActivate(ctx)).resolves.toBe(true);
        expect((ctx.switchToHttp().getRequest() as any).user.teamId).toBe('team-2');
      });

      it('enforce: a foreign ?teamId is a 403 even when the header is a member team', async () => {
        setEnv('all', 'enforce');
        useJwt(['team-1', 'team-2']);

        await expectRejectedBody(
          streamCtx({ teamId: FOREIGN }, { 'x-team-id': 'team-1' }),
          [{ id: 'team-1', name: 'Alpha' }, { id: 'team-2', name: 'Beta' }],
          'choose_team',
        );
      });

      it('warn: a foreign ?teamId is ignored and logged with class, mode and scope', async () => {
        setEnv('all', 'warn');
        useJwt(['team-1', 'team-2']);

        await expect(guard.canActivate(streamCtx({ teamId: FOREIGN }))).resolves.toBe(true);
        expect(rejected()).toHaveLength(1);
        expect(rejected()[0][1]).toMatchObject({
          data: { route: 'GET /api/events/stream', class: 'header', mode: 'warn', scope: 'all' },
        });
      });

      it('a foreign X-Team-Id header is not validated here (kept as today)', async () => {
        setEnv('all', 'enforce');
        useJwt(['team-1', 'team-2']);

        await expect(guard.canActivate(streamCtx({}, { 'x-team-id': FOREIGN }))).resolves.toBe(true);
        expect(rejected()).toHaveLength(1);
        expect(rejected()[0][1].data).toEqual({ event: 'x_team_id.rejected', route: 'GET /api/events/stream', auth: 'jwt' });
      });
    });
  });

  describe('a write that names a deleted team of the caller (ALY-361 BR-07, AC-12, D-07)', () => {
    const DELETED = 'deleted-team-id';
    const saved: Record<string, string | undefined> = {};
    let warnSpy: jest.SpyInstance;

    function setEnv(name: 'TEAM_HEADER_SCOPE' | 'TEAM_HEADER_MODE', value?: string) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }

    beforeEach(() => {
      saved.scope = process.env.TEAM_HEADER_SCOPE;
      saved.mode = process.env.TEAM_HEADER_MODE;
      setEnv('TEAM_HEADER_SCOPE');
      setEnv('TEAM_HEADER_MODE', 'warn');
      warnSpy = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
      prismaService.team.findFirst.mockResolvedValue({ id: DELETED });
      patService.resolveBearer.mockResolvedValue({ ownerId: 'user-1', tenantId: 'tenant-1', teamIds: ['team-1'] });
    });

    afterEach(() => {
      warnSpy.mockRestore();
      setEnv('TEAM_HEADER_SCOPE', saved.scope);
      setEnv('TEAM_HEADER_MODE', saved.mode);
    });

    type Route = [label: string, controller: Function, handler: string, url: string];
    const SAVE: Route = ['POST memories/save', MemoriesFixtureController, 'save', '/api/memories/save'];
    const PROJECT: Route = ['POST projects', ProjectsFixtureController, 'create', '/api/projects'];

    const ctxOf = ([label, controller, handler, originalUrl]: Route, more: { headers?: Record<string, string>; query?: Record<string, unknown>; body?: unknown } = {}) =>
      createMockContext({
        method: label.split(' ')[0],
        controller,
        handler: controller.prototype[handler],
        originalUrl,
        ...more,
        headers: { authorization: 'Bearer tok', ...(more.headers ?? (more.query ? {} : { 'x-team-id': DELETED })) },
      });

    const refused = { status: 403, response: { code: 'TEAM_DELETED' } };

    it.each<Route>([
      SAVE,
      ['DELETE memories/:id', MemoriesFixtureController, 'remove', '/api/memories/m1'],
      ['POST skills', SkillsFixtureController, 'create', '/api/skills'],
      ['POST api-catalog/import/url', CatalogFixtureController, 'importUrl', '/api/api-catalog/import/url'],
      PROJECT,
    ])('%s is refused in every scope and mode, before the older header rules', async (...route) => {
      for (const scope of ['memories', 'all']) {
        for (const mode of ['warn', 'enforce']) {
          setEnv('TEAM_HEADER_SCOPE', scope);
          setEnv('TEAM_HEADER_MODE', mode);
          await expect(guard.canActivate(ctxOf(route))).rejects.toMatchObject(refused);
        }
      }
    });

    it('an id with a NUL character, which the database refuses to read, is no team and no 503', async () => {
      prismaService.team.findFirst.mockRejectedValue(new Error('invalid byte sequence for encoding "UTF8": 0x00'));
      await expect(guard.canActivate(ctxOf(SAVE, { query: { teamId: 'a\u0000b' } }))).resolves.toBe(true);
      expect(prismaService.team.findFirst).not.toHaveBeenCalled();
    });

    it('logs the refusal with its reason and never the team', async () => {
      await expect(guard.canActivate(ctxOf(SAVE))).rejects.toMatchObject(refused);
      expect(warnSpy.mock.calls.filter(([m]) => m === 'x_team_id.rejected').map(([, entry]) => entry.data)).toEqual([
        { event: 'x_team_id.rejected', reason: 'team_deleted', route: 'POST /api/memories/save', auth: 'pat' },
      ]);
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(DELETED);
    });

    it.each<Route>([
      ['GET memories', MemoriesFixtureController, 'list', '/api/memories'],
      ['POST memories/search', MemoriesFixtureController, 'search', '/api/memories/search'],
      ['POST skills/validate', SkillsFixtureController, 'validate', '/api/skills/validate'],
      ['POST skills/import/list', SkillsFixtureController, 'importList', '/api/skills/import/list'],
      ['POST distributions/results', SkillsFixtureController, 'results', '/api/skills/s1/distributions/results'],
      ['POST execution-context', SkillsFixtureController, 'executionContext', '/api/skills/s1/distributions/d1/execution-context'],
      ['POST compatibility', SkillsFixtureController, 'compatibility', '/api/skills/s1/releases/r1/compatibility'],
      ['POST artifact/compatibility', SkillsFixtureController, 'artifactCompatibility', '/api/skills/s1/releases/r1/artifact/compatibility'],
      ['POST projects/:id/archive', ProjectsFixtureController, 'archive', '/api/projects/p1/archive'],
    ])('%s saves nothing in a team of the header: works as before, without a team read', async (...route) => {
      await expect(guard.canActivate(ctxOf(route))).resolves.toBe(true);
      expect(prismaService.team.findFirst).not.toHaveBeenCalled();
    });

    it('a project that names its team in the body does not take it from the header', async () => {
      await expect(guard.canActivate(ctxOf(PROJECT, { body: { name: 'P', team_id: 'team-1' } }))).resolves.toBe(true);
      expect(prismaService.team.findFirst).not.toHaveBeenCalled();
      await expect(guard.canActivate(ctxOf(PROJECT, { body: { name: 'P', team_id: null } }))).rejects.toMatchObject(refused);
    });

    it('a write with an open team of the caller makes no team read (NFR-01)', async () => {
      await expect(guard.canActivate(ctxOf(SAVE, { headers: { 'x-team-id': 'team-1' } }))).resolves.toBe(true);
      expect(prismaService.team.findFirst).not.toHaveBeenCalled();
    });

    it('a team read that fails stops the write with 503 on both credentials', async () => {
      prismaService.team.findFirst.mockRejectedValue(new Error('pool timeout'));
      await expect(guard.canActivate(ctxOf(SAVE))).rejects.toMatchObject({ status: 503, response: { code: 'AUTH_UNAVAILABLE' } });

      patService.resolveBearer.mockResolvedValue(null);
      jwtService.verifyBearer.mockResolvedValue({ userId: 'user-1', tenantId: 'tenant-1', mfaVerifiedAt: null });
      prismaService.user.findFirst.mockResolvedValue({
        status: 'active',
        tenant_users: [{ status: 'active', tenant: { id: 'tenant-1', status: 'active', mfa_required: false } }],
        team_members: [{ team_id: 'team-1', team: { tenant_id: 'tenant-1' } }],
      });
      await expect(guard.canActivate(ctxOf(SAVE))).rejects.toMatchObject({ status: 503, response: { code: 'AUTH_UNAVAILABLE' } });
    });

    describe('a write that names a team the caller is not in', () => {
      const FOREIGN = 'foreign-team-id';
      const CATALOG: Route = ['POST api-catalog/import/url', CatalogFixtureController, 'importUrl', '/api/api-catalog/import/url'];
      const SKILL: Route = ['POST skills', SkillsFixtureController, 'create', '/api/skills'];
      const foreign = { headers: { 'x-team-id': FOREIGN } };
      const answer = { status: 403, response: { code: 'TEAM_HEADER_REJECTED', teams: [{ id: 'team-1', name: 'Alpha' }], how_to_fix: 'choose_team' } };

      beforeEach(() => {
        prismaService.team.findFirst.mockResolvedValue(null);
        prismaService.team.findMany.mockResolvedValue([{ id: 'team-1', name: 'Alpha' }]);
      });

      function useJwt() {
        patService.resolveBearer.mockResolvedValue(null);
        jwtService.verifyBearer.mockResolvedValue({ userId: 'user-1', tenantId: 'tenant-1', mfaVerifiedAt: null });
        prismaService.user.findFirst.mockResolvedValue({
          status: 'active',
          tenant_users: [{ status: 'active', tenant: { id: 'tenant-1', status: 'active', mfa_required: false } }],
          team_members: [{ team_id: 'team-1', team: { tenant_id: 'tenant-1' } }],
        });
      }

      it.each<Route>([PROJECT, SKILL, CATALOG])('%s is refused in every scope and mode, on both credentials', async (...route) => {
        for (const credential of ['pat', 'jwt']) {
          if (credential === 'jwt') useJwt();
          for (const scope of ['memories', 'all']) {
            for (const mode of ['warn', 'enforce']) {
              setEnv('TEAM_HEADER_SCOPE', scope);
              setEnv('TEAM_HEADER_MODE', mode);
              await expect(guard.canActivate(ctxOf(route, foreign))).rejects.toMatchObject(answer);
            }
          }
        }
      });

      it.each<[string, Parameters<typeof ctxOf>[1]]>([
        ['one of the caller and one foreign team in a repeated header', { headers: { 'x-team-id': `team-1, ${FOREIGN}` } }],
        ['a foreign ?teamId', { query: { teamId: FOREIGN } }],
        ['a repeated ?teamId', { query: { teamId: ['team-1', FOREIGN] } }],
        ['a value the database refuses to read', { query: { teamId: 'a\u0000b' } }],
      ])('refuses %s', async (_name, more) => {
        await expect(guard.canActivate(ctxOf(PROJECT, more))).rejects.toMatchObject(answer);
      });

      it('logs the refusal with its reason and never the team', async () => {
        await expect(guard.canActivate(ctxOf(PROJECT, foreign))).rejects.toMatchObject(answer);
        expect(warnSpy.mock.calls.filter(([m]) => m === 'x_team_id.rejected').map(([, entry]) => entry.data)).toEqual([
          { event: 'x_team_id.rejected', reason: 'write_in_foreign_team', route: 'POST /api/projects', auth: 'pat' },
        ]);
        expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(FOREIGN);
      });

      it.each<[string, Route, Parameters<typeof ctxOf>[1]]>([
        ['the team of the caller', PROJECT, { headers: { 'x-team-id': 'team-1' } }],
        ['no team', PROJECT, { headers: {} }],
        ['a project that names its team in the body', PROJECT, { ...foreign, body: { name: 'P', team_id: 'team-1' } }],
        ['a route that takes its team from the project', ['POST projects/:id/archive', ProjectsFixtureController, 'archive', '/api/projects/p1/archive'], foreign],
        ['a POST that saves nothing', ['POST skills/validate', SkillsFixtureController, 'validate', '/api/skills/validate'], foreign],
        ['a memory save, which follows TEAM_HEADER_MODE', SAVE, foreign],
      ])('lets through: %s', async (_name, route, more) => {
        const ctx = ctxOf(route, more);
        await expect(guard.canActivate(ctx)).resolves.toBe(true);
        expect((ctx.switchToHttp().getRequest() as any).user.teamId).toBe('team-1');
      });
    });
  });
});
