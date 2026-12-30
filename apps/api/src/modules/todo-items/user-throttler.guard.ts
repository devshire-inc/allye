import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  OnApplicationShutdown,
  OnModuleInit,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';

/** Limit classes of the todos write throttle (ALY-145 AC-21, BR-10, D-13): one counter per user and class. */
export const TODO_WRITE_LIMITS = {
  /** POST :id/move: per user across all todos. */
  move: { limit: 120, ttl: 60_000 },
  /** POST :id/checklist, PATCH/DELETE :id/checklist/:itemId, POST :id/checklist/:itemId/move. */
  checklist: { limit: 240, ttl: 60_000 },
} as const;

export type TodoWriteLimitClass = keyof typeof TODO_WRITE_LIMITS;

export const TODO_WRITE_LIMIT_KEY = 'todo-items:write-limit-class';

/** Marks a route with its limit class; only marked routes are throttled by TodoUserThrottlerGuard. */
export const TodoWriteThrottle = (limitClass: TodoWriteLimitClass) => SetMetadata(TODO_WRITE_LIMIT_KEY, limitClass);

/** 429 with a numeric-seconds Retry-After, rendered by GlobalExceptionsFilter (same shape as the llm limiter). */
export class TodoWriteRateLimitedException extends HttpException {
  readonly headers: Record<string, string>;

  constructor(retryAfterSeconds: number) {
    super('todos.rate_limited', HttpStatus.TOO_MANY_REQUESTS);
    this.headers = { 'Retry-After': String(Math.min(3600, Math.max(1, Math.ceil(retryAfterSeconds)))) };
  }
}

/**
 * Sliding window over the timestamps of ACCEPTED hits per key. Memory is bounded by active users: a key is deleted
 * when its window empties and idle keys are swept lazily; no timer per request.
 */
export class SlidingWindowCounter {
  private readonly hits = new Map<string, number[]>();
  private checks = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /** Records the hit and returns 0 when under `limit`; otherwise records nothing and returns seconds until room. */
  hit(key: string, limit: number, ttl: number): number {
    const now = this.now();
    if (++this.checks % 1000 === 0) this.sweep(ttl);
    const list = this.prune(key, now, ttl);
    if (list.length >= limit) {
      return Math.min(3600, Math.max(1, Math.ceil((list[list.length - limit] + ttl - now) / 1000)));
    }
    list.push(now);
    this.hits.set(key, list);
    return 0;
  }

  /** Remaining hits in the current window (for headers). */
  remaining(key: string, limit: number, ttl: number): number {
    return Math.max(0, limit - this.prune(key, this.now(), ttl).length);
  }

  sweep(ttl: number): void {
    const now = this.now();
    for (const key of [...this.hits.keys()]) this.prune(key, now, ttl);
  }

  get size(): number {
    return this.hits.size;
  }

  private prune(key: string, now: number, ttl: number): number[] {
    const list = this.hits.get(key) ?? [];
    let i = 0;
    while (i < list.length && list[i] <= now - ttl) i++;
    if (i > 0) list.splice(0, i);
    if (list.length === 0) this.hits.delete(key);
    return list;
  }
}

/**
 * Per-user throttle of the todos move and checklist writes (AC-21). It runs AFTER AuthGuard (class-level
 * @UseGuards order) and keys ONLY by the authenticated userId, never the IP: users behind one NAT do not share
 * a budget, and one user throttled does not affect another.
 *
 * Isolation from the global limiter: the app-wide ThrottlerModule is keyed by IP under the name "default".
 * This guard reads none of that metadata (no @Throttle) and owns a PRIVATE in-memory storage, so it neither
 * counts against nor changes the global budget. Keys carry the limit class, so checklist writes never spend
 * the move budget.
 *
 * Fail closed: without a userId there is no safe key (an IP or a shared bucket would punish or exempt the
 * wrong callers), so the request is answered 401 and nothing is counted.
 *
 * It does not extend ThrottlerGuard on purpose: that class injects the app-wide options and storage (and Nest
 * would inherit those constructor tokens), which would couple this guard to the IP-keyed global budget. It uses
 * its own sliding-window counter (below): only ACCEPTED hits are recorded, so a client that keeps retrying while
 * rejected is not extended, and Retry-After is exactly when the window next has room.
 * The counter is in memory.
 */
@Injectable()
export class TodoUserThrottlerGuard implements CanActivate, OnModuleInit, OnApplicationShutdown {
  /** Replaceable clock (tests drive it; default Date.now). Set before the first request. */
  now: () => number = () => Date.now();
  private readonly counter = new SlidingWindowCounter(() => this.now());
  private sweeper?: NodeJS.Timeout;

  constructor(private readonly reflector: Reflector) {}

  async getTracker(req: Record<string, any>): Promise<string> {
    const userId = req.user?.userId;
    if (typeof userId !== 'string' || userId.length === 0) throw new UnauthorizedException();
    return userId;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const limitClass = this.reflector.get<TodoWriteLimitClass | undefined>(TODO_WRITE_LIMIT_KEY, context.getHandler());
    if (!limitClass) return true;
    const { limit, ttl } = TODO_WRITE_LIMITS[limitClass];
    const http = context.switchToHttp();
    const req = http.getRequest();
    const res = http.getResponse();
    const tracker = await this.getTracker(req);
    const key = `todo-items:${limitClass}:${tracker}`;
    const retryAfter = this.counter.hit(key, limit, ttl);
    if (retryAfter > 0) throw new TodoWriteRateLimitedException(retryAfter);
    res.header('X-RateLimit-Limit-todo-writes', limit);
    res.header('X-RateLimit-Remaining-todo-writes', this.counter.remaining(key, limit, ttl));
    return true;
  }

  onModuleInit(): void {
    this.sweeper = setInterval(() => this.counter.sweep(60_000), 60_000);
    this.sweeper.unref();
  }

  /** Idle-key count, for tests. */
  get trackedKeys(): number {
    return this.counter.size;
  }

  onApplicationShutdown(): void {
    if (this.sweeper) clearInterval(this.sweeper);
  }
}
