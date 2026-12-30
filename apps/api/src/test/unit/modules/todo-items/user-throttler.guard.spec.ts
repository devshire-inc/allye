import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { APP_GUARD } from '@nestjs/core';
import request from 'supertest';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { GlobalExceptionsFilter } from '../../../../common/http/exceptions.filter.js';
import { createValidationPipe } from '../../../../common/http/api-error.js';
import { TodoItemsController } from '../../../../modules/todo-items/todo-items.controller.js';
import { TodoItemsService } from '../../../../modules/todo-items/todo-items.service.js';
import { TodoPositionService } from '../../../../modules/todo-items/todo-position.service.js';
import { TodoChecklistService } from '../../../../modules/todo-items/todo-checklist.service.js';
import {
  TODO_WRITE_LIMITS,
  TODO_WRITE_LIMIT_KEY,
  TodoUserThrottlerGuard,
} from '../../../../modules/todo-items/user-throttler.guard.js';

/** AuthGuard double: the user comes from x-user (no header = 401), the IP is always the same. */
class HeaderAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const id = req.headers['x-user'];
    if (!id) throw new UnauthorizedException();
    req.user = { userId: String(id), tenantId: 't' };
    return true;
  }
}

const ID = '11111111-1111-4111-8111-111111111111';
const ITEM = '22222222-2222-4222-8222-222222222222';

