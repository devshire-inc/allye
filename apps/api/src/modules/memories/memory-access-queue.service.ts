import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from "@nestjs/common";
import {
  ACCESS_FLUSH_INTERVAL_MS,
  ACCESS_MAX_BATCH,
  ACCESS_MAX_CONTENTION_RETRIES,
  ACCESS_MAX_ENTRIES,
  ACCESS_MAX_ENTRIES_PER_READER,
  ACCESS_MAX_ERROR_RETRIES,
  ACCESS_PER_READER_MEMORY_CAP,
  ACCESS_SHUTDOWN_TIMEOUT_MS,
  chunk,
} from "./domain/limits.js";
import { describeErrorSafely } from "./domain/safe-error.js";
import {
  AccessBatchEntry,
  AccessReader,
  MemoriesRepository,
} from "./infrastructure/memories.repository.js";

/** Where the shutdown signals come from and how one is re-raised; `process` by default, a fake in tests. */
export interface AccessSignalHost {
  on(signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown;
  removeListener(signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown;
  /** Re-raises the signal on this process so it terminates exactly as it would without our listener. */
  raise(signal: NodeJS.Signals): void;
}

export const ACCESS_SIGNAL_HOST = Symbol("ACCESS_SIGNAL_HOST");

export const processSignalHost: AccessSignalHost = {
  on: (signal, listener) => process.on(signal, listener),
  removeListener: (signal, listener) => process.removeListener(signal, listener),
  raise: (signal) => {
    process.kill(process.pid, signal);
  },
};

const SHUTDOWN_SIGNALS: NodeJS.Signals[] = ["SIGTERM", "SIGINT"];

interface QueuedAccess {
  reader: AccessReader;
  id: string;
  count: number;
  lastAccessedAt: number;
  /** Windows lost to a row lock held by someone else. */
  contentionRetries: number;
  /** Flushes lost to a database error. */
  errorRetries: number;
}

/**
 * In-process coalescing queue for access-count updates (ALY-36 AC-27, D-28).
 *
 * `record()` is synchronous, O(ids) and never touches the database, so a read
 * never waits on (or is failed by) the counter. A timer flushes the map every
 * window (`ACCESS_FLUSH_INTERVAL_MS`) through `applyAccessBatch`: an ordered
 * `FOR UPDATE SKIP LOCKED` restricted to what the READER can see, then
 * `access_count + n` and `last_accessed = GREATEST(...)`.
 *
 * Key = reader (user, tenant, sorted team snapshot) + memory id. The reader is
 * part of the key because the visibility fragment in SQL is evaluated per
 * reader, and because the per-reader cap needs a reader dimension. Every read
 * (any visible reader, own or a teammate's) counts, which is what keeps a team
 * memory read by a teammate out of retention (AC-21, D-07).
 *
 * Bounds: at most ACCESS_PER_READER_MEMORY_CAP reads per reader and memory per
 * window, at most ACCESS_MAX_ENTRIES keys (new keys beyond that are dropped and
 * counted), batches of ACCESS_MAX_BATCH. A batch that hits a row lock is carried
 * to the next window up to ACCESS_MAX_CONTENTION_RETRIES; a database error is
 * retried once. Every loss is counted (`takeDropCount`) and surfaced as
 * `accessQueueDrops` in the retention report.
 *
 * Accepted: a multi-instance deployment keeps one map per process, and a hard
 * kill loses the current window.
 *
 * Shutdown: src/main.ts does not call `app.enableShutdownHooks()`, so SIGTERM never
 * reaches `onModuleDestroy`. Enabling it app-wide changes shutdown for every provider
 * (open SSE connections can hold `server.close`, the Railway draining window is unknown),
 * so that decision belongs to the user and main.ts is left alone. Instead this provider
 * registers a NARROW SIGTERM/SIGINT listener: it runs the same bounded final flush once,
 * removes its own listeners and RE-RAISES the signal, so the process ends exactly as it
 * would without the listener. It never calls process.exit and never swallows the signal.
 * If Nest already closed the app (`closed`) it does nothing. Not registered on the real
 * `process` under NODE_ENV=test or jest (no listener leaks across tests).
 */
@Injectable()
export class MemoryAccessQueueService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MemoryAccessQueueService.name);
  private entries = new Map<string, QueuedAccess>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<void> | undefined;
  private closed = false;
  private signalHandled = false;
  private perReader = new Map<string, number>();
  private signalsOn = false;
  private drops = 0;
  /** Entries taken from the map by a flush and not yet settled (counted as lost if shutdown gives up). */
  private outstanding = 0;

