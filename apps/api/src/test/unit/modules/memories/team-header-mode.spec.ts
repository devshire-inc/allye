import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { MemoriesController } from '../../../../modules/memories/memories.controller.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import * as userContextCache from '../../../../common/cache/user-context.cache.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { getTeamHeaderMode, resetTeamHeaderModeWarning } from '../../../../config/environments.js';
import {
  MAX_TEAM_HEADER_CLIENT_KEYS,
  getTeamHeaderIgnoredCount,
  isMemoryRoute,
  recordTeamHeaderIgnored,
  resetTeamHeaderIgnoredCounts,
  trustedClientKey,
} from '../../../../modules/memories/team-header.guard.js';
import { SmartMemoryService } from '../../../../modules/memories/smart-memory.service.js';
import {
  SAVE_WARNINGS,
  buildSaveWarning,
  withWarnings,
} from '../../../../modules/memories/domain/save-warnings.js';

/**
 * ALY-36.19 (AC-26, D-06): TEAM_HEADER_MODE, the AuthGuard memory-route hook,
 * the trusted-client-key count and the warnings registry. The save-response
 * warnings run through the real Nest pipeline in
 * memory-scope-fallback.save.integration.spec.ts.
 */
describe('TEAM_HEADER_MODE (AC-26 / D-06)', () => {
  const original = process.env.TEAM_HEADER_MODE;
  afterEach(() => {
    if (original === undefined) delete process.env.TEAM_HEADER_MODE;
    else process.env.TEAM_HEADER_MODE = original;
  });

  it('defaults to enforce when unset or empty', () => {
    delete process.env.TEAM_HEADER_MODE;
    expect(getTeamHeaderMode()).toBe('enforce');
    process.env.TEAM_HEADER_MODE = '  ';
    expect(getTeamHeaderMode()).toBe('enforce');
  });

  it('honours warn and enforce (trimmed, case-insensitive), read at every call', () => {
    process.env.TEAM_HEADER_MODE = 'enforce';
    expect(getTeamHeaderMode()).toBe('enforce');
    process.env.TEAM_HEADER_MODE = ' WARN ';
    expect(getTeamHeaderMode()).toBe('warn');
  });

  it('fails closed to enforce on an invalid value, warning once per process without echoing the value', () => {
    const spy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      resetTeamHeaderModeWarning();
      process.env.TEAM_HEADER_MODE = 'warnn-secret';
      expect(getTeamHeaderMode()).toBe('enforce');
      expect(getTeamHeaderMode()).toBe('enforce');
      expect(spy).toHaveBeenCalledTimes(1);
      const msg = String(spy.mock.calls[0][0]);
      expect(msg).toContain('warn');
      expect(msg).toContain('enforce');
      expect(msg).not.toContain('warnn-secret');
      process.env.TEAM_HEADER_MODE = 'warn';
      getTeamHeaderMode();
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      resetTeamHeaderModeWarning();
    }
  });
});

describe('save warnings registry', () => {
  it('lists exactly the team codes and the ALY-37.7 skipped-step codes with fixed messages and builds from the registry', () => {
    expect(Object.keys(SAVE_WARNINGS).sort()).toEqual([
      'SAVE_SKIPPED_RELATIONS',
      'SAVE_SKIPPED_RESOLVER',
      'SAVE_SKIPPED_SECTOR',
      'TEAM_HEADER_IGNORED',
      'TEAM_SCOPE_DOWNGRADED',
    ]);
    expect(buildSaveWarning('TEAM_SCOPE_DOWNGRADED')).toEqual({
      code: 'TEAM_SCOPE_DOWNGRADED',
      message: SAVE_WARNINGS.TEAM_SCOPE_DOWNGRADED.message,
    });
  });

  it('omits the warnings key when empty', () => {
    const response = { action: 'created' };
    expect(withWarnings(response, [])).toBe(response);
    expect(withWarnings(response, [buildSaveWarning('TEAM_HEADER_IGNORED')])).toEqual({
      action: 'created',
      warnings: [expect.objectContaining({ code: 'TEAM_HEADER_IGNORED' })],
    });
  });
});

