import { Injectable } from "@nestjs/common";
import { LoggerService } from "../../../common/logging/logger.service.js";
import { kbLimitExceeded } from "../kb.errors.js";
import type { KbLimitName, KbSourceName } from "../kb.contract.js";
import { callerSlotKey } from "./kb-in-flight.js";
import { KbLimitsConfig } from "./kb-limits-config.js";
import type { KbEffectiveLimits } from "./kb-limits-config.js";

/**
 * Per-user and per-tenant rates of the knowledge base (ALY-42 D-19, BR-12, AC-34).
 *
 * WHY THIS EXISTS. The repository has no shared limiter: the global `ThrottlerModule` keys by IP
 * BEFORE authentication (the `@Throttle` decorators of the kb controllers are only a coarse per-client
 * net), and the other limiters (`GeminiRateLimiterService`, llm `RateLimiter`) are process-local too.
 * D-19 says "rates use the existing limiter": the existing limiter is process-local, so this module
 * adds the SAME kind of limiter, keyed by the AUTHENTICATED user and tenant, behind a port
 * (`KbRateStore`) so a shared store can replace it without touching a call site.
 *
 * WHAT IS PER INSTANCE. Everything in `InMemoryKbRateStore`: with N API instances a user can spend up
 * to N x the configured rate (the same property as every limiter in the repository). Daily and agent
 * caps are NOT here: they are counted from the tables by the save hooks (`kb-caps.hook.ts`) and are
 * exact across instances.
 *
 * KEYS. `kb:user:{tenant}:{user}:{bucket}` and `kb:tenant:{tenant}:{bucket}`. Both are checked and both
 * recorded in one synchronous step (no await between), so a refused call records nothing. The tenant
 * budget is the per-user rate times `tenantRateFactor`, so one noisy member cannot starve a tenant
 * alone but a whole tenant cannot flood an instance either. Agent and web calls of one user spend the
 * same budget: an agent acts as the user (D-21).
 *
 * WINDOW. Sliding window over `RATE_WINDOW_MS` kept as 12 counters of 5 s per key (bounded memory).
 *
 * MEMORY. At most `maxKeys` keys. A full scan prunes expired keys at most ONCE PER SLOT (5 s, tracked by
 * `lastPruneAt`), never per call; when the map is over `maxKeys` the least recently used key is evicted
 * in O(1) without a scan. Evictions are counted (`evictions`) and
 * reported in one WARN line at most once per minute (counts only).
 *
 * EXEMPTION. The migration source is exempt from the per-user RATES only (AC-34): `consume` returns
 * without recording. Size, depth, count and daily caps are never exempt.
 *
 * Call sites run AFTER the policy checks (authorization order of D-04) so an unauthorized caller cannot
 * burn, or learn anything from, a budget.
 */
export const RATE_WINDOW_MS = 60_000;

export type KbRateBucket =
  | "saves"
  | "creates"
  | "moves"
  | "restores"
  | "deletes"
  | "merges"
  | "sessionOps"
  | "uploads"
  | "attachmentReads"
  | "signBatches"
  | "searches";

/** `details.limit` answered when a bucket is spent (all registered in KB_LIMIT_NAME_LIST). */
export const KB_RATE_LIMIT_NAMES = {
  saves: "saves_per_minute",
  creates: "creates_per_minute",
  moves: "moves_per_minute",
  restores: "restores_per_minute",
  deletes: "deletes_per_minute",
  merges: "merges_per_minute",
  sessionOps: "session_ops_per_minute",
  uploads: "uploads_per_minute",
  attachmentReads: "attachment_reads_per_minute",
  signBatches: "attachment_reads_per_minute",
  searches: "searches_per_minute",
} as const satisfies Record<KbRateBucket, KbLimitName>;

const BUCKET_LIMIT_KEY: Readonly<Record<KbRateBucket, keyof KbEffectiveLimits>> = {
  saves: "savesPerMinute",
  creates: "createsPerMinute",
  moves: "movesPerMinute",
  restores: "restoresPerMinute",
  deletes: "deletesPerMinute",
  merges: "mergesPerMinute",
  sessionOps: "sessionOpsPerMinute",
  uploads: "uploadsPerMinute",
  attachmentReads: "attachmentReadsPerMinute",
  signBatches: "signBatchesPerMinute",
  searches: "searchesPerMinute",
};

