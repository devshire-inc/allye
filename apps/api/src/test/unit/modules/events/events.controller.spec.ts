import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, HttpStatus } from '@nestjs/common';
import { EventsController, SSE_HEARTBEAT_MS, STREAM_REVALIDATE_MS } from '../../../../modules/events/events.controller.js';
import { EventsService } from '../../../../modules/events/events.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { TenantSecurityGuard } from '../../../../access/permissions/guards/tenant-security.guard.js';

function activeUserRow(teamIds: string[], tenantStatus = 'active', userStatus = 'active') {
  return {
    status: userStatus,
    tenant_users: [{ status: 'active', tenant: { id: 'tenant-1', status: tenantStatus } }],
    team_members: teamIds.map((team_id) => ({ team_id, team: { tenant_id: 'tenant-1' } })),
  };
}

describe('EventsController', () => {
  let controller: EventsController;
  let service: Record<string, jest.Mock>;
  let prisma: { user: { findFirst: jest.Mock }; team: { findFirst: jest.Mock }; authPat: { findUnique: jest.Mock } };

  const mockReq = {
    user: { userId: 'user-1', tenantId: 'tenant-1', teamId: 'team-1' },
  };

  beforeEach(async () => {
    jest.useFakeTimers();

    service = {
      subscribe: jest.fn(),
      subscribeUser: jest.fn().mockReturnValue({ unsubscribe: jest.fn() }),
      pollEvents: jest.fn(),
    };

    prisma = {
      user: { findFirst: jest.fn().mockResolvedValue(activeUserRow(['team-1'])) },
      team: { findFirst: jest.fn().mockResolvedValue({ id: 'team-1' }) },
      authPat: { findUnique: jest.fn().mockResolvedValue({ expires_at: null }) },
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [EventsController],
      providers: [
        { provide: EventsService, useValue: service },
        { provide: PrismaService, useValue: prisma },
      ],
    })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(TenantSecurityGuard).useValue({ canActivate: () => true })
      .compile();

    controller = module.get<EventsController>(EventsController);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('stream', () => {
    it('should set SSE headers and subscribe to events', () => {
      const mockSubscription = { unsubscribe: jest.fn() };
      service.subscribe.mockReturnValue(mockSubscription);

      const handlers: Record<string, Function> = {};
      const mockRes = {
        setHeader: jest.fn(),
        flushHeaders: jest.fn(),
        write: jest.fn(),
        end: jest.fn(),
        on: jest.fn((event: string, handler: Function) => { handlers[event] = handler; }),
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };

      controller.stream(mockReq, mockRes as any);

      expect(mockRes.setHeader).toHaveBeenCalledWith('Content-Type', 'text/event-stream');
      expect(mockRes.setHeader).toHaveBeenCalledWith('Connection', 'keep-alive');
      expect(mockRes.flushHeaders).toHaveBeenCalled();
      expect(service.subscribe).toHaveBeenCalledWith('tenant-1', 'team-1', expect.any(Function));
      // Initial connection message
      expect(mockRes.write).toHaveBeenCalledWith(expect.stringContaining('connection-established'));

      // Clean up interval to prevent open handles
      handlers['close']();
    });

    it('subscribes the user channel too and closes both subscriptions together', () => {
      const teamSub = { unsubscribe: jest.fn() };
      const userSub = { unsubscribe: jest.fn() };
      service.subscribe.mockReturnValue(teamSub);
      service.subscribeUser.mockReturnValue(userSub);
      const handlers: Record<string, Function> = {};
      const res = {
        setHeader: jest.fn(), flushHeaders: jest.fn(), write: jest.fn(), end: jest.fn(),
        on: jest.fn((e: string, h: Function) => { handlers[e] = h; }),
        status: jest.fn().mockReturnThis(), json: jest.fn(),
      };

      controller.stream(mockReq, res as any);

      expect(service.subscribeUser).toHaveBeenCalledWith('tenant-1', 'user-1', expect.any(Function), expect.any(Function));
      handlers['close']();
      expect(teamSub.unsubscribe).toHaveBeenCalledTimes(1);
      expect(userSub.unsubscribe).toHaveBeenCalledTimes(1);
      expect(res.end).toHaveBeenCalledTimes(1);
    });

    it('closes the stream when the service evicts it (stream cap)', () => {
      const teamSub = { unsubscribe: jest.fn() };
      const userSub = { unsubscribe: jest.fn() };
      service.subscribe.mockReturnValue(teamSub);
      service.subscribeUser.mockReturnValue(userSub);
      const res = {
        setHeader: jest.fn(), flushHeaders: jest.fn(), write: jest.fn(), end: jest.fn(),
        on: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn(),
      };
      controller.stream(mockReq, res as any);

      const onEvict = service.subscribeUser.mock.calls[0][3] as () => void;
      onEvict();

      expect(teamSub.unsubscribe).toHaveBeenCalledTimes(1);
      expect(userSub.unsubscribe).toHaveBeenCalledTimes(1);
      expect(res.end).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('writes user-channel events as named SSE events', () => {
      service.subscribe.mockReturnValue({ unsubscribe: jest.fn() });
      const handlers: Record<string, Function> = {};
      const res = {
        setHeader: jest.fn(), flushHeaders: jest.fn(), write: jest.fn(), end: jest.fn(),
        on: jest.fn((e: string, h: Function) => { handlers[e] = h; }),
        status: jest.fn().mockReturnThis(), json: jest.fn(),
      };
      controller.stream(mockReq, res as any);
      const cb = service.subscribeUser.mock.calls[0][2] as (e: any) => void;

      cb({ id: 'e1', event_type: 'live.resync', payload: {} });

      expect(res.write).toHaveBeenCalledWith('event: live.resync\n');
      expect(res.write).toHaveBeenCalledWith('data: {}\n\n');
      handlers['close']();
    });

    it('coalesces live.run.updated per stream and delivers other live events unmerged (BR-07, D-04)', () => {
      service.subscribe.mockReturnValue({ unsubscribe: jest.fn() });
      const handlers: Record<string, Function> = {};
      const res = {
        setHeader: jest.fn(), flushHeaders: jest.fn(), write: jest.fn(), end: jest.fn(),
        on: jest.fn((e: string, h: Function) => { handlers[e] = h; }),
        status: jest.fn().mockReturnThis(), json: jest.fn(),
      };
      controller.stream(mockReq, res as any);
      const cb = service.subscribeUser.mock.calls[0][2] as (e: any) => void;
      const dataLines = () => res.write.mock.calls.map((c: any[]) => c[0] as string).filter((l) => l.startsWith('data: {"id"'));

      for (let i = 1; i <= 10; i++) cb({ id: `e${i}`, event_type: 'live.run.updated', payload: { id: 'r1', n: i } });
      expect(dataLines()).toEqual(['data: {"id":"r1","n":1}\n\n']);
      cb({ id: 'x', event_type: 'live.subagent.updated', payload: { runId: 'r1' } });
      expect(res.write).toHaveBeenCalledWith('event: live.subagent.updated\n');

      jest.advanceTimersByTime(1000);
      expect(dataLines()).toEqual(['data: {"id":"r1","n":1}\n\n', 'data: {"id":"r1","n":10}\n\n']);
      handlers['close']();
    });

    it('disposes the coalescer on close so no trailing message is written afterwards', () => {
      service.subscribe.mockReturnValue({ unsubscribe: jest.fn() });
      const handlers: Record<string, Function> = {};
      const res = {
        setHeader: jest.fn(), flushHeaders: jest.fn(), write: jest.fn(), end: jest.fn(),
        on: jest.fn((e: string, h: Function) => { handlers[e] = h; }),
        status: jest.fn().mockReturnThis(), json: jest.fn(),
      };
      controller.stream(mockReq, res as any);
      const cb = service.subscribeUser.mock.calls[0][2] as (e: any) => void;
      cb({ id: 'e1', event_type: 'live.run.updated', payload: { id: 'r1', n: 1 } });
      cb({ id: 'e2', event_type: 'live.run.updated', payload: { id: 'r1', n: 2 } });
      const before = res.write.mock.calls.length;

      handlers['close']();
      jest.advanceTimersByTime(5000);
      cb({ id: 'e3', event_type: 'live.run.updated', payload: { id: 'r1', n: 3 } });

      expect(res.write.mock.calls.length).toBe(before);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('requires a user id and does not subscribe when missing', () => {
      const res = {
        status: jest.fn().mockReturnThis(), json: jest.fn(), setHeader: jest.fn(),
        flushHeaders: jest.fn(), write: jest.fn(), end: jest.fn(), on: jest.fn(),
      };
      controller.stream({ user: { tenantId: 't', teamId: 'x' } }, res as any);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(service.subscribe).not.toHaveBeenCalled();
    });

    it('should return 400 when tenant_id is missing', () => {
      const reqNoTenant = { user: { tenantId: null, teamId: 'team-1' } };
      const mockRes = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
        setHeader: jest.fn(),
        flushHeaders: jest.fn(),
        write: jest.fn(),
        end: jest.fn(),
        on: jest.fn(),
      };

      controller.stream(reqNoTenant, mockRes as any);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(expect.objectContaining({
        statusCode: 400,
        message: expect.stringContaining('Missing'),
      }));
    });

    it('should clean up on close event', () => {
      const mockSubscription = { unsubscribe: jest.fn() };
      service.subscribe.mockReturnValue(mockSubscription);

      const handlers: Record<string, Function> = {};
      const mockRes = {
        setHeader: jest.fn(),
        flushHeaders: jest.fn(),
        write: jest.fn(),
        end: jest.fn(),
        on: jest.fn((event: string, handler: Function) => { handlers[event] = handler; }),
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };

      controller.stream(mockReq, mockRes as any);

      // Simulate close
      handlers['close']();
      expect(mockSubscription.unsubscribe).toHaveBeenCalled();
      expect(mockRes.end).toHaveBeenCalled();
    });
  });

  describe('stream heartbeat (ALY-200 AC-06, BR-07, D-07, NFR-02)', () => {
    function openHeartbeatStream() {
      const subscription = { unsubscribe: jest.fn() };
      service.subscribe.mockReturnValue(subscription);
      const handlers: Record<string, Function> = {};
      const res = {
        setHeader: jest.fn(),
        flushHeaders: jest.fn(),
        write: jest.fn(),
        end: jest.fn(),
        on: jest.fn((event: string, handler: Function) => { handlers[event] = handler; }),
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };
      controller.stream(mockReq, res as any);
      return { res, handlers };
    }

    function heartbeatWrites(res: { write: jest.Mock }): unknown[][] {
      return res.write.mock.calls.filter(
        ([chunk]) => typeof chunk === 'string' && chunk.startsWith(': heartbeat'),
      );
    }

    it('keeps the heartbeat interval at or below 30 s, well under the 125 s proxy read timeout', () => {
      expect(SSE_HEARTBEAT_MS).toBeLessThanOrEqual(30_000);
      expect(SSE_HEARTBEAT_MS).toBeGreaterThan(0);
    });

    it('writes no heartbeat before the interval and exactly one at it', () => {
      const { res, handlers } = openHeartbeatStream();

      jest.advanceTimersByTime(SSE_HEARTBEAT_MS - 1);
      expect(heartbeatWrites(res)).toHaveLength(0);

      jest.advanceTimersByTime(1);
      expect(heartbeatWrites(res)).toHaveLength(1);

      handlers['close']();
    });

    it('keeps the no-transform and no-buffering headers on the stream', () => {
      const { res, handlers } = openHeartbeatStream();

      expect(res.setHeader).toHaveBeenCalledWith('X-Accel-Buffering', 'no');
      expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', expect.stringContaining('no-transform'));

      handlers['close']();
    });
  });

  describe('stream lifetime (ALY-192 BR-11, AC-22, D-17)', () => {
    const NOW_MS = 1_800_000_000_000;

    function openStream(user: Record<string, unknown>) {
      const subscription = { unsubscribe: jest.fn() };
      service.subscribe.mockReturnValue(subscription);
      const handlers: Record<string, Function> = {};
      const res = {
        setHeader: jest.fn(),
        flushHeaders: jest.fn(),
        write: jest.fn(),
        end: jest.fn(),
        on: jest.fn((event: string, handler: Function) => { handlers[event] = handler; }),
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };
      controller.stream({ user: { userId: 'user-1', tenantId: 'tenant-1', teamId: 'team-1', ...user } }, res as any);
      return { res, subscription, handlers };
    }

    beforeEach(() => {
      jest.setSystemTime(NOW_MS);
    });

    it('closes a JWT stream exactly at its access token expiry', () => {
      const { res, subscription } = openStream({ exp: NOW_MS / 1000 + 600 });

      jest.advanceTimersByTime(600_000 - 1);
      expect(res.end).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);

      expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
      expect(res.end).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('closes at once when the token has already expired', () => {
      const { res } = openStream({ exp: NOW_MS / 1000 - 5 });

      jest.advanceTimersByTime(0);

      expect(res.end).toHaveBeenCalledTimes(1);
    });

    it.each<[string, Record<string, unknown>]>([
      ['a PAT stream (no exp)', { isPat: true }],
      ['a JWT principal without a finite exp', { exp: Number.NaN }],
      ['a non-numeric exp', { exp: '9999999999' }],
    ])('closes %s 15 minutes after it opens', (_label, user) => {
      const { res, subscription } = openStream(user);

      jest.advanceTimersByTime(15 * 60 * 1000 - 1);
      expect(res.end).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);

      expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
      expect(res.end).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it.each(['close', 'error'])('clears the expiry and heartbeat timers on %s and cleans up once', (event) => {
      const { res, subscription, handlers } = openStream({ exp: NOW_MS / 1000 + 600 });

      handlers[event]();
      handlers['close']();
      jest.advanceTimersByTime(15 * 60 * 1000);

      expect(jest.getTimerCount()).toBe(0);
      expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
      expect(res.end).toHaveBeenCalledTimes(1);
    });
  });

  describe('stream revalidation (ALY-99 AC-01, AC-03, D-03)', () => {
    function openStream(user: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
      service.subscribe.mockReturnValue({ unsubscribe: jest.fn() });
      const handlers: Record<string, Function> = {};
      const res = {
        setHeader: jest.fn(), flushHeaders: jest.fn(), write: jest.fn(), end: jest.fn(),
        on: jest.fn((e: string, h: Function) => { handlers[e] = h; }),
        status: jest.fn().mockReturnThis(), json: jest.fn(),
      };
      controller.stream(
        { user: { userId: 'user-1', tenantId: 'tenant-1', teamId: 'team-1', exp: Date.now() / 1000 + 86_400, ...user }, ...extra },
        res as any,
      );
      return { res, handlers };
    }
    const tick = (ms = STREAM_REVALIDATE_MS) => jest.advanceTimersByTimeAsync(ms);

    it('exports STREAM_REVALIDATE_MS as 60000', () => {
      expect(STREAM_REVALIDATE_MS).toBe(60000);
    });

    it('does not query anything before the first period (never at open)', () => {
      const { handlers } = openStream();
      expect(prisma.user.findFirst).not.toHaveBeenCalled();
      handlers['close']();
    });

    it('keeps the stream open while the member is still served, and re-checks each period', async () => {
      const { res, handlers } = openStream();
      await tick();
      await tick();
      expect(prisma.user.findFirst).toHaveBeenCalledTimes(2);
      expect(prisma.user.findFirst.mock.calls[0][0].where).toEqual({ id: 'user-1' });
      expect(prisma.user.findFirst.mock.calls[0][0].select.tenant_users.where).toEqual({ tenant_id: 'tenant-1', status: 'active' });
      expect(res.end).not.toHaveBeenCalled();
      handlers['close']();
    });

    it.each<[string, () => void]>([
      ['the user is deactivated', () => prisma.user.findFirst.mockResolvedValue(activeUserRow(['team-1'], 'active', 'inactive'))],
      ['the user is gone', () => prisma.user.findFirst.mockResolvedValue(null)],
      ['the tenant membership is gone', () => prisma.user.findFirst.mockResolvedValue({ ...activeUserRow(['team-1']), tenant_users: [] })],
      ['the tenant is suspended', () => prisma.user.findFirst.mockResolvedValue(activeUserRow(['team-1'], 'suspended'))],
      ['the member left the stream team', () => prisma.user.findFirst.mockResolvedValue(activeUserRow(['team-2']))],
      ['the stream team is soft-deleted', () => prisma.team.findFirst.mockResolvedValue(null)],
      ['the identity read throws (fail closed)', () => prisma.user.findFirst.mockRejectedValue(new Error('db down'))],
    ])('closes the stream and clears every timer when %s', async (_label, flip) => {
      const { res } = openStream();
      flip();
      await tick();
      expect(res.end).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('stays open when a refusal flips back before the deadline', async () => {
      const { res, handlers } = openStream();
      prisma.user.findFirst.mockResolvedValue(activeUserRow(['team-2']));
      await tick(STREAM_REVALIDATE_MS - 1);
      prisma.user.findFirst.mockResolvedValue(activeUserRow(['team-1']));
      await tick(1);
      expect(res.end).not.toHaveBeenCalled();
      handlers['close']();
    });

    it('is not delayed by a slow check: overlapping runs are skipped, and event writes continue', async () => {
      const { res, handlers } = openStream();
      let release: (v: unknown) => void = () => undefined;
      prisma.user.findFirst.mockReturnValue(new Promise((r) => { release = r; }));
      await tick(STREAM_REVALIDATE_MS * 3);
      expect(prisma.user.findFirst).toHaveBeenCalledTimes(1);
      const cb = service.subscribe.mock.calls[0][2] as (e: any) => void;
      cb({ id: 'e1', event_type: 'task.created', payload: {} });
      expect(res.write).toHaveBeenCalledWith('event: task.created\n');
      release(activeUserRow(['team-1']));
      await tick(0);
      handlers['close']();
    });

    it('does not run a check or end twice after the stream closed during a check', async () => {
      const { res, handlers } = openStream();
      let release: (v: unknown) => void = () => undefined;
      prisma.user.findFirst.mockReturnValue(new Promise((r) => { release = r; }));
      await tick();
      handlers['close']();
      release(null);
      await tick(0);
      expect(res.end).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('re-checks a PAT stream against its row and closes when it is deleted', async () => {
      const { res } = openStream({ isPat: true, patId: 'pat-1', exp: undefined });
      prisma.authPat.findUnique.mockResolvedValue(null);
      await tick();
      expect(prisma.authPat.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'pat-1' } }));
      expect(res.end).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('closes a PAT stream whose token has expired', async () => {
      const { res } = openStream({ isPat: true, patId: 'pat-1', exp: undefined });
      prisma.authPat.findUnique.mockResolvedValue({ expires_at: new Date(Date.now() + 30_000) });
      await tick(STREAM_REVALIDATE_MS);
      expect(res.end).toHaveBeenCalledTimes(1);
    });

    it('keeps a PAT stream open while the row is valid', async () => {
      const { res, handlers } = openStream({ isPat: true, patId: 'pat-1', exp: undefined });
      prisma.authPat.findUnique.mockResolvedValue({ expires_at: new Date(Date.now() + 3_600_000) });
      await tick();
      expect(res.end).not.toHaveBeenCalled();
      handlers['close']();
    });

    it('closes a PAT stream that carries no patId (cannot be re-checked)', async () => {
      const { res } = openStream({ isPat: true, exp: undefined });
      await tick();
      expect(res.end).toHaveBeenCalledTimes(1);
    });

    it('does not look up a PAT row for a JWT stream', async () => {
      const { handlers } = openStream();
      await tick();
      expect(prisma.authPat.findUnique).not.toHaveBeenCalled();
      handlers['close']();
    });
  });

  describe('poll', () => {
    it('should poll events with defaults', async () => {
      const events = [{ id: 'evt-1', type: 'task.created' }];
      service.pollEvents.mockResolvedValue(events);

      const result = await controller.poll(mockReq, undefined, '100');

      expect(service.pollEvents).toHaveBeenCalledWith('tenant-1', 'team-1', undefined, 100);
      expect(result).toEqual({
        statusCode: HttpStatus.OK,
        data: events,
        count: 1,
      });
    });

    it('should parse since date', async () => {
      service.pollEvents.mockResolvedValue([]);

      await controller.poll(mockReq, '2024-01-01T00:00:00Z', '50');

      expect(service.pollEvents).toHaveBeenCalledWith(
        'tenant-1', 'team-1',
        new Date('2024-01-01T00:00:00Z'),
        50,
      );
    });

    it('should clamp limit to 1000', async () => {
      service.pollEvents.mockResolvedValue([]);

      await controller.poll(mockReq, undefined, '5000');

      expect(service.pollEvents).toHaveBeenCalledWith('tenant-1', 'team-1', undefined, 1000);
    });

    it('should throw BadRequestException when tenant_id is missing', async () => {
      const reqNoTenant = { user: { tenantId: null, teamId: null } };

      await expect(controller.poll(reqNoTenant, undefined, '100'))
        .rejects.toThrow(BadRequestException);
    });
  });
});

describe('EventsController live texts per stream (ALY-257 D-26, D-23)', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  function open(user: Record<string, unknown>, texts?: { textsAllowed: jest.Mock }) {
    let push: (event: { event_type: string; payload: Record<string, unknown> }) => void = () => undefined;
    const service = {
      subscribe: jest.fn().mockReturnValue({ unsubscribe: jest.fn() }),
      subscribeUser: jest.fn((_t: string, _u: string, cb: typeof push) => {
        push = cb;
        return { unsubscribe: jest.fn() };
      }),
    };
    const written: string[] = [];
    const res = { setHeader: jest.fn(), flushHeaders: jest.fn(), write: jest.fn((chunk: string) => void written.push(chunk)), end: jest.fn(), on: jest.fn() };
    const controller = new EventsController(service as never, {} as never, texts as never);
    controller.stream({ user: { userId: 'user-1', tenantId: 'tenant-1', teamId: 'team-1', exp: Date.now() / 1000 + 600, ...user } }, res as never);
    return { push: (e: { event_type: string; payload: Record<string, unknown> }) => push(e), written };
  }
  const sub = { event_type: 'live.subagent.updated', payload: { runId: 'r', subagent: { id: 's', desc: 'secret desc words', summary: 'secret summary words', tool: 'Bash' } } };
  const tool = { event_type: 'live.tool', payload: { runId: 'r', subagentId: null, tool: 'Bash', activity: 'secret activity words', at: 'x' } };

  it('a PAT stream never receives desc, summary or activity, and never asks the setting', async () => {
    const texts = { textsAllowed: jest.fn().mockResolvedValue(true) };
    const { push, written } = open({ principal: 'pat', isPat: true }, texts);
    push(sub);
    push(tool);
    await jest.advanceTimersByTimeAsync(2000);
    const out = written.join('');
    expect(out).toContain('live.subagent.updated');
    expect(out).toContain('live.tool');
    expect(out).not.toContain('secret');
    expect(texts.textsAllowed).not.toHaveBeenCalled();
  });

  it('an interactive JWT stream gets the texts while Detailed Live is on, and loses them when it is off or the lookup throws', async () => {
    const on = open({ principal: 'jwt' }, { textsAllowed: jest.fn().mockResolvedValue(true) });
    on.push(sub);
    await jest.advanceTimersByTimeAsync(10);
    expect(on.written.join('')).toContain('secret desc words');

    for (const textsAllowed of [jest.fn().mockResolvedValue(false), jest.fn().mockRejectedValue(new Error('db'))]) {
      const off = open({ principal: 'jwt' }, { textsAllowed });
      off.push(sub);
      off.push(tool);
      await jest.advanceTimersByTimeAsync(10);
      expect(off.written.join('')).not.toContain('secret');
    }
  });

  it('fails closed when no texts provider exists', async () => {
    const { push, written } = open({ principal: 'jwt' });
    push(sub);
    await jest.advanceTimersByTimeAsync(10);
    expect(written.join('')).not.toContain('secret');
  });
});