describe('SmartMemoryService.save wrapper (AC-26)', () => {
  const outcomes: Array<[string, any]> = [
    ['noop', { action: 'noop', memoryId: 'm1' }],
    ['updated', { action: 'updated', memoryId: 'm1' }],
    ['superseded', { action: 'superseded', memoryId: 'm2', supersededMemoryId: 'm1' }],
    ['created with a downgrade', { action: 'created', warnings: [buildSaveWarning('TEAM_SCOPE_DOWNGRADED')] }],
  ];

  it.each(outcomes)('a %s save with a rejected header carries TEAM_HEADER_IGNORED (last)', async (_n, response) => {
    const service: any = Object.create(SmartMemoryService.prototype);
    service.saveWithoutHeaderWarning = jest.fn().mockResolvedValue(response);

    const out = await service.save({ userId: 'u', teamHeaderRejected: true }, {});

    expect(out.warnings[out.warnings.length - 1]).toEqual(buildSaveWarning('TEAM_HEADER_IGNORED'));
    expect(out.action).toBe(response.action);
  });

  it('adds nothing when no header was rejected', async () => {
    const service: any = Object.create(SmartMemoryService.prototype);
    const response = { action: 'updated' };
    service.saveWithoutHeaderWarning = jest.fn().mockResolvedValue(response);

    expect(await service.save({ userId: 'u' }, {})).toBe(response);
  });
});

describe('isMemoryRoute', () => {
  it.each([
    ['/api/memories/save', true],
    ['/memories', true],
    ['/memories?teamId=x', true],
    ['/api/embeddings/index/memories', true],
    ['/api/Memories/save', true],
    ['/API/memories', true],
    ['/api/Embeddings/index/Memories', true],
    ['/memories/', true],
    ['/api/embeddings/index/memories/', true],
    ['/api/embeddings/search', false],
    ['/api/skills/x/memory-links', false],
    ['/api/memories-other', false],
    ['/api/projects', false],
    ['/api/projects?next=/memories', false],
  ])('%s -> %s', (url, expected) => {
    expect(isMemoryRoute({ originalUrl: url })).toBe(expected);
  });
});