/**
 * Weights (relative to a plain save of weight 1). A call spends `weight` units of its bucket:
 *  - a plain save 1; a link extraction pool call (a save whose text can carry links) +1;
 *  - a section write 2 (two isolated splits and the guard run);
 *  - a MERGED stale save 3 in `saves` (>= 3 plain saves, ALY-42.6 obligation) and 1 in `merges`, the
 *    CPU budget: at most `mergesPerMinute` merges of <= 250 ms main-thread CPU each per user per minute;
 *  - a version restore 2 and a trash restore 4 in `restores` (a restore re-checks caps and runs hooks
 *    under the space lock); a delete 2 in `deletes`;
 *  - a purge on demand 4 in `deletes` (ALY-158 BR-10: irreversible, runs every purge contributor under
 *    the space lock; no bucket of its own, the `deletesPerMinute` minimum is 4 so one purge always fits).
 */
export const KB_RATE_WEIGHTS = {
  save: 1,
  linkExtraction: 1,
  sectionWrite: 2,
  mergedSave: 3,
  versionRestore: 2,
  trashRestore: 4,
  trashDelete: 2,
  purge: 4,
} as const;

export interface KbRateEntry {
  readonly key: string;
  readonly limit: number;
}

export type KbRateDecision = { readonly ok: true } | { readonly ok: false; readonly retryAfterMs: number; readonly entry: string };

/** The store behind the limiter: swap it for a shared one (Redis, a table) without touching call sites. */
export abstract class KbRateStore {
  /**
   * Atomically checks every entry (`used + weight <= limit` within `windowMs`) and, only when all pass,
   * records `weight` on each. A refusal records nothing and names the first refused entry's key.
   */
  abstract consume(entries: readonly KbRateEntry[], weight: number, windowMs: number): Promise<KbRateDecision>;
}

const SLOTS = 12;

interface Counter {
  /** Slot index (floor(t / slotMs)) -> units, ascending. */
  slots: Array<[number, number]>;
}

export class InMemoryKbRateStore extends KbRateStore {
  private readonly counters = new Map<string, Counter>();
  private lastPruneAt = Number.NEGATIVE_INFINITY;
  private evicted = 0;
  private lastEvictionLogAt = Number.NEGATIVE_INFINITY;
  private evictedSinceLog = 0;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxKeys = 50_000,
  ) {
    super();
  }

  async consume(entries: readonly KbRateEntry[], weight: number, windowMs: number): Promise<KbRateDecision> {
    const slotMs = windowMs / SLOTS;
    const t = this.now();
    const nowIdx = Math.floor(t / slotMs);
    const firstValid = nowIdx - SLOTS + 1;
    if (t - this.lastPruneAt >= slotMs && this.counters.size > 0) {
      this.lastPruneAt = t;
      this.prune(firstValid);
    }

    for (const e of entries) {
      const used = this.usedOf(this.counters.get(e.key), firstValid);
      if (weight > e.limit || used + weight > e.limit) {
        return { ok: false, retryAfterMs: this.retryAfter(this.counters.get(e.key), firstValid, slotMs, t, e.limit, weight), entry: e.key };
      }
    }
    for (const e of entries) {
      let counter = this.counters.get(e.key);
      if (counter) this.counters.delete(e.key); // re-insert: Map order is the LRU order
      else counter = { slots: [] };
      counter.slots = counter.slots.filter(([idx]) => idx >= firstValid);
      const last = counter.slots[counter.slots.length - 1];
      if (last && last[0] === nowIdx) last[1] += weight;
      else counter.slots.push([nowIdx, weight]);
      this.counters.set(e.key, counter);
    }
    while (this.counters.size > this.maxKeys) {
      const oldest = this.counters.keys().next().value as string;
      this.counters.delete(oldest);
      this.evicted += 1;
      this.evictedSinceLog += 1;
    }
    if (this.evictedSinceLog > 0 && t - this.lastEvictionLogAt >= 60_000) {
      this.reportEvictions(t);
    }
    return { ok: true };
  }

  /** Keys evicted for lack of room since the start (observability; non zero means the bound was reached). */
  get evictions(): number {
    return this.evicted;
  }

  private reportEvictions(t: number): void {
    const count = this.evictedSinceLog;
    this.evictedSinceLog = 0;
    this.lastEvictionLogAt = t;
    try {
      LoggerService.logWarn("kb rate store evicted keys", {
        service: "InMemoryKbRateStore",
        method: "consume",
        data: { code: "KB_RATE_STORE_EVICTIONS", evicted: count, max_keys: this.maxKeys },
      });
    } catch {
      /* logging never changes the outcome */
    }
  }

  /** Keys currently held (tests, memory bound). */
  get size(): number {
    return this.counters.size;
  }

  private usedOf(counter: Counter | undefined, firstValid: number): number {
    if (!counter) return 0;
    let used = 0;
    for (const [idx, units] of counter.slots) if (idx >= firstValid) used += units;
    return used;
  }

  /** Time until enough old units leave the window for `weight` more to fit (at least 1 ms, at most the window). */
  private retryAfter(counter: Counter | undefined, firstValid: number, slotMs: number, t: number, limit: number, weight: number): number {
    if (!counter || weight > limit) return slotMs * SLOTS;
    let used = this.usedOf(counter, firstValid);
    for (const [idx, units] of counter.slots) {
      if (idx < firstValid) continue;
      used -= units;
      if (used + weight <= limit) return Math.max(1, (idx + SLOTS) * slotMs - t);
    }
    return slotMs * SLOTS;
  }

  private prune(firstValid: number): void {
    for (const [key, counter] of this.counters) {
      if (counter.slots.every(([idx]) => idx < firstValid)) this.counters.delete(key);
    }
  }
}

