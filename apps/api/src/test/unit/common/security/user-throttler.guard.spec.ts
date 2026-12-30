import { Controller, ExecutionContext, Get, UseGuards } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ThrottlerStorageService } from '@nestjs/throttler';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { AgentRunsController } from '../../../../modules/agent-runs/agent-runs.controller.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { UserThrottlerGuard } from '../../../../common/security/user-throttler.guard.js';

/**
 * ALY-192 BR-07 / D-10: the key is decided in canActivate (verified API access token on an AuthGuard
 * handler, MCP delegation, else req.ip) and getTracker reads it. Never req.ips[0], never req.user.
 */
@Controller('probe')
class ProbeController {
  @Get('guarded')
  @UseGuards(AuthGuard)
  guarded() {}

  @Get('open')
  open() {}
}

@UseGuards(AuthGuard)
@Controller('class-guarded')
class ClassGuardedController {
  @Get()
  handler() {}
}

describe('UserThrottlerGuard', () => {
  let verifyBearer: jest.Mock;
  let guard: UserThrottlerGuard;
  let trackers: string[];

  beforeEach(async () => {
    verifyBearer = jest.fn();
    guard = new UserThrottlerGuard(
      [{ ttl: 60_000, limit: 100 }],
      new ThrottlerStorageService(),
      new Reflector(),
      { verifyBearer } as never,
    );
    await guard.onModuleInit();
    trackers = [];
    const getTracker = (guard as any).getTracker.bind(guard);
    (guard as any).commonOptions.getTracker = async (req: unknown) => {
      const tracker = await getTracker(req);
      trackers.push(tracker);
      return tracker;
    };
  });

  const contextFor = (req: Record<string, unknown>, classRef: Function, handler: Function): ExecutionContext => ({
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({ header: jest.fn() }) }),
    getClass: () => classRef,
    getHandler: () => handler,
  }) as unknown as ExecutionContext;

  async function trackerOf(req: Record<string, unknown>, classRef: Function = ProbeController, handler: Function = ProbeController.prototype.guarded) {
    await guard.canActivate(contextFor({ headers: {}, ...req }, classRef, handler));
    return trackers.pop();
  }

  it('keys a verified access token on an AuthGuard handler by its subject', async () => {
    verifyBearer.mockResolvedValue({ userId: 'user-123' });

    expect(await trackerOf({ headers: { authorization: 'Bearer good' }, ip: '10.0.0.1' })).toBe('user:user-123');
    expect(verifyBearer).toHaveBeenCalledWith('Bearer good');
  });

  it('sees AuthGuard declared on the class', async () => {
    verifyBearer.mockResolvedValue({ userId: 'user-9' });

    expect(await trackerOf({ headers: { authorization: 'Bearer good' }, ip: '10.0.0.1' }, ClassGuardedController, ClassGuardedController.prototype.handler))
      .toBe('user:user-9');
  });

  it('keys by IP, without verifying, on a handler without AuthGuard', async () => {
    expect(await trackerOf({ headers: { authorization: 'Bearer good' }, ip: '10.0.0.1' }, ProbeController, ProbeController.prototype.open))
      .toBe('ip:10.0.0.1');
    expect(verifyBearer).not.toHaveBeenCalled();
  });

  it('falls back to IP when verification throws', async () => {
    verifyBearer.mockRejectedValue(new Error('API_JWT_PRIVATE_KEY must be configured'));

    expect(await trackerOf({ headers: { authorization: 'Bearer bad' }, ip: '10.0.0.2' })).toBe('ip:10.0.0.2');
  });

  it('keys an MCP delegation by its user id', async () => {
    expect(await trackerOf({ mcpDelegation: { isMcpDelegation: true, userId: 'user-77' }, ip: '10.0.0.3' })).toBe('user:user-77');
    expect(verifyBearer).not.toHaveBeenCalled();
  });

  describe('hook credentials (ALY-193 BR-10, D-10, D-23)', () => {
    const HOOK = 'Bearer alyh_' + 'A'.repeat(43);

    it('keys an accepted hook request by its user id, without verifying the bearer', async () => {
      verifyBearer.mockResolvedValue({ userId: 'someone-else' });

      expect(await trackerOf({ headers: { authorization: HOOK }, hookPrincipal: { userId: 'hook-user-1' }, ip: '10.0.1.1' }))
        .toBe('user:hook-user-1');
      expect(verifyBearer).not.toHaveBeenCalled();
    });

    it.each([
      ['a recorded refusal', { hookRefusal: { reason: 'revoked' } }],
      ['no principal and no refusal', {}],
    ])('keys an alyh_ bearer with %s by IP and never verifies it', async (_label, extra) => {
      verifyBearer.mockResolvedValue({ userId: 'forged' });

      expect(await trackerOf({ headers: { authorization: HOOK }, ip: '10.0.1.2', ...extra })).toBe('ip:10.0.1.2');
      expect(verifyBearer).not.toHaveBeenCalled();
    });

    describe('agent runs ingest bucket (ALY-201 BR-16, D-15, AC-10)', () => {
      const ingest = AgentRunsController.prototype.ingest;
      const hookReq = (userId: string) => ({ headers: { authorization: HOOK }, hookPrincipal: { userId }, ip: '10.0.2.1' });

      it('keys an accepted hook principal on exactly POST /api/agent-runs/events as ingest:<userId>', async () => {
        expect(await trackerOf(hookReq('hook-user-1'), AgentRunsController, ingest)).toBe('ingest:hook-user-1');
        expect(verifyBearer).not.toHaveBeenCalled();
      });

      it('keeps user:<userId> for a hook principal on every other route', async () => {
        expect(await trackerOf(hookReq('hook-user-1'), ProbeController, ProbeController.prototype.guarded)).toBe('user:hook-user-1');
      });

      it('does not move a JWT or MCP caller of the ingest handler out of its shared bucket', async () => {
        verifyBearer.mockResolvedValue({ userId: 'user-5' });
        expect(await trackerOf({ headers: { authorization: 'Bearer good' }, ip: '10.0.2.2' }, AgentRunsController, ingest)).toBe('user:user-5');
        expect(await trackerOf({ mcpDelegation: { isMcpDelegation: true, userId: 'user-6' }, ip: '10.0.2.3' }, AgentRunsController, ingest)).toBe('user:user-6');
      });

      it('answers 429 with Retry-After above 360 a minute (ALY-216 AC-15) while the same user is still served on other routes', async () => {
        const logWarn = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
        try {
          const headers: Array<[string, unknown]> = [];
          const res = { header: (name: string, value: unknown) => headers.push([name, value]) };
          const ingestCtx = () => {
            const req = hookReq('hook-user-2');
            return {
            switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
            getClass: () => AgentRunsController,
            getHandler: () => ingest,
            } as unknown as ExecutionContext;
          };
          for (let i = 0; i < 360; i += 1) await expect(guard.canActivate(ingestCtx())).resolves.toBe(true);
          await expect(guard.canActivate(ingestCtx())).rejects.toMatchObject({ status: 429 });
          expect(headers.some(([name]) => String(name).toLowerCase() === 'retry-after')).toBe(true);

          // The same user's other calls are served from their own bucket: canActivate passes, not only the tracker.
          const otherCtx = (req: Record<string, unknown>) => ({
            switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
            getClass: () => ProbeController,
            getHandler: () => ProbeController.prototype.guarded,
          }) as unknown as ExecutionContext;
          verifyBearer.mockResolvedValue({ userId: 'hook-user-2' });
          await expect(guard.canActivate(otherCtx(hookReq('hook-user-2')))).resolves.toBe(true);
          await expect(guard.canActivate(otherCtx({ headers: { authorization: 'Bearer good' }, ip: '10.0.2.7' }))).resolves.toBe(true);
          await expect(guard.canActivate(otherCtx({ mcpDelegation: { isMcpDelegation: true, userId: 'hook-user-2' }, ip: '10.0.2.6' }))).resolves.toBe(true);
          await expect(guard.canActivate(ingestCtx())).rejects.toMatchObject({ status: 429 });

          expect(await trackerOf(hookReq('hook-user-2'), ProbeController, ProbeController.prototype.guarded)).toBe('user:hook-user-2');
          verifyBearer.mockResolvedValue({ userId: 'hook-user-2' });
          expect(await trackerOf({ headers: { authorization: 'Bearer good' }, ip: '10.0.2.9' })).toBe('user:hook-user-2');
          expect(await trackerOf({ mcpDelegation: { isMcpDelegation: true, userId: 'hook-user-2' }, ip: '10.0.2.8' })).toBe('user:hook-user-2');

          const limited = logWarn.mock.calls.filter(([message]) => message === 'rate_limit.exceeded');
          expect(limited.map(([, context]) => (context as { data: unknown }).data)).toEqual([
            { event: 'rate_limit.exceeded', keyKind: 'ingest' },
            { event: 'rate_limit.exceeded', keyKind: 'ingest' },
          ]);
          expect(JSON.stringify(logWarn.mock.calls)).not.toContain('hook-user-2');
        } finally {
          logWarn.mockRestore();
        }
      });
    });

    it('never verifies a request whose second raw Authorization header carries an alyh_ bearer', async () => {
      verifyBearer.mockResolvedValue({ userId: 'user-123' });

      expect(await trackerOf({
        headers: { authorization: 'Bearer good' },
        rawHeaders: ['Authorization', 'Bearer good', 'Authorization', HOOK],
        ip: '10.0.1.3',
      })).toBe('ip:10.0.1.3');
      expect(verifyBearer).not.toHaveBeenCalled();
    });
  });

  it('ignores req.user and the ?token= query (keyed by IP)', async () => {
    expect(await trackerOf({ user: { userId: 'user-456' }, query: { token: 'x' }, ip: '10.0.0.4' })).toBe('ip:10.0.0.4');
    expect(verifyBearer).not.toHaveBeenCalled();
  });

  it('uses req.ip, never the left-most entry of req.ips', async () => {
    expect(await trackerOf({ ip: '10.0.0.1', ips: ['172.16.0.1', '10.0.0.1'] })).toBe('ip:10.0.0.1');
  });

  it.each([
    ['2001:db8:1:2:3:4:5:6', 'ip:2001:db8:1:2::/64'],
    ['2001:DB8:0001:0002::9', 'ip:2001:db8:1:2::/64'],
    ['fe80::1%eth0', 'ip:fe80:0:0:0::/64'],
    ['::1', 'ip:0:0:0:0::/64'],
    ['::ffff:192.0.2.5', 'ip:192.0.2.5'],
    ['::ffff:c000:205', 'ip:192.0.2.5'],
    ['192.0.2.5', 'ip:192.0.2.5'],
    [undefined, 'ip:unknown'],
    ['not-an-ip', 'ip:unknown'],
  ])('normalizes %j to %j', async (ip, tracker) => {
    expect(await trackerOf({ ip })).toBe(tracker);
  });
});
