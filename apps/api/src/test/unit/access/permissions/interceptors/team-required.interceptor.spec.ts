import { CallHandler, ExecutionContext, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { lastValueFrom, of, throwError } from 'rxjs';
import { Test, TestingModule } from '@nestjs/testing';
import { TeamRequiredInterceptor } from '../../../../../access/permissions/interceptors/team-required.interceptor.js';
import { PrismaService } from '../../../../../database/prisma.service.js';

describe('TeamRequiredInterceptor', () => {
  let interceptor: TeamRequiredInterceptor;
  let prisma: {
    team: { findMany: jest.Mock };
    skill: { findUnique: jest.Mock };
    comment: { findFirst: jest.Mock };
  };

  beforeEach(async () => {
    prisma = {
      team: { findMany: jest.fn() },
      skill: { findUnique: jest.fn() },
      comment: { findFirst: jest.fn() },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TeamRequiredInterceptor,
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();

    interceptor = module.get<TeamRequiredInterceptor>(TeamRequiredInterceptor);
  });

  function createMockContext(overrides: {
    user?: any;
    method?: string;
    path?: string;
    url?: string;
  } = {}): ExecutionContext {
    const request = {
      user: overrides.user,
      method: overrides.method || 'GET',
      path: overrides.path || '/api/work-items',
      url: overrides.url || overrides.path || '/api/work-items',
      body: {},
    };
    return {
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext;
  }

  function createMockCallHandler(): CallHandler {
    return {
      handle: () => of({ data: 'ok' }),
    };
  }

  describe('skip conditions', () => {
    it('should skip when no user (public route)', (done) => {
      const context = createMockContext({ user: undefined, method: 'POST' });
      const next = createMockCallHandler();

      interceptor.intercept(context, next).subscribe({
        next: (val) => {
          expect(val).toEqual({ data: 'ok' });
          done();
        },
      });
    });

    it('should skip for GET requests (read-only)', (done) => {
      const context = createMockContext({
        user: { teamId: undefined, teamIds: ['team-1', 'team-2'] },
        method: 'GET',
      });
      const next = createMockCallHandler();

      interceptor.intercept(context, next).subscribe({
        next: (val) => {
          expect(val).toEqual({ data: 'ok' });
          done();
        },
      });
    });

    it.each(['/api/billing/checkout', '/api/billing/change/preview', '/api/billing/free'])('lets POST %s pass without a team: billing is of the organization (ALY-380)', async (path) => {
      const context = createMockContext({ user: { teamIds: ['team-1', 'team-2'] }, method: 'POST', path });
      expect(await lastValueFrom(interceptor.intercept(context, createMockCallHandler()))).toEqual({ data: 'ok' });
      const other = createMockContext({ user: { teamIds: ['team-1', 'team-2'] }, method: 'POST', path: path.replace('billing', 'billings') });
      prisma.team.findMany.mockResolvedValue([]);
      await expect(lastValueFrom(interceptor.intercept(other, createMockCallHandler()))).rejects.toMatchObject({ status: 422 });
    });

    it('should skip when teamId is already resolved', (done) => {
      const context = createMockContext({
        user: { teamId: 'team-1', teamIds: ['team-1', 'team-2'] },
        method: 'POST',
      });
      const next = createMockCallHandler();

      interceptor.intercept(context, next).subscribe({
        next: (val) => {
          expect(val).toEqual({ data: 'ok' });
          done();
        },
      });
    });

    it('should skip when user has 0 teams', (done) => {
      const context = createMockContext({
        user: { teamId: undefined, teamIds: [] },
        method: 'POST',
      });
      const next = createMockCallHandler();

      interceptor.intercept(context, next).subscribe({
        next: (val) => {
          expect(val).toEqual({ data: 'ok' });
          done();
        },
      });
    });

    it('should skip when user has exactly 1 team', (done) => {
      const context = createMockContext({
        user: { teamId: undefined, teamIds: ['only-team'] },
        method: 'POST',
      });
      const next = createMockCallHandler();

      interceptor.intercept(context, next).subscribe({
        next: (val) => {
          expect(val).toEqual({ data: 'ok' });
          done();
        },
      });
    });

    it('should skip when teamIds is undefined', (done) => {
      const context = createMockContext({
        user: { teamId: undefined, teamIds: undefined },
        method: 'POST',
      });
      const next = createMockCallHandler();

      interceptor.intercept(context, next).subscribe({
        next: (val) => {
          expect(val).toEqual({ data: 'ok' });
          done();
        },
      });
    });
  });

  describe('exempt paths', () => {
    const exemptPaths = [
      '/auth/switch-team',
      '/auth/profile',
      '/todo-items',
      '/memories',
      '/user-settings',
      '/account',
      '/api/account',
      '/api/account/export',
    ];

    for (const path of exemptPaths) {
      it(`should skip for exempt path: ${path}`, (done) => {
        const context = createMockContext({
          user: { teamId: undefined, teamIds: ['team-1', 'team-2'] },
          method: 'POST',
          path,
        });
        const next = createMockCallHandler();

        interceptor.intercept(context, next).subscribe({
          next: (val) => {
            expect(val).toEqual({ data: 'ok' });
            done();
          },
        });
      });
    }

    // ALY-172 AC-02: the former user-core-documents path is no longer exempt
    it('no longer exempts the removed /user-core-documents path', (done) => {
      const context = createMockContext({
        user: { teamId: undefined, teamIds: ['team-1', 'team-2'] },
        method: 'POST',
        path: '/user-core-documents',
      });
      prisma.team.findMany.mockResolvedValue([
        { id: 'team-1', name: 'Dev', prefix: 'DEV' },
        { id: 'team-2', name: 'QA', prefix: 'QA' },
      ]);

      interceptor.intercept(context, createMockCallHandler()).subscribe({
        next: () => done(new Error('expected the request to be rejected')),
        error: (err: HttpException) => {
          expect(err.getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
          done();
        },
      });
    });

    it('allows personal create without selection but does not broadly exempt skills', (done) => {
      const context = createMockContext({
        user: { teamId: undefined, teamIds: ['team-1', 'team-2'] },
        method: 'POST',
        path: '/api/skills',
      });
      const next = createMockCallHandler();

      context.switchToHttp().getRequest().body = { scope: 'personal' };
      interceptor.intercept(context, next).subscribe({
        next: (val) => {
          expect(val).toEqual({ data: 'ok' });
          done();
        },
      });
    });

    it('requires selection for team skill create', (done) => {
      const context = createMockContext({
        user: { teamId: undefined, teamIds: ['team-1', 'team-2'] },
        method: 'POST',
        path: '/api/skills',
      });
      const next = createMockCallHandler();
      context.switchToHttp().getRequest().body = { scope: 'team' };
      prisma.team.findMany.mockResolvedValue([
        { id: 'team-1', name: 'Dev', prefix: 'DEV' },
        { id: 'team-2', name: 'QA', prefix: 'QA' },
      ]);

      interceptor.intercept(context, next).subscribe({
        error: (err: HttpException) => {
          expect(err.getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
          done();
        },
      });
    });

    it('allows personal resource mutation without selection after scope inspection', (done) => {
      const context = createMockContext({
        user: { teamId: undefined, teamIds: ['team-1', 'team-2'] },
        method: 'POST',
        path: '/api/skills/personal-1/rate',
      });
      const next = createMockCallHandler();
      prisma.skill.findUnique.mockResolvedValue({
        scope: 'personal', tenant_id: null, team_id: null,
      });

      interceptor.intercept(context, next).subscribe({
        next: (val) => {
          expect(val).toEqual({ data: 'ok' });
          done();
        },
      });
    });

    it.each([
      '/api/skills/personal-1/trash',
      '/api/skills/personal-1/revisions/revision-1/restore',
    ])('allows scope-aware personal library mutation without selection: %s', (path, done) => {
      const context = createMockContext({
        user: { teamId: undefined, teamIds: ['team-1', 'team-2'] },
        method: 'POST',
        path,
      });
      prisma.skill.findUnique.mockResolvedValue({
        scope: 'personal', tenant_id: null, team_id: null,
      });

      interceptor.intercept(context, createMockCallHandler()).subscribe({
        next: (value) => {
          expect(value).toEqual({ data: 'ok' });
          done();
        },
      });
    });

    it.each([
      '/api/skills/team-skill/trash',
      '/api/skills/team-skill/revisions/revision-1/restore',
    ])('requires selection for scope-aware team library mutation: %s', (path, done) => {
      const context = createMockContext({
        user: { teamId: undefined, teamIds: ['team-1', 'team-2'] },
        method: 'POST',
        path,
      });
      prisma.skill.findUnique.mockResolvedValue({
        scope: 'team', tenant_id: 'tenant-1', team_id: 'team-1',
      });
      prisma.team.findMany.mockResolvedValue([]);

      interceptor.intercept(context, createMockCallHandler()).subscribe({
        error: (error: HttpException) => {
          expect(error.getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
          done();
        },
      });
    });

    it('requires selection for team resource mutation after scope inspection', (done) => {
      const context = createMockContext({
        user: { teamId: undefined, teamIds: ['team-1', 'team-2'] },
        method: 'POST',
        path: '/api/skills/team-1/rate',
      });
      const next = createMockCallHandler();
      prisma.skill.findUnique.mockResolvedValue({
        scope: 'team', tenant_id: 'tenant-1', team_id: 'team-1',
      });
      prisma.team.findMany.mockResolvedValue([]);

      interceptor.intercept(context, next).subscribe({
        error: (err: HttpException) => {
          expect(err.getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
          done();
        },
      });
    });

    it('keeps correlation mutations behind the team gate', (done) => {
      const context = createMockContext({
        user: { teamId: undefined, teamIds: ['team-1', 'team-2'] },
        method: 'POST',
        path: '/api/skills/skill-a/correlations',
      });
      const next = createMockCallHandler();
      prisma.team.findMany.mockResolvedValue([]);

      interceptor.intercept(context, next).subscribe({
        error: (err: HttpException) => {
          expect(err.getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
          done();
        },
      });
    });

    describe('validate and compatibility routes (AC-13, BR-06, D-05)', () => {
      const multiTeamUser = { teamId: undefined, teamIds: ['team-1', 'team-2'] };

      it.each([
        '/api/skills/validate',
        '/skills/validate',
        '/api/skills/skill-1/releases/release-1/compatibility',
        '/api/skills/skill-1/releases/release-1/artifact/compatibility',
        '/api/skills/skill-1/releases/release-1/compatibility?dry=1',
      ])('lets a multi-team caller without X-Team-Id through on POST %s', (path, done) => {
        const context = createMockContext({ user: multiTeamUser, method: 'POST', path });

        interceptor.intercept(context, createMockCallHandler()).subscribe({
          next: (value) => {
            expect(value).toEqual({ data: 'ok' });
            expect(prisma.team.findMany).not.toHaveBeenCalled();
            expect(prisma.skill.findUnique).not.toHaveBeenCalled();
            done();
          },
          error: done,
        });
      });

      it.each([
        ['POST', '/api/skills/skill-1/distributions/results'],
        ['POST', '/api/skills/skill-1/validate'],
        ['POST', '/api/skills/validate/extra'],
        ['POST', '/api/skills/skill-1/releases/release-1/compatibility/extra'],
        ['POST', '/api/skills/skill-1/releases/compatibility'],
        ['POST', '/api/skills/skill-1/releases/release-1/artifact/compatibility/extra'],
        ['POST', '/api/skills/skill-1/releases/release-1/other/compatibility'],
        ['POST', '/api/skills/skill-1/versions/release-1/compatibility'],
        ['POST', '/api/other/skills/validate'],
        ['PUT', '/api/skills/validate'],
        ['PUT', '/api/skills/skill-1/releases/release-1/compatibility'],
        ['DELETE', '/api/skills/skill-1/releases/release-1/artifact/compatibility'],
      ])('still requires selection for %s %s', async (method, path) => {
        const context = createMockContext({ user: multiTeamUser, method, path });
        prisma.team.findMany.mockResolvedValue([]);

        await expect(
          lastValueFrom(interceptor.intercept(context, createMockCallHandler())),
        ).rejects.toMatchObject({
          status: HttpStatus.UNPROCESSABLE_ENTITY,
          response: expect.objectContaining({ code: 'TEAM_SELECTION_REQUIRED' }),
        });
      });
    });

    describe('member install distribution routes (C-6, AC-03, NFR-01)', () => {
      const multiTeamUser = { teamId: undefined, teamIds: ['team-1', 'team-2'] };

      it.each([
        '/api/skills/skill-1/distributions/request',
        '/api/skills/skill-1/distributions/update',
        '/skills/skill-1/distributions/request',
        '/api/skills/skill-1/Distributions/Request',
        '/api/skills/skill-1/distributions/update?x=1',
        '/api/skills/skill-1/distributions/dist-1/execution-context',
        '/api/skills/skill-1/distributions/dist-1/preflight',
        '/api/skills/skill-1/distributions/dist-1/complete',
        '/api/skills/skill-1/distributions/dist-1/fail',
        '/api/skills/skill-1/distributions/dist-1/COMPLETE',
      ])('lets a multi-team caller without X-Team-Id through on POST %s', async (path) => {
        const context = createMockContext({ user: multiTeamUser, method: 'POST', path });

        await expect(lastValueFrom(interceptor.intercept(context, createMockCallHandler()))).resolves.toEqual({ data: 'ok' });
        expect(prisma.team.findMany).not.toHaveBeenCalled();
        expect(prisma.skill.findUnique).not.toHaveBeenCalled();
      });

      it.each([
        ['POST', '/api/skills/skill-1/distributions/export'],
        ['POST', '/api/skills/skill-1/distributions/rollback'],
        ['POST', '/api/skills/skill-1/distributions/remove'],
        ['POST', '/api/skills/skill-1/distributions/results'],
        ['POST', '/api/skills/skill-1/distributions/request/extra'],
        ['POST', '/api/skills/skill-1/distributions'],
        ['POST', '/api/skills/skill-1/distributions/dist-1/other'],
        ['POST', '/api/skills/skill-1/distributions/dist-1/complete/extra'],
        ['POST', '/api/skills/skill-1/other/dist-1/complete'],
        ['POST', '/api/other/skill-1/distributions/request'],
        ['PUT', '/api/skills/skill-1/distributions/request'],
        ['DELETE', '/api/skills/skill-1/distributions/dist-1/fail'],
      ])('still requires selection for %s %s', async (method, path) => {
        const context = createMockContext({ user: multiTeamUser, method, path });
        prisma.team.findMany.mockResolvedValue([]);

        await expect(
          lastValueFrom(interceptor.intercept(context, createMockCallHandler())),
        ).rejects.toMatchObject({
          status: HttpStatus.UNPROCESSABLE_ENTITY,
          response: expect.objectContaining({ code: 'TEAM_SELECTION_REQUIRED' }),
        });
      });
    });

    it('should skip for path containing exempt substring', (done) => {
      const context = createMockContext({
        user: { teamId: undefined, teamIds: ['team-1', 'team-2'] },
        method: 'POST',
        path: '/api/todo-items/123',
      });
      const next = createMockCallHandler();

      interceptor.intercept(context, next).subscribe({
        next: (val) => {
          expect(val).toEqual({ data: 'ok' });
          done();
        },
      });
    });
  });

  describe('segment-equals exemption (ALY-222 AC-06, D-04)', () => {
    const multiTeam = { teamId: undefined, teamIds: ['team-1', 'team-2'] };

    async function outcome(path: string | undefined, url?: string): Promise<'ok' | number> {
      prisma.team.findMany.mockResolvedValue([
        { id: 'team-1', name: 'Dev', prefix: 'DEV' },
        { id: 'team-2', name: 'QA', prefix: 'QA' },
      ]);
      const context = createMockContext({ user: multiTeam, method: 'POST', path, url });
      if (path === undefined) {
        (context.switchToHttp().getRequest() as any).path = undefined;
      }
      try {
        await lastValueFrom(interceptor.intercept(context, createMockCallHandler()));
        return 'ok';
      } catch (err) {
        return (err as HttpException).getStatus();
      }
    }

    it.each([
      '/x/memories-foo',
      '/api/x/memories-foo',
      '/todo-items-x',
      '/api/todo-items-x',
      '/x/memories',
      '/api/x/memories',
      '/memories-foo',
      '/auth/profile-x',
      '/x/auth/profile',
      '/x/memories-foo?memories=1',
      '/api/x/memories-foo?memories=1',
      '/embeddings/index/memories-x',
      '/embeddings/index',
      '/accounts',
      '/account-x',
      '/api/account-x/export',
      '/x/account',
    ])('does not exempt POST %s', async (path) => {
      await expect(outcome(path)).resolves.toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    });

    it.each([
      '/api/memories/123',
      '/memories/123',
      '/api/memories?x=1',
      '/memories?x=1',
      '/api/todo-items/123',
      '/todo-items/123',
      '/api/user-settings/x',
      '/user-settings',
      '/auth/profile',
      '/api/auth/profile',
      '/auth/switch-team',
      '/api/auth/switch-team',
      '/api/auth/switch-organization',
      '/api/auth/accept-invite/join',
      '/api/embeddings/index/memories',
      '/embeddings/index/memories',
      '/api/embeddings/index/memories?x=1',
    ])('keeps POST %s exempt', async (path) => {
      await expect(outcome(path)).resolves.toBe('ok');
    });

    it('reads req.url with a query string when req.path is undefined', async () => {
      await expect(outcome(undefined, '/api/memories?x=1')).resolves.toBe('ok');
      await expect(outcome(undefined, '/x/memories-foo?memories=1')).resolves.toBe(
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    });
  });

  describe('write methods blocking', () => {
    const writeMethods = ['POST', 'PATCH', 'PUT', 'DELETE'];

    for (const method of writeMethods) {
      it(`should throw 422 for ${method} when multi-team user has no team selected`, (done) => {
        const context = createMockContext({
          user: { teamId: undefined, teamIds: ['team-1', 'team-2'] },
          method,
          path: '/api/work-items',
        });
        const next = createMockCallHandler();

        prisma.team.findMany.mockResolvedValue([
          { id: 'team-1', name: 'Dev', prefix: 'DEV' },
          { id: 'team-2', name: 'QA', prefix: 'QA' },
        ]);

        interceptor.intercept(context, next).subscribe({
          error: (err: HttpException) => {
            expect(err).toBeInstanceOf(HttpException);
            expect(err.getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
            const response = err.getResponse() as any;
            expect(response.code).toBe('TEAM_SELECTION_REQUIRED');
            expect(response.teams).toEqual([
              { id: 'team-1', name: 'Dev', prefix: 'DEV' },
              { id: 'team-2', name: 'QA', prefix: 'QA' },
            ]);
            done();
          },
        });
      });
    }

    it('should include team names and prefixes in error response', (done) => {
      const context = createMockContext({
        user: { teamId: undefined, teamIds: ['team-a', 'team-b', 'team-c'] },
        method: 'POST',
        path: '/api/work-items',
      });
      const next = createMockCallHandler();

      prisma.team.findMany.mockResolvedValue([
        { id: 'team-a', name: 'Alpha', prefix: 'ALFA' },
        { id: 'team-b', name: 'Bravo', prefix: 'BRVO' },
        { id: 'team-c', name: 'Charlie', prefix: 'CHRL' },
      ]);

      interceptor.intercept(context, next).subscribe({
        error: (err: HttpException) => {
          const response = err.getResponse() as any;
          expect(response.teams).toHaveLength(3);
          expect(response.message).toContain('X-Team-Id');
          done();
        },
      });
    });

    it('should query Prisma with correct team IDs', (done) => {
      const teamIds = ['id-1', 'id-2'];
      const context = createMockContext({
        user: { teamId: undefined, teamIds },
        method: 'DELETE',
        path: '/api/work-items/123',
      });
      const next = createMockCallHandler();

      prisma.team.findMany.mockResolvedValue([
        { id: 'id-1', name: 'Team 1', prefix: 'T1' },
        { id: 'id-2', name: 'Team 2', prefix: 'T2' },
      ]);

      interceptor.intercept(context, next).subscribe({
        error: () => {
          expect(prisma.team.findMany).toHaveBeenCalledWith({
            where: { id: { in: teamIds } },
            select: { id: true, name: true, prefix: true },
          });
          done();
        },
      });
    });
  });

  describe('url fallback', () => {
    it('should use req.url when req.path is undefined', (done) => {
      const context = {
        switchToHttp: () => ({
          getRequest: () => ({
            user: { teamId: undefined, teamIds: ['team-1', 'team-2'] },
            method: 'POST',
            path: undefined,
            url: '/todo-items/create',
          }),
        }),
      } as unknown as ExecutionContext;
      const next = createMockCallHandler();

      interceptor.intercept(context, next).subscribe({
        next: (val) => {
          // Should be exempt via /todo-items
          expect(val).toEqual({ data: 'ok' });
          done();
        },
      });
    });
  });
  describe('entity-implied writes (BR-09, BR-12, D-27)', () => {
    const multiTeamUser = { teamId: undefined, teamIds: ['team-1', 'team-2'], tenantId: 'tenant-1' };

    beforeEach(() => {
      prisma.team.findMany.mockResolvedValue([
        { id: 'team-1', name: 'Dev', prefix: 'DEV' },
        { id: 'team-2', name: 'QA', prefix: 'QA' },
      ]);
    });

    function run(method: string, path: string, body: any = {}): Promise<'ok' | number> {
      const request = { user: multiTeamUser, method, path, url: path, body };
      const context = {
        switchToHttp: () => ({ getRequest: () => request }),
      } as unknown as ExecutionContext;
      return new Promise((resolve, reject) => {
        interceptor.intercept(context, createMockCallHandler()).subscribe({
          next: () => resolve('ok'),
          error: (err: unknown) => {
            if (err instanceof HttpException) {
              const response = err.getResponse() as any;
              if (response.code === 'TEAM_SELECTION_REQUIRED') return resolve(err.getStatus());
            }
            reject(err);
          },
        });
      });
    }

    const exemptRoutes: Array<[string, string]> = [
      ['PATCH', '/api/projects/p-1'],
      ['DELETE', '/api/projects/p-1'],
      ['POST', '/api/projects/p-1/apps'],
      ['PATCH', '/projects/p-1/apps/a-1'],
      ['POST', '/api/epics'],
      ['PATCH', '/api/epics/e-1'],
      ['POST', '/api/epics/e-1/cancel'],
      ['POST', '/api/specs'],
      ['PATCH', '/api/specs/s-1'],
      ['POST', '/api/specs/s-1/approve'],
      ['POST', '/api/tasks'],
      ['PUT', '/api/tasks/t-1'],
      ['POST', '/api/tasks/t-1/start'],
      ['DELETE', '/tasks/t-1/dependencies/t-2'],
      ['PATCH', '/api/specs/s-1?x=1'],
    ];

    it.each(exemptRoutes)('does not require a team for %s %s', async (method, path) => {
      await expect(run(method, path)).resolves.toBe('ok');
    });

    const gatedRoutes: Array<[string, string]> = [
      ['POST', '/api/projects'],
      ['POST', '/projects'],
      ['POST', '/api/projects/'],
      ['POST', '/api/projects-foo'],
      ['PATCH', '/api/projects-foo/p-1'],
      ['POST', '/api/specs-x'],
      ['PATCH', '/api/epicsx/e-1'],
      ['POST', '/api/task'],
      ['POST', '/api/work-items/w-1/tasks'],
      ['POST', '/api/foo/specs/s-1'],
      ['POST', '/api/project-apps'],
      ['POST', '/api/project-apps/resolve/extra'],
    ];

    it.each(gatedRoutes)('still requires a team for %s %s', async (method, path) => {
      await expect(run(method, path)).resolves.toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    });

    it.each(['project', 'epic', 'spec', 'task'])(
      'does not require a team to create a comment on a %s',
      async (entityType) => {
        await expect(run('POST', '/api/comments', { entity_type: entityType, entity_id: 'x' })).resolves.toBe('ok');
      },
    );

    it.each([undefined, 'document', 'work_item', 'PROJECT'])(
      'still requires a team to create a comment with entity_type %s',
      async (entityType) => {
        await expect(run('POST', '/api/comments', { entity_type: entityType })).resolves.toBe(
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      },
    );

    it('answers a comment create without a team with the builder fields (AC-05)', async () => {
      const request = {
        user: multiTeamUser,
        method: 'POST',
        path: '/api/comments',
        url: '/api/comments',
        body: { entity_type: 'document' },
      };
      const context = { switchToHttp: () => ({ getRequest: () => request }) } as unknown as ExecutionContext;
      const err = await new Promise<HttpException>((resolve, reject) => {
        interceptor.intercept(context, createMockCallHandler()).subscribe({
          next: () => reject(new Error('expected 422')),
          error: (e: HttpException) => resolve(e),
        });
      });
      expect(err.getStatus()).toBe(422);
      expect(err.getResponse()).toMatchObject({
        statusCode: 422,
        code: 'TEAM_SELECTION_REQUIRED',
        how_to_fix: 'send_header',
        message: expect.stringContaining('X-Team-Id'),
        teams: [
          { id: 'team-1', name: 'Dev', prefix: 'DEV' },
          { id: 'team-2', name: 'QA', prefix: 'QA' },
        ],
      });
    });

    it('still requires a team when the comment create body is missing', async () => {
      await expect(run('POST', '/api/comments', undefined)).resolves.toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    });

    const storedCommentRoutes: Array<[string, string]> = [
      ['PATCH', '/api/comments/c-1'],
      ['DELETE', '/api/comments/c-1'],
      ['POST', '/api/comments/c-1/resolve'],
      ['POST', '/api/comments/c-1/unresolve'],
      ['POST', '/api/comments/c-1/reactions'],
    ];

    it.each(storedCommentRoutes)(
      'does not require a team for %s %s when the stored comment targets a spec',
      async (method, path) => {
        prisma.comment.findFirst.mockResolvedValue({ entity_type: 'spec' });
        await expect(run(method, path)).resolves.toBe('ok');
        expect(prisma.comment.findFirst).toHaveBeenCalledWith({
          where: { id: 'c-1', tenant_id: 'tenant-1' },
          select: { entity_type: true },
        });
      },
    );

    it('does not require a team when the stored comment targets a project', async () => {
      prisma.comment.findFirst.mockResolvedValue({ entity_type: 'project' });
      await expect(run('PATCH', '/api/comments/c-1')).resolves.toBe('ok');
    });

    it.each(storedCommentRoutes)(
      'still requires a team for %s %s when the stored comment targets a document',
      async (method, path) => {
        prisma.comment.findFirst.mockResolvedValue({ entity_type: 'document' });
        await expect(run(method, path)).resolves.toBe(HttpStatus.UNPROCESSABLE_ENTITY);
      },
    );

    it.each(storedCommentRoutes)(
      'lets %s %s through to the service 404 when the stored comment is missing',
      async (method, path) => {
        prisma.comment.findFirst.mockResolvedValue(null);
        await expect(run(method, path)).resolves.toBe('ok');
      },
    );

    it.each([
      ['a member team', 'team-1'],
      ['any string', 'not-my-team'],
    ])('lets POST /projects with a body team_id of %s through to the service', async (_label, teamId) => {
      await expect(run('POST', '/api/projects', { name: 'Allye', key: 'ALY', team_id: teamId })).resolves.toBe('ok');
      await expect(run('POST', '/projects', { team_id: teamId })).resolves.toBe('ok');
    });

    it.each([[undefined], [''], [123], [null]])(
      'still requires a team for POST /projects with body team_id %p',
      async (teamId) => {
        await expect(run('POST', '/api/projects', { name: 'Allye', key: 'ALY', team_id: teamId })).resolves.toBe(
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      },
    );

    it('does not exempt a body team_id on other project-like creates', async () => {
      await expect(run('POST', '/api/projects-foo', { team_id: 'team-1' })).resolves.toBe(
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
      await expect(run('POST', '/api/work-items', { team_id: 'team-1' })).resolves.toBe(
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    });

    it.each([
      ['PATCH', '/api/Specs/s-1'],
      ['POST', '/api/EPICS'],
      ['PATCH', '/api/Projects/p-1'],
      ['POST', '/api/Project-Apps/Resolve'],
      ['PATCH', '/api/specs//s-1'],
      ['POST', '/api//tasks/t-1/start'],
    ])('matches route roots case-insensitively and ignores empty segments: %s %s', async (method, path) => {
      await expect(run(method, path)).resolves.toBe('ok');
    });

    it('still requires a team for a case variant of POST /projects without team_id', async () => {
      await expect(run('POST', '/api/Projects')).resolves.toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    });

    it('matches comment roots case-insensitively but never lowercases the id', async () => {
      prisma.comment.findFirst.mockResolvedValue({ entity_type: 'spec' });
      await expect(run('POST', '/api/Comments/Abc-1/Resolve')).resolves.toBe('ok');
      expect(prisma.comment.findFirst).toHaveBeenCalledWith({
        where: { id: 'Abc-1', tenant_id: 'tenant-1' },
        select: { entity_type: true },
      });
      await expect(run('POST', '/api/COMMENTS', { entity_type: 'task' })).resolves.toBe('ok');
    });

    it('ignores body entity_type on comment mutations and uses the stored target', async () => {
      prisma.comment.findFirst.mockResolvedValue({ entity_type: 'document' });
      await expect(run('PATCH', '/api/comments/c-1', { entity_type: 'spec' })).resolves.toBe(
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    });

    it.each([
      ['POST', '/api/comments/c-1/other'],
      ['PUT', '/api/comments/c-1'],
      ['POST', '/api/comments/c-1'],
      ['POST', '/api/comments-x/c-1/resolve'],
    ])('does not look up the comment for unrelated route %s %s', async (method, path) => {
      prisma.comment.findFirst.mockResolvedValue({ entity_type: 'spec' });
      await expect(run(method, path)).resolves.toBe(HttpStatus.UNPROCESSABLE_ENTITY);
      expect(prisma.comment.findFirst).not.toHaveBeenCalled();
    });

    it('always exempts POST /project-apps/resolve', async () => {
      await expect(run('POST', '/api/project-apps/resolve')).resolves.toBe('ok');
      await expect(run('POST', '/project-apps/resolve')).resolves.toBe('ok');
    });

    it('logs team_selection_required at info level with the route when it returns 422', async () => {
      const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      try {
        await expect(run('POST', '/api/projects')).resolves.toBe(HttpStatus.UNPROCESSABLE_ENTITY);
        expect(logSpy).toHaveBeenCalledWith(
          expect.objectContaining({ event: 'team_selection_required', method: 'POST', route: '/projects' }),
        );
      } finally {
        logSpy.mockRestore();
      }
    });

    it('does not log team_selection_required when the write is allowed', async () => {
      const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      try {
        await expect(run('PATCH', '/api/specs/s-1')).resolves.toBe('ok');
        expect(logSpy).not.toHaveBeenCalledWith(
          expect.objectContaining({ event: 'team_selection_required' }),
        );
      } finally {
        logSpy.mockRestore();
      }
    });
  });
  describe('knowledge base exemption (ALY-42, D-18)', () => {
    const multiTeam = { teamId: undefined, teamIds: ['team-1', 'team-2'] };

    async function outcome(method: string, path: string, url?: string): Promise<unknown> {
      prisma.team.findMany.mockResolvedValue([{ id: 'team-1', name: 'Dev', prefix: 'DEV' }]);
      const context = createMockContext({ user: multiTeam, method, path, url });
      try {
        const value = await lastValueFrom(interceptor.intercept(context, createMockCallHandler()));
        return (value as { data: string }).data;
      } catch (error) {
        return (error as HttpException).getStatus();
      }
    }

    it.each([
      ['POST', '/api/kb/pages'],
      ['PUT', '/api/kb/pages/abc123'],
      ['DELETE', '/api/kb/pages/abc123'],
      ['POST', '/api/kb'],
      ['POST', '/kb/pages'],
      ['POST', '/api/KB/pages'],
      ['POST', '/api/kb/personal/capture'],
    ])('lets %s %s through without a selected team', async (method, path) => {
      await expect(outcome(method, path)).resolves.toBe('ok');
    });

    it.each([
      ['POST', '/api/kbx'],
      ['POST', '/api/kbx/pages'],
      ['POST', '/api/skills/kb-foo'],
      ['POST', '/api/work-items/kb'],
      ['POST', '/api/work-items/kb/pages'],
      ['POST', '/api/xkb/pages'],
    ])('keeps %s %s behind the team gate', async (method, path) => {
      await expect(outcome(method, path)).resolves.toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    });

    it('does not take /kb from a query string', async () => {
      await expect(outcome('POST', '/api/work-items', '/api/work-items?next=/kb')).resolves.toBe(
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    });
  });
  describe('hook credential exemptions (ALY-193 D-28, AC-21)', () => {
    const multiTeam = { userId: 'u-1', tenantId: 't-1', teamId: undefined, teamIds: ['team-1', 'team-2'] };
    const CREDENTIAL_ID = '7d3c1f9e-2b4a-4c8d-9e1f-0a2b3c4d5e6f';

    async function outcome(method: string, path: string): Promise<unknown> {
      prisma.team.findMany.mockResolvedValue([{ id: 'team-1', name: 'Dev', prefix: 'DEV' }]);
      const context = createMockContext({ user: multiTeam, method, path });
      try {
        const value = await lastValueFrom(interceptor.intercept(context, createMockCallHandler()));
        return (value as { data: string }).data;
      } catch (error) {
        return (error as HttpException).getStatus();
      }
    }

    it.each([
      ['POST', '/api/hook-pairings'],
      ['POST', '/hook-pairings'],
      ['POST', '/api/hook-pairings/'],
      ['DELETE', `/api/hook-credentials/${CREDENTIAL_ID}`],
      ['DELETE', `/api/hook-credentials/${CREDENTIAL_ID.toUpperCase()}`],
      // Any second segment: interceptors run before ParseUUIDPipe, so a malformed id must reach the pipe's 400 (AC-15).
      ['DELETE', '/api/hook-credentials/not-a-uuid'],
      ['DELETE', '/hook-credentials/not-a-uuid'],
      ['DELETE', '/api/Hook-Credentials/not-a-uuid'],
    ])('lets a multi-team user without X-Team-Id through %s %s', async (method, path) => {
      await expect(outcome(method, path)).resolves.toBe('ok');
    });

    it.each([
      ['PUT', '/api/hook-pairings'],
      ['PATCH', '/api/hook-pairings'],
      ['POST', '/api/hook-pairings/exchange'],
      ['POST', '/api/hook-pairings/other'],
      ['DELETE', '/api/hook-pairings'],
      ['DELETE', '/api/hook-credentials'],
      ['DELETE', '/api/hook-credentials/a/b'],
      ['DELETE', '/api/hook-credentials-x/not-a-uuid'],
      ['DELETE', '/api/work-items/hook-credentials/not-a-uuid'],
      ['PUT', '/api/hook-credentials/not-a-uuid'],
      ['POST', '/api/hook-credentials/not-a-uuid'],
      ['DELETE', `/api/hook-credentials/${CREDENTIAL_ID}/extra`],
      ['PATCH', `/api/hook-credentials/${CREDENTIAL_ID}`],
      ['POST', '/api/hook-credentials'],
      ['POST', '/api/hook-pairings-x'],
      ['POST', '/api/work-items/hook-pairings'],
    ])('keeps %s %s behind the team gate', async (method, path) => {
      await expect(outcome(method, path)).resolves.toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    });

    describe('agent runs ingest (ALY-201 D-11, AC-08)', () => {
      it.each([
        ['POST', '/api/agent-runs/events'],
        ['POST', '/agent-runs/events'],
        ['POST', '/api/agent-runs/events/'],
        ['POST', '/api/agent-runs/events?x=1'],
        ['POST', '/api/Agent-Runs/Events'],
      ])('lets a multi-team principal without X-Team-Id through %s %s', async (method, path) => {
        await expect(outcome(method, path)).resolves.toBe('ok');
      });

      it.each([
        ['PUT', '/api/agent-runs/events'],
        ['PATCH', '/api/agent-runs/events'],
        ['DELETE', '/api/agent-runs/events'],
        ['POST', '/api/agent-runs'],
        ['POST', '/api/agent-runs/events/extra'],
        ['POST', '/api/agent-runs/other'],
        ['POST', '/api/agent-runs-x/events'],
        ['POST', '/api/work-items/agent-runs/events'],
      ])('keeps %s %s behind the team gate', async (method, path) => {
        await expect(outcome(method, path)).resolves.toBe(HttpStatus.UNPROCESSABLE_ENTITY);
      });
    });
  });
});