describe('TodoUserThrottlerGuard (AC-21)', () => {
  let app: INestApplication;
  const positions = { move: jest.fn(async () => ({ todo: {}, renumbered: false })) };
  const checklist = {
    create: jest.fn(async () => ({ id: ITEM })),
    update: jest.fn(async () => ({ id: ITEM })),
    remove: jest.fn(async () => undefined),
    move: jest.fn(async () => ({ item: {}, order: [], renumbered: false })),
  };
  const service = { findAll: jest.fn(async () => []), findOne: jest.fn(async () => ({})) };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      // the real global limiter, keyed by IP under "default", is installed as the app does (APP_GUARD)
      imports: [ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 1000 }])],
      controllers: [TodoItemsController],
      providers: [
        { provide: APP_GUARD, useClass: ThrottlerGuard },
        { provide: TodoItemsService, useValue: service },
        { provide: TodoPositionService, useValue: positions },
        { provide: TodoChecklistService, useValue: checklist },
        TodoUserThrottlerGuard,
      ],
    })
      .overrideGuard(AuthGuard)
      .useClass(HeaderAuthGuard)
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
  });
  afterAll(async () => app.close());

  const as = (user: string) => ({
    move: () => request(app.getHttpServer()).post(`/todo-items/${ID}/move`).set('x-user', user).send({ beforeId: ITEM }),
    add: () => request(app.getHttpServer()).post(`/todo-items/${ID}/checklist`).set('x-user', user).send({ text: 'a' }),
    patch: () => request(app.getHttpServer()).patch(`/todo-items/${ID}/checklist/${ITEM}`).set('x-user', user).send({ done: true }),
    del: () => request(app.getHttpServer()).delete(`/todo-items/${ID}/checklist/${ITEM}`).set('x-user', user),
    itemMove: () =>
      request(app.getHttpServer()).post(`/todo-items/${ID}/checklist/${ITEM}/move`).set('x-user', user).send({ beforeId: ID }),
    list: () => request(app.getHttpServer()).get('/todo-items').set('x-user', user),
  });
  const spend = async (n: number, call: () => request.Test) => {
    for (let i = 0; i < n; i++) await call().expect((r) => expect(r.status).not.toBe(429));
  };

  it('limits are exactly 120 moves and 240 checklist writes per minute', () => {
    expect(TODO_WRITE_LIMITS.move).toEqual({ limit: 120, ttl: 60_000 });
    expect(TODO_WRITE_LIMITS.checklist).toEqual({ limit: 240, ttl: 60_000 });
    const meta = (name: keyof TodoItemsController) => Reflect.getMetadata(TODO_WRITE_LIMIT_KEY, TodoItemsController.prototype[name]);
    expect(meta('move')).toBe('move');
    for (const n of ['addChecklistItem', 'updateChecklistItem', 'removeChecklistItem', 'moveChecklistItem'] as const) {
      expect(meta(n)).toBe('checklist');
    }
  });

  it('user A: 121st move is 429 with numeric Retry-After and the standard body; user B (same IP) still succeeds', async () => {
    await spend(120, as('move-a').move);
    const res = await as('move-a').move().expect(429);
    expect(res.headers['retry-after']).toMatch(/^[1-9]\d{0,2}$/);
    expect(res.body.error.statusCode).toBe(429);
    expect(res.body.requestId === undefined || typeof res.body.requestId === 'string').toBe(true);
    expect(res.body.path).toContain('/move');
    await as('move-b').move().expect(200);
  });

  it('checklist writes: 240 pass across the four routes, the 241st is 429, another user is unaffected', async () => {
    const a = as('cl-a');
    await spend(60, a.add);
    await spend(60, a.patch);
    await spend(60, a.del);
    await spend(60, a.itemMove);
    for (const call of [a.add, a.patch, a.del, a.itemMove]) {
      const res = await call().expect(429);
      expect(res.headers['retry-after']).toMatch(/^\d+$/);
    }
    await as('cl-b').add().expect(201);
  });

  it('moves and checklist budgets are independent (both directions)', async () => {
    const a = as('indep');
    await spend(120, a.move);
    await a.move().expect(429);
    await a.add().expect(201); // move exhausted, checklist still open
    const b = as('indep2');
    await spend(240, b.add);
    await b.add().expect(429);
    await b.move().expect(200); // checklist exhausted, move still open
  });

  it('is keyed by userId, not by IP: same IP, two users, separate budgets', async () => {
    await spend(120, as('ip-a').move);
    await as('ip-a').move().expect(429);
    await as('ip-b').move().expect(200);
  });

  it('tracker is the userId and fails closed (401, nothing counted) without one', async () => {
    const guard = app.get(TodoUserThrottlerGuard) as any;
    await expect(guard.getTracker({ user: { userId: 'u-1' }, ip: '1.2.3.4' })).resolves.toBe('u-1');
    await expect(guard.getTracker({ ip: '1.2.3.4' })).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(guard.getTracker({ user: {}, ip: '1.2.3.4' })).rejects.toBeInstanceOf(UnauthorizedException);
    await request(app.getHttpServer()).post(`/todo-items/${ID}/move`).send({ beforeId: ITEM }).expect(401);
  });

  it('reads are not throttled by this guard', async () => {
    const a = as('reader');
    await spend(130, a.list);
    await a.list().expect(200);
  });

  it('does not touch the global limiter budget (default throttler keeps its own counters)', async () => {
    const res = await as('glob').move().expect(200);
    // the global guard's headers come from ITS config (limit 1000), unchanged by the 120/240 classes
    expect(res.headers['x-ratelimit-limit']).toBe('1000');
  });

  describe('sliding window (accepted hits only, injectable clock)', () => {
    let clock: number;
    let base: number;
    let guard: TodoUserThrottlerGuard;
    beforeEach(() => {
      guard = app.get(TodoUserThrottlerGuard);
      clock = Date.now() + 1_000_000;
      base = clock;
      guard.now = () => clock;
    });
    afterEach(() => {
      guard.now = () => Date.now();
    });

    it('rejected retries do not extend the block: recovers exactly ttl after the last ACCEPTED hit', async () => {
      const a = as('win-a');
      await spend(120, a.move); // all accepted at t=0
      for (let i = 0; i < 20; i++) {
        clock += 2_000; // hammering while rejected
        await a.move().expect(429);
      }
      clock = base + 59_999;
      await a.move().expect(429);
      clock = base + 60_001;
      await a.move().expect(200);
    });

    it('Retry-After is when the window next has room: t=0 hit, burst at t=55s, retry after the advertised wait succeeds', async () => {
      const a = as('win-b');
      await a.move().expect(200); // t=0
      clock += 55_000;
      await spend(119, a.move); // 120 in window
      const res = await a.move().expect(429);
      expect(res.headers['retry-after']).toBe('5'); // the t=0 hit leaves the window in 5 s
      clock += 5_000 + 1;
      await a.move().expect(200);
      await a.move().expect(429); // the burst is still inside the window
    });

    it('idle keys are removed', async () => {
      await as('idle-a').move().expect(200);
      expect(guard.trackedKeys).toBeGreaterThan(0);
      clock += 300_000;
      (guard as any).counter.sweep(60_000);
      expect(guard.trackedKeys).toBe(0);
    });
  });
});