export interface KbRateConsumeOptions {
  /** Units to spend (default 1). */
  weight?: number;
  /** The write's channel (`SourceContext.source`); `migration` is exempt from the per-user rates (AC-34). */
  source?: KbSourceName;
  /** Overrides the computed `Retry-After` (a legacy fixed answer of a route). */
  retryAfterSeconds?: number;
  hint?: string;
}

@Injectable()
export class KbRateLimiter {
  constructor(
    private readonly store: KbRateStore = new InMemoryKbRateStore(),
    private readonly limits: KbLimitsConfig = new KbLimitsConfig(),
  ) {}

  /**
   * Spends `weight` of `bucket` for the caller and its tenant, or throws `KB_LIMIT_EXCEEDED` (429) naming
   * the bucket with `Retry-After` in whole seconds. An unauthenticated caller (no tenant or user id) is
   * a 401, never a shared key.
   */
  async consume(
    caller: { tenantId?: unknown; userId?: unknown },
    bucket: KbRateBucket,
    options: KbRateConsumeOptions = {},
  ): Promise<void> {
    if (options.source === "migration") return;
    const slot = callerSlotKey(caller); // throws 401 for a missing id
    const weight = options.weight ?? 1;
    if (!Number.isInteger(weight) || weight < 1) throw new Error("rate weight must be a positive integer");
    const values = this.limits.values;
    const userLimit = values[BUCKET_LIMIT_KEY[bucket]];
    const tenantLimit = userLimit * values.tenantRateFactor;
    const tenantId = (caller as { tenantId: string }).tenantId;
    const decision = await this.store.consume(
      [
        { key: `kb:user:${slot}:${bucket}`, limit: userLimit },
        { key: `kb:tenant:${tenantId}:${bucket}`, limit: tenantLimit },
      ],
      weight,
      RATE_WINDOW_MS,
    );
    if (decision.ok) return;
    const seconds = options.retryAfterSeconds ?? Math.min(60, Math.max(1, Math.ceil(decision.retryAfterMs / 1000)));
    const tenantScope = decision.entry.startsWith("kb:tenant:");
    throw kbLimitExceeded(KB_RATE_LIMIT_NAMES[bucket], {
      status: 429,
      headers: { "Retry-After": String(seconds) },
      hint: options.hint ?? "Too many requests. Retry shortly.",
      details: tenantScope ? { scope: "tenant" } : undefined,
    });
  }
}
