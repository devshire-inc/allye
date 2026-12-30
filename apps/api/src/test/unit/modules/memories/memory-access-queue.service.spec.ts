import { EventEmitter } from 'node:events';
import { MemoryAccessQueueService, processSignalHost } from '../../../../modules/memories/memory-access-queue.service.js';
import {
  ACCESS_FLUSH_INTERVAL_MS,
  ACCESS_MAX_BATCH,
  ACCESS_MAX_CONTENTION_RETRIES,
  ACCESS_MAX_ENTRIES,
  ACCESS_MAX_ENTRIES_PER_READER,
  ACCESS_PER_READER_MEMORY_CAP,
  ACCESS_SHUTDOWN_TIMEOUT_MS,
} from '../../../../modules/memories/domain/limits.js';

const reader = (userId = 'u1', teamIds: string[] = ['t1']) => ({ userId, tenantId: 'ten1', teamIds });

type Batch = { id: string; count: number; lastAccessedAt: Date }[];

describe('MemoryAccessQueueService (AC-27)', () => {
  let repo: { applyAccessBatch: jest.Mock };
  let queue: MemoryAccessQueueService;

  const allApplied = async (_r: unknown, batch: Batch) => ({
    applied: batch.map((b) => b.id),
    contended: [] as string[],
  });

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    repo = { applyAccessBatch: jest.fn(allApplied) };
    queue = new MemoryAccessQueueService(repo as any);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('coalesces 100 reads of one memory by one reader into one increment of min(100, cap)', async () => {
    for (let i = 0; i < 100; i += 1) queue.record(reader(), ['m1']);
    await queue.flush();
    expect(repo.applyAccessBatch).toHaveBeenCalledTimes(1);
    const [r, batch] = repo.applyAccessBatch.mock.calls[0];
    expect(r).toEqual({ userId: 'u1', tenantId: 'ten1', teamIds: ['t1'] });
    expect(batch).toEqual([{ id: 'm1', count: ACCESS_PER_READER_MEMORY_CAP, lastAccessedAt: expect.any(Date) }]);
  });

  it('adds below the cap exactly and the cap resets with the next window', async () => {
    queue.record(reader(), ['m1', 'm2']);
    queue.record(reader(), ['m1']);
    await queue.flush();
    expect(repo.applyAccessBatch.mock.calls[0][1].map((b: any) => [b.id, b.count])).toEqual([
      ['m1', 2],
      ['m2', 1],
    ]);
    for (let i = 0; i < 20; i += 1) queue.record(reader(), ['m1']);
    await queue.flush();
    expect(repo.applyAccessBatch.mock.calls[1][1][0].count).toBe(ACCESS_PER_READER_MEMORY_CAP);
  });

  it('keeps readers apart (each flushed with its own visibility snapshot) and ignores team order', async () => {
    queue.record(reader('u1', ['a', 'b']), ['m1']);
    queue.record(reader('u1', ['b', 'a']), ['m1']);
    queue.record(reader('u2'), ['m1']);
    await queue.flush();
    expect(repo.applyAccessBatch).toHaveBeenCalledTimes(2);
    const byUser = Object.fromEntries(repo.applyAccessBatch.mock.calls.map(([r, b]) => [r.userId, b[0].count]));
    expect(byUser).toEqual({ u1: 2, u2: 1 });
  });

  it('keeps the latest read time of a coalesced entry', async () => {
    queue.record(reader(), ['m1']);
    jest.setSystemTime(new Date('2026-01-01T00:00:03.000Z'));
    queue.record(reader(), ['m1']);
    await queue.flush();
    expect(repo.applyAccessBatch.mock.calls[0][1][0].lastAccessedAt).toEqual(new Date('2026-01-01T00:00:03.000Z'));
  });

  it('record() is synchronous, never touches the database and returns before any flush', () => {
    repo.applyAccessBatch.mockImplementation(() => new Promise(() => undefined));
    const result = queue.record(reader(), ['m1', 'm2']);
    expect(result).toBeUndefined();
    expect(repo.applyAccessBatch).not.toHaveBeenCalled();
  });

  it('record() never throws, whatever it is given', () => {
    expect(() => queue.record(reader(), null as any)).not.toThrow();
    expect(() => queue.record(null as any, ['m1'])).not.toThrow();
    expect(() => queue.record(reader(), [])).not.toThrow();
    expect(queue.pendingSize).toBe(0);
  });

  it('caps the map: NEW keys are dropped and counted, existing keys keep coalescing', async () => {
    const readers = ACCESS_MAX_ENTRIES / ACCESS_MAX_ENTRIES_PER_READER;
    for (let r = 0; r < readers; r += 1) {
      const ids = Array.from({ length: ACCESS_MAX_ENTRIES_PER_READER }, (_, i) => `m${String(i).padStart(5, '0')}`);
      queue.record(reader(`r${r}`), ids);
    }
    expect(queue.pendingSize).toBe(ACCESS_MAX_ENTRIES);
    queue.record(reader('late'), ['new-1', 'new-2']);
    expect(queue.pendingSize).toBe(ACCESS_MAX_ENTRIES);
    queue.record(reader('r0'), ['m00000']);
    expect(queue.takeDropCount()).toBe(2);
    expect(queue.takeDropCount()).toBe(0);
    await queue.flush();
    const sent = repo.applyAccessBatch.mock.calls.filter(([r]) => r.userId === 'r0').flatMap(([, b]) => b as Batch);
    expect(sent.find((b) => b.id === 'm00000')!.count).toBe(2);
    expect(repo.applyAccessBatch.mock.calls.some(([r]) => r.userId === 'late')).toBe(false);
  });

  it('flushes in id order, in batches of at most ACCESS_MAX_BATCH', async () => {
    const ids = Array.from({ length: ACCESS_MAX_BATCH * 2 + 50 }, (_, i) => `m${String((i * 7919) % 10007).padStart(6, '0')}`);
    const shuffled = [...new Set(ids)].reverse();
    queue.record(reader(), shuffled);
    await queue.flush();
    const batches = repo.applyAccessBatch.mock.calls.map(([, b]) => (b as Batch).map((x) => x.id));
    expect(batches.every((b) => b.length <= ACCESS_MAX_BATCH)).toBe(true);
    const flat = batches.flat();
    expect(flat).toEqual([...flat].sort());
    expect(flat.length).toBe(shuffled.length);
  });

  it('puts rows locked by someone else back and drops them, counted, after the retry cap', async () => {
    repo.applyAccessBatch.mockImplementation(async (_r: unknown, batch: Batch) => ({
      applied: [],
      contended: batch.map((b) => b.id),
    }));
    queue.record(reader(), ['m1']);
    for (let i = 0; i < ACCESS_MAX_CONTENTION_RETRIES; i += 1) {
      await queue.flush();
      expect(queue.pendingSize).toBe(1);
      expect(queue.takeDropCount()).toBe(0);
    }
    await queue.flush();
    expect(queue.pendingSize).toBe(0);
    expect(queue.takeDropCount()).toBe(1);
    expect(repo.applyAccessBatch).toHaveBeenCalledTimes(ACCESS_MAX_CONTENTION_RETRIES + 1);
  });

  it('a skipped row is applied in a later window with its carried count', async () => {
    repo.applyAccessBatch
      .mockImplementationOnce(async (_r: unknown, b: Batch) => ({ applied: [], contended: b.map((x) => x.id) }))
      .mockImplementation(allApplied);
    queue.record(reader(), ['m1']);
    queue.record(reader(), ['m1']);
    await queue.flush();
    queue.record(reader(), ['m1']);
    await queue.flush();
    expect(repo.applyAccessBatch.mock.calls[1][1][0].count).toBe(3);
    expect(queue.pendingSize).toBe(0);
    expect(queue.takeDropCount()).toBe(0);
  });

  it('rows that are not visible to the reader are neither retried nor counted as drops', async () => {
    repo.applyAccessBatch.mockResolvedValue({ applied: [], contended: [] });
    queue.record(reader(), ['hidden']);
    await queue.flush();
    expect(queue.pendingSize).toBe(0);
    expect(queue.takeDropCount()).toBe(0);
  });

  it('a failing flush re-queues once, then drops with a count, and never throws', async () => {
    repo.applyAccessBatch.mockRejectedValue(new Error('db down'));
    queue.record(reader(), ['m1', 'm2']);
    await expect(queue.flush()).resolves.toBeUndefined();
    expect(queue.pendingSize).toBe(2);
    expect(queue.takeDropCount()).toBe(0);
    await expect(queue.flush()).resolves.toBeUndefined();
    expect(queue.pendingSize).toBe(0);
    expect(queue.takeDropCount()).toBe(2);
  });

  it('a retried batch merges with reads that arrived meanwhile, still under the cap', async () => {
    repo.applyAccessBatch.mockRejectedValueOnce(new Error('db')).mockImplementation(allApplied);
    for (let i = 0; i < 4; i += 1) queue.record(reader(), ['m1']);
    await queue.flush();
    for (let i = 0; i < 4; i += 1) queue.record(reader(), ['m1']);
    await queue.flush();
    expect(repo.applyAccessBatch.mock.calls[1][1][0].count).toBe(ACCESS_PER_READER_MEMORY_CAP);
  });

  it('does not run two flushes at once', async () => {
    let release!: () => void;
    repo.applyAccessBatch.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve({ applied: ['m1'], contended: [] }))),
    );
    queue.record(reader(), ['m1']);
    const first = queue.flush();
    const second = queue.flush();
    expect(repo.applyAccessBatch).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
  });

  it('flushes on the interval after init and stops on destroy', async () => {
    queue.onModuleInit();
    queue.record(reader(), ['m1']);
    await jest.advanceTimersByTimeAsync(ACCESS_FLUSH_INTERVAL_MS);
    expect(repo.applyAccessBatch).toHaveBeenCalledTimes(1);
    await queue.onModuleDestroy();
    queue.record(reader(), ['m2']);
    await jest.advanceTimersByTimeAsync(ACCESS_FLUSH_INTERVAL_MS * 2);
    expect(repo.applyAccessBatch).toHaveBeenCalledTimes(1);
  });

  it('flushes what is left on shutdown', async () => {
    queue.onModuleInit();
    queue.record(reader(), ['m1']);
    await queue.onModuleDestroy();
    expect(repo.applyAccessBatch).toHaveBeenCalledTimes(1);
  });

  it('shutdown never hangs: a stuck database is abandoned after the timeout and the rest is counted as dropped', async () => {
    repo.applyAccessBatch.mockImplementation(() => new Promise(() => undefined));
    queue.onModuleInit();
    queue.record(reader(), ['m1', 'm2']);
    let done = false;
    const destroying = queue.onModuleDestroy().then(() => {
      done = true;
    });
    await jest.advanceTimersByTimeAsync(ACCESS_SHUTDOWN_TIMEOUT_MS - 1);
    expect(done).toBe(false);
    await jest.advanceTimersByTimeAsync(2);
    await destroying;
    expect(done).toBe(true);
    expect(queue.takeDropCount()).toBe(2);
  });

  it('a failed shutdown flush drops (no retry window left) and counts', async () => {
    repo.applyAccessBatch.mockRejectedValue(new Error('db'));
    queue.record(reader(), ['m1']);
    await queue.onModuleDestroy();
    expect(queue.takeDropCount()).toBe(1);
    expect(queue.pendingSize).toBe(0);
  });

  it('logs by error class and ids/counts only, never the error message', async () => {
    const warn = jest.spyOn((queue as any).logger, 'warn').mockImplementation(() => undefined);
    repo.applyAccessBatch.mockRejectedValue(new Error('SECRET memory content'));
    queue.record(reader(), ['m1']);
    await queue.flush();
    expect(warn).toHaveBeenCalled();
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain('SECRET');
  });
  it('a per-reader entry sub-cap drops that reader\'s new keys (counted) without starving other readers', async () => {
    const greedy = Array.from({ length: ACCESS_MAX_ENTRIES_PER_READER + 10 }, (_, i) => `g${String(i).padStart(5, '0')}`);
    queue.record(reader('greedy'), greedy);
    expect(queue.pendingSize).toBe(ACCESS_MAX_ENTRIES_PER_READER);
    queue.record(reader('greedy'), ['g00000']); // existing key still coalesces
    queue.record(reader('other'), ['o1']);
    expect(queue.pendingSize).toBe(ACCESS_MAX_ENTRIES_PER_READER + 1);
    expect(queue.takeDropCount()).toBe(10);
    await queue.flush();
    // the sub-cap counter resets with the window
    queue.record(reader('greedy'), ['fresh']);
    expect(queue.pendingSize).toBe(1);
    expect(queue.takeDropCount()).toBe(0);
  });

  describe('signal handling (self-contained shutdown flush)', () => {
    class FakeHost extends EventEmitter {
      raised: string[] = [];
      raise = jest.fn((signal: string) => {
        this.raised.push(signal);
      });
      removeListener(event: string | symbol, listener: (...args: any[]) => void): this {
        return super.removeListener(event, listener);
      }
    }
    let host: FakeHost;
    let q: MemoryAccessQueueService;

    beforeEach(() => {
      host = new FakeHost();
      q = new MemoryAccessQueueService(repo as any, host as any);
      q.onModuleInit();
    });

    it('registers narrow SIGTERM and SIGINT listeners on the injected host', () => {
      expect(host.listenerCount('SIGTERM')).toBe(1);
      expect(host.listenerCount('SIGINT')).toBe(1);
    });

    it('SIGTERM flushes once, removes its listeners and re-raises the same signal (never exits)', async () => {
      const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as any);
      q.record(reader(), ['m1']);
      host.emit('SIGTERM', 'SIGTERM');
      await jest.advanceTimersByTimeAsync(0);
      expect(repo.applyAccessBatch).toHaveBeenCalledTimes(1);
      expect(host.raise).toHaveBeenCalledTimes(1);
      expect(host.raise).toHaveBeenCalledWith('SIGTERM');
      expect(host.listenerCount('SIGTERM')).toBe(0);
      expect(host.listenerCount('SIGINT')).toBe(0);
      expect(exit).not.toHaveBeenCalled();
      exit.mockRestore();
    });

    it('a second signal does not flush or re-raise twice', async () => {
      q.record(reader(), ['m1']);
      host.emit('SIGTERM', 'SIGTERM');
      host.emit('SIGINT', 'SIGINT');
      await jest.advanceTimersByTimeAsync(0);
      expect(repo.applyAccessBatch).toHaveBeenCalledTimes(1);
      expect(host.raise).toHaveBeenCalledTimes(1);
    });

    it('a stuck database is abandoned after the timeout and the signal is still re-raised', async () => {
      repo.applyAccessBatch.mockImplementation(() => new Promise(() => undefined));
      q.record(reader(), ['m1']);
      host.emit('SIGTERM', 'SIGTERM');
      await jest.advanceTimersByTimeAsync(ACCESS_SHUTDOWN_TIMEOUT_MS - 1);
      expect(host.raise).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(2);
      expect(host.raise).toHaveBeenCalledWith('SIGTERM');
      expect(q.takeDropCount()).toBe(1);
    });

    it('does nothing when Nest already closed the app, and destroy removes the listeners', async () => {
      await q.onModuleDestroy();
      expect(host.listenerCount('SIGTERM')).toBe(0);
      expect(host.listenerCount('SIGINT')).toBe(0);
      host.emit('SIGTERM', 'SIGTERM');
      await jest.advanceTimersByTimeAsync(0);
      expect(host.raise).not.toHaveBeenCalled();
    });

    it('registers nothing on the real process under NODE_ENV=test, and construction leaves its listener counts unchanged', () => {
      const before = [process.listenerCount('SIGTERM'), process.listenerCount('SIGINT')];
      const real = new MemoryAccessQueueService(repo as any);
      real.onModuleInit();
      expect([process.listenerCount('SIGTERM'), process.listenerCount('SIGINT')]).toEqual(before);
      expect(processSignalHost).toBeDefined();
    });
  });
});