describe('AuthGuard memory-route hook (AC-26)', () => {
  const FOREIGN = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const PAT_KEY = trustedClientKey('pat', 'pat-row-1');
  const NONEXISTENT = '00000000-0000-4000-8000-000000000000';
  let guard: AuthGuard;
  let pats: { resolveBearer: jest.Mock };
  let warnSpy: jest.SpyInstance;
  const original = process.env.TEAM_HEADER_MODE;

  beforeEach(() => {
    pats = { resolveBearer: jest.fn() };
    guard = new AuthGuard(
      { verifyBearer: jest.fn(), verifySkillDistributionExecutionBearer: jest.fn() } as any,
      pats as any,
      // No deleted team: a foreign team is only looked up (ALY-361 BR-07).
      { team: { findFirst: jest.fn().mockResolvedValue(null) } } as any,
      {} as any,
      { getAllAndOverride: jest.fn() } as unknown as Reflector,
    );
    userContextCache.clearAllUserContext();
    resetTeamHeaderIgnoredCounts();
    process.env.TEAM_HEADER_MODE = 'warn';
    warnSpy = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
    if (original === undefined) delete process.env.TEAM_HEADER_MODE;
    else process.env.TEAM_HEADER_MODE = original;
  });

  function ctx(opts: { url: string; teamHeader?: string; query?: Record<string, string>; userAgent?: string }) {
    const req: any = {
      headers: {
        authorization: 'Bearer pat_abc',
        ...(opts.teamHeader ? { 'x-team-id': opts.teamHeader } : {}),
        ...(opts.userAgent ? { 'user-agent': opts.userAgent } : {}),
      },
      query: opts.query ?? {},
      method: 'GET',
      originalUrl: opts.url,
    };
    const context = {
      switchToHttp: () => ({ getRequest: () => req }),
      // A real memories handler (POST /api/memories/save) so the PAT scope table finds a rule.
      getHandler: () => MemoriesController.prototype.save,
      getClass: () => MemoriesController,
    } as unknown as ExecutionContext;
    return { context, req };
  }

  function multiTeamCaller() {
    pats.resolveBearer.mockResolvedValue({ ownerId: 'u1', patId: 'pat-row-1', tenantId: 't1', teamIds: ['team-a', 'team-b'], scopes: ['write:memories'], scopeState: 'scoped' });
  }

  it('warn: a foreign team is ignored, flagged, not echoed, no 403', async () => {
    multiTeamCaller();
    const { context, req } = ctx({ url: '/api/memories/save', teamHeader: FOREIGN });

    await expect(guard.canActivate(context)).resolves.toBe(true);

    expect(req.user.teamId).toBeUndefined();
    expect(req.user.teamIds).toEqual(['team-a', 'team-b']);
    expect(typeof req.rejectedTeamId).toBe('string');
    expect(JSON.stringify(req.user)).not.toContain(FOREIGN);
  });

  it('warn: ?teamId is handled like the header', async () => {
    multiTeamCaller();
    const { context, req } = ctx({ url: '/api/memories?teamId=' + FOREIGN, query: { teamId: FOREIGN } });

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(req.rejectedTeamId).toBe(FOREIGN);
  });

  it('multi-team caller naming one of their own teams: accepted, nothing rejected or counted', async () => {
    multiTeamCaller();
    const { context, req } = ctx({ url: '/api/memories/save', teamHeader: 'team-b' });

    await guard.canActivate(context);

    expect(req.user.teamId).toBe('team-b');
    expect(req.rejectedTeamId).toBeUndefined();
    expect(getTeamHeaderIgnoredCount(PAT_KEY)).toBe(0);
  });

  it('multi-team caller naming a third team: ignored as absent', async () => {
    multiTeamCaller();
    const { context, req } = ctx({ url: '/api/memories/search', teamHeader: FOREIGN });

    await guard.canActivate(context);

    expect(req.user.teamId).toBeUndefined();
    expect(req.rejectedTeamId).toBe(FOREIGN);
  });

  it('enforce: a nonexistent and a foreign team get the same 403 status and body, with no id', async () => {
    process.env.TEAM_HEADER_MODE = 'enforce';
    multiTeamCaller();

    const failures: ForbiddenException[] = [];
    for (const id of [NONEXISTENT, FOREIGN]) {
      await guard.canActivate(ctx({ url: '/api/memories/save', teamHeader: id }).context).catch((e) => failures.push(e));
    }

    expect(failures).toHaveLength(2);
    expect(failures[0]).toBeInstanceOf(ForbiddenException);
    expect(failures[1].getStatus()).toBe(failures[0].getStatus());
    expect(failures[1].getResponse()).toEqual(failures[0].getResponse());
    expect(JSON.stringify(failures[0].getResponse())).not.toMatch(new RegExp(`${NONEXISTENT}|${FOREIGN}`));
    expect(failures[0].message).toBe('memories.team_header_rejected');
  });

  it('enforce: ?teamId is rejected too, and a valid team still passes', async () => {
    process.env.TEAM_HEADER_MODE = 'enforce';
    multiTeamCaller();

    await expect(
      guard.canActivate(ctx({ url: '/api/memories', query: { teamId: FOREIGN } }).context),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(guard.canActivate(ctx({ url: '/api/memories', teamHeader: 'team-a' }).context)).resolves.toBe(true);
  });

  it('enforce: a mixed-case memory path is still a memory route and gets the 403', async () => {
    process.env.TEAM_HEADER_MODE = 'enforce';
    multiTeamCaller();

    await expect(
      guard.canActivate(ctx({ url: '/api/Memories/save', teamHeader: FOREIGN }).context),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it.each(['warn', 'enforce'])('%s: a non-memory write is refused by its own rule, with no flag and no count', async (mode) => {
    process.env.TEAM_HEADER_MODE = mode;
    multiTeamCaller();
    const { context, req } = ctx({ url: '/api/projects', teamHeader: FOREIGN });

    await expect(guard.canActivate(context)).rejects.toMatchObject({ response: { code: 'TEAM_HEADER_REJECTED' } });
    expect(req.rejectedTeamId).toBeUndefined();
    expect(getTeamHeaderIgnoredCount(PAT_KEY)).toBe(0);
  });

  it('counts per trusted client key, not per User-Agent: different agents, same key, one count', async () => {
    multiTeamCaller();

    await guard.canActivate(ctx({ url: '/api/memories', teamHeader: FOREIGN, userAgent: 'agent-one/1.0' }).context);
    await guard.canActivate(ctx({ url: '/api/memories/graph', teamHeader: FOREIGN, userAgent: 'agent-two/9.9' }).context);

    expect(getTeamHeaderIgnoredCount(PAT_KEY)).toBe(2);
    const events = warnSpy.mock.calls.filter(([m]) => m === 'team_header.ignored');
    expect(events).toHaveLength(2);
    const logged = JSON.stringify(events);
    expect(logged).not.toMatch(/agent-one|agent-two/);
    expect(logged).not.toContain(FOREIGN);
    expect(logged).not.toContain('u1');
    expect(events[0][1]).toEqual(
      expect.objectContaining({
        data: { event: 'team_header.ignored', reason: 'not_a_member', clientKey: PAT_KEY },
      }),
    );
  });
  it('two different PATs count under different keys; the key never holds the raw PAT id', async () => {
    pats.resolveBearer.mockResolvedValueOnce({ ownerId: 'u1', patId: 'pat-row-1', tenantId: 't1', teamIds: ['team-a', 'team-b'], scopes: ['write:memories'], scopeState: 'scoped' });
    await guard.canActivate(ctx({ url: '/api/memories', teamHeader: FOREIGN }).context);
    pats.resolveBearer.mockResolvedValueOnce({ ownerId: 'u1', patId: 'pat-row-2', tenantId: 't1', teamIds: ['team-a', 'team-b'], scopes: ['write:memories'], scopeState: 'scoped' });
    await guard.canActivate(ctx({ url: '/api/memories', teamHeader: FOREIGN }).context);

    const k1 = trustedClientKey('pat', 'pat-row-1');
    const k2 = trustedClientKey('pat', 'pat-row-2');
    expect(k1).not.toBe(k2);
    expect(k1).toMatch(/^pat:[0-9a-f]{8}$/);
    expect(getTeamHeaderIgnoredCount(k1)).toBe(1);
    expect(getTeamHeaderIgnoredCount(k2)).toBe(1);
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('pat-row');
  });

  it('a JWT warn-mode request counts under the jwt key (a malformed or absent client claim is never used)', async () => {
    const jwt = { verifyBearer: jest.fn().mockResolvedValue({ userId: 'user-1', tenantId: 't1', azp: 'evil key!' }), verifySkillDistributionExecutionBearer: jest.fn().mockResolvedValue(null) };
    const prisma = {
      team: { findFirst: jest.fn().mockResolvedValue(null) },
      user: {
        findFirst: jest.fn().mockResolvedValue({
          status: 'active',
          tenant_users: [{ status: 'active', tenant: { id: 't1', status: 'active', mfa_required: false } }],
          team_members: [{ team_id: 'team-a', team: { tenant_id: 't1' } }, { team_id: 'team-b', team: { tenant_id: 't1' } }],
        }),
      },
    };
    const jwtGuard = new AuthGuard(jwt as any, { resolveBearer: jest.fn().mockResolvedValue(null) } as any, prisma as any, {} as any, { getAllAndOverride: jest.fn() } as unknown as Reflector);

    await jwtGuard.canActivate(ctx({ url: '/api/memories/search', teamHeader: FOREIGN }).context);

    expect(getTeamHeaderIgnoredCount('jwt')).toBe(1);
  });
});

describe('trusted client key counter bound', () => {
  let warnSpy: jest.SpyInstance;
  beforeEach(() => {
    resetTeamHeaderIgnoredCounts();
    warnSpy = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
  });
  afterEach(() => warnSpy.mockRestore());

  it('tracks at most 50 distinct keys; the 51st and later go to other (also in the log)', () => {
    for (let i = 0; i < MAX_TEAM_HEADER_CLIENT_KEYS; i++) recordTeamHeaderIgnored(`k${i}`);
    recordTeamHeaderIgnored('k-extra-1');
    recordTeamHeaderIgnored('k-extra-2');
    recordTeamHeaderIgnored('k0');

    expect(getTeamHeaderIgnoredCount('k-extra-1')).toBe(0);
    expect(getTeamHeaderIgnoredCount('other')).toBe(2);
    expect(getTeamHeaderIgnoredCount('k0')).toBe(2);
    expect(warnSpy.mock.calls[MAX_TEAM_HEADER_CLIENT_KEYS][1].data.clientKey).toBe('other');
  });
});