  private readonly signalHost: AccessSignalHost;

  constructor(
    private readonly repo: MemoriesRepository,
    @Optional() @Inject(ACCESS_SIGNAL_HOST) signalHost?: AccessSignalHost,
  ) {
    this.signalHost = signalHost ?? processSignalHost;
  }

  /** Entries waiting for the next flush. */
  get pendingSize(): number {
    return this.entries.size;
  }

  /** Drops since the last call (the retention report reads and resets it). */
  takeDropCount(): number {
    const n = this.drops;
    this.drops = 0;
    return n;
  }

  onModuleInit(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.flush();
    }, ACCESS_FLUSH_INTERVAL_MS);
    this.timer.unref?.();
    this.registerSignals();
  }

  private registerSignals(): void {
    if (this.signalsOn) return;
    if (
      this.signalHost === processSignalHost &&
      (process.env.NODE_ENV === "test" || process.env.JEST_WORKER_ID !== undefined)
    ) {
      return;
    }
    for (const signal of SHUTDOWN_SIGNALS) this.signalHost.on(signal, this.onSignal);
    this.signalsOn = true;
  }

  private removeSignals(): void {
    if (!this.signalsOn) return;
    this.signalsOn = false;
    for (const signal of SHUTDOWN_SIGNALS) this.signalHost.removeListener(signal, this.onSignal);
  }

  private readonly onSignal = (signal: NodeJS.Signals): void => {
    if (this.signalHandled || this.closed) return;
    this.signalHandled = true;
    void this.onModuleDestroy().finally(() => {
      // Remove-then-raise: no loop even if other SIGTERM listeners exist.
      this.removeSignals();
      try {
        this.signalHost.raise(signal);
      } catch (err) {
        this.logger.warn(`access queue could not re-raise ${signal}: ${describeErrorSafely(err)}`);
      }
    });
  };

  async onModuleDestroy(): Promise<void> {
    if (!this.signalHandled) this.removeSignals();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.closed) return;
    this.closed = true;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"timeout">((resolve) => {
      timeout = setTimeout(() => resolve("timeout"), ACCESS_SHUTDOWN_TIMEOUT_MS);
    });
    try {
      const outcome = await Promise.race([this.drain(true).then(() => "done" as const), expired]);
      if (outcome === "timeout") {
        const lost = this.entries.size + this.outstanding;
        this.entries.clear();
        this.perReader.clear();
        this.outstanding = 0;
        this.drops += lost;
        this.logger.warn(`access queue shutdown flush timed out: dropped=${lost}`);
      }
    } catch (err) {
      this.logger.warn(`access queue shutdown flush failed: ${describeErrorSafely(err)}`);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  /**
   * Records that `reader` saw `memoryIds`. Never awaits, never throws.
   */
  record(reader: AccessReader, memoryIds: readonly string[]): void {
    try {
      if (this.closed || !reader || !Array.isArray(memoryIds) || memoryIds.length === 0) return;
      const teamIds = [...new Set(reader.teamIds ?? [])].sort();
      const readerKey = `${reader.userId}\u0000${reader.tenantId ?? ""}\u0000${teamIds.join(",")}`;
      const snapshot: AccessReader = { userId: reader.userId, tenantId: reader.tenantId ?? null, teamIds };
      const now = Date.now();
      for (const id of memoryIds) {
        if (typeof id !== "string" || id.length === 0) continue;
        const key = `${readerKey}\u0001${id}`;
        const existing = this.entries.get(key);
        if (existing) {
          existing.count = Math.min(existing.count + 1, ACCESS_PER_READER_MEMORY_CAP);
          existing.lastAccessedAt = Math.max(existing.lastAccessedAt, now);
          continue;
        }
        if (
          this.entries.size >= ACCESS_MAX_ENTRIES ||
          (this.perReader.get(readerKey) ?? 0) >= ACCESS_MAX_ENTRIES_PER_READER
        ) {
          this.drops += 1;
          continue;
        }
        this.perReader.set(readerKey, (this.perReader.get(readerKey) ?? 0) + 1);
        this.entries.set(key, {
          reader: snapshot,
          id,
          count: 1,
          lastAccessedAt: now,
          contentionRetries: 0,
          errorRetries: 0,
        });
      }
    } catch {
      // The response path must never see the counter fail.
    }
  }

  /** Flushes the map now; one flush at a time. Never rejects. */
  flush(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const run = this.drain(false)
      .catch((err) => {
        this.logger.warn(`access queue flush failed: ${describeErrorSafely(err)}`);
      })
      .finally(() => {
        if (this.inFlight === run) this.inFlight = undefined;
      });
    this.inFlight = run;
    return run;
  }

  private async drain(final: boolean): Promise<void> {
    if (final && this.inFlight) {
      await this.inFlight;
    }
    const taken = [...this.entries.values()];
    this.entries = new Map();
    this.perReader = new Map();
    if (taken.length === 0) return;
    this.outstanding += taken.length;

    const byReader = new Map<string, QueuedAccess[]>();
    for (const entry of taken) {
      const key = `${entry.reader.userId}\u0000${entry.reader.tenantId ?? ""}\u0000${entry.reader.teamIds.join(",")}`;
      const group = byReader.get(key);
      if (group) group.push(entry);
      else byReader.set(key, [entry]);
    }

    for (const group of byReader.values()) {
      group.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      for (const batch of chunk(group, ACCESS_MAX_BATCH)) {
        await this.flushBatch(batch, final);
      }
    }
  }

  private async flushBatch(batch: QueuedAccess[], finalFlush: boolean): Promise<void> {
    try {
      await this.flushBatchInner(batch, finalFlush);
    } finally {
      this.outstanding = Math.max(0, this.outstanding - batch.length);
    }
  }

  private async flushBatchInner(batch: QueuedAccess[], finalFlush: boolean): Promise<void> {
    // After shutdown began there is no later window: nothing is carried over.
    const final = finalFlush || this.closed;
    const reader = batch[0].reader;
    const payload: AccessBatchEntry[] = batch.map((e) => ({
      id: e.id,
      count: e.count,
      lastAccessedAt: new Date(e.lastAccessedAt),
    }));
    try {
      const result = await this.repo.applyAccessBatch(reader, payload);
      const contended = new Set(result.contended);
      let dropped = 0;
      for (const entry of batch) {
        if (!contended.has(entry.id)) continue;
        entry.contentionRetries += 1;
        if (final || entry.contentionRetries > ACCESS_MAX_CONTENTION_RETRIES) {
          dropped += 1;
        } else {
          this.requeue(entry);
        }
      }
      if (dropped > 0) {
        this.drops += dropped;
        this.logger.warn(`access queue dropped rows locked by writers: dropped=${dropped}`);
      }
    } catch (err) {
      let dropped = 0;
      for (const entry of batch) {
        entry.errorRetries += 1;
        if (final || entry.errorRetries > ACCESS_MAX_ERROR_RETRIES) {
          dropped += 1;
        } else {
          this.requeue(entry);
        }
      }
      if (dropped > 0) this.drops += dropped;
      this.logger.warn(
        `access queue flush failed: ${describeErrorSafely(err)} batch=${batch.length} dropped=${dropped}`,
      );
    }
  }

  /** Puts a carried entry back, merging with reads that arrived meanwhile (still capped). */
  private requeue(entry: QueuedAccess): void {
    const readerKey = `${entry.reader.userId}\u0000${entry.reader.tenantId ?? ""}\u0000${entry.reader.teamIds.join(",")}`;
    const key = `${readerKey}\u0001${entry.id}`;
    const current = this.entries.get(key);
    if (current) {
      current.count = Math.min(current.count + entry.count, ACCESS_PER_READER_MEMORY_CAP);
      current.lastAccessedAt = Math.max(current.lastAccessedAt, entry.lastAccessedAt);
      current.contentionRetries = Math.max(current.contentionRetries, entry.contentionRetries);
      current.errorRetries = Math.max(current.errorRetries, entry.errorRetries);
      return;
    }
    if (
      this.entries.size >= ACCESS_MAX_ENTRIES ||
      (this.perReader.get(readerKey) ?? 0) >= ACCESS_MAX_ENTRIES_PER_READER
    ) {
      this.drops += 1;
      return;
    }
    this.perReader.set(readerKey, (this.perReader.get(readerKey) ?? 0) + 1);
    this.entries.set(key, entry);
  }
}
