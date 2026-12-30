import { performance } from "node:perf_hooks";
import { Injectable } from "@nestjs/common";
import type { KbPresenceEditor } from "../kb.contract.js";

/** A presence entry expires this long after its last accepted heartbeat (AC-17, D-24). */
export const KB_PRESENCE_TTL_MS = 45_000;

export interface KbPresenceLimits {
  /** Pages one user shows presence on at the same time. */
  perUser: number;
  /** Editors shown on one page. */
  perPage: number;
  /** Entries of one tenant. */
  perTenant: number;
  /** Entries of the whole instance: the hard bound of the memory of this store. */
  global: number;
  /** A heartbeat of the same user and page sooner than this after the last accepted one is not stored. */
  minBeatIntervalMs: number;
}

export const KB_PRESENCE_LIMITS: Readonly<KbPresenceLimits> = Object.freeze({
  perUser: 20,
  perPage: 50,
  perTenant: 2_000,
  global: 20_000,
  minBeatIntervalMs: 2_000,
});

interface Entry {
  key: string;
  tenantId: string;
  pageKey: string;
  userKey: string;
  userId: string;
  /** Monotonic milliseconds: ordering, TTL and the minimum interval. */
  seenAt: number;
  /** Wall clock milliseconds, only for `last_seen_at` of the answer. */
  seenWall: number;
}

const SEP = "\u0000";

/**
 * In-memory presence of editors (ALY-42 AC-17, D-24). INSTANCE-LOCAL and BEST EFFORT: another
 * instance has its own store, a restart forgets everything, and nothing is ever written to the
 * database. A reader that is missing an editor only loses a hint; presence never gates a save.
 *
 * Keyed by tenant + page + user, so nothing crosses tenants or pages. Memory is bounded by
 * construction: `limits.global` entries at most, each with at most one slot in three indexes.
 * Every map is insertion ordered and an accepted heartbeat moves its entry to the END of every
 * index, so the FIRST element of any index is always the least recently refreshed one:
 *  - expired entries are swept from the front of the main map on every call (amortised O(1));
 *  - when a cap is reached the least recently refreshed entry of THAT scope is evicted (user, then
 *    page, then tenant, then the whole instance), which is deterministic for a given call sequence
 *    and clock. A single user can only ever evict its own oldest entries; the page, tenant and
 *    global evictions can drop another user's entry, who is back on its next heartbeat.
 * TIME: the TTL, the sweep, the ordering and the minimum interval use a MONOTONIC source
 * (`monotonic`, anchored to the wall clock at construction), so a wall clock step (NTP, manual)
 * can neither keep an entry alive nor expire a fresh one; `clock` (wall) only fills `last_seen_at`.
 * Both are plain fields so tests inject time. The defensive handling of a source that goes backwards
 * stays: such an entry is treated as expired once it is a full TTL ahead of the clock.
 *
 * ACCEPTED, ADVISORY LIMITS: (a) an editor whose write access was revoked stays in the list of the
 * others for up to one TTL (45 s); the list only carries user ids of people who could write this
 * page a moment ago. (b) Global eviction needs at least 10 tenants worth of entries at the
 * defaults (20000 / 2000); a tenant can only push out its own oldest entries first. Neither is an
 * authorization decision.
 */
@Injectable()
export class KbPresenceStore {
  /** Wall clock, for `last_seen_at` only. */
  clock: () => number = () => Date.now();
  /** Monotonic milliseconds for every duration. */
  monotonic: () => number = (() => {
    const anchor = Date.now();
    const origin = performance.now();
    return () => anchor + (performance.now() - origin);
  })();
  limits: KbPresenceLimits = { ...KB_PRESENCE_LIMITS };

  private readonly entries = new Map<string, Entry>();
  private readonly byUser = new Map<string, Set<string>>();
  private readonly byPage = new Map<string, Set<string>>();
  private readonly byTenant = new Map<string, Set<string>>();

  get size(): number {
    return this.entries.size;
  }

  /**
   * Records a heartbeat and returns the OTHER live editors of the page, most recently seen first
   * (ties by user id). Never throws.
   */
  beat(tenantId: string, pageId: string, userId: string): KbPresenceEditor[] {
    const now = this.monotonic();
    const wall = this.clock();
    this.sweep(now);
    const pageKey = `${tenantId}${SEP}${pageId}`;
    const userKey = `${tenantId}${SEP}${userId}`;
    const key = `${pageKey}${SEP}${userId}`;
    const existing = this.entries.get(key);
    if (existing) {
      const recent = now >= existing.seenAt && now - existing.seenAt < this.limits.minBeatIntervalMs;
      if (!recent) {
        this.unlink(existing);
        existing.seenAt = now;
        existing.seenWall = wall;
        this.link(existing);
      }
    } else {
      this.makeRoom(tenantId, pageKey, userKey);
      const entry: Entry = { key, tenantId, pageKey, userKey, userId, seenAt: now, seenWall: wall };
      this.link(entry);
    }
    return this.editorsOf(pageKey, userId, now);
  }

  /** Removes every expired entry now (also called by `beat`). */
  sweep(now: number = this.monotonic()): void {
    for (const entry of this.entries.values()) {
      if (!this.expired(entry, now)) break;
      this.unlink(entry);
    }
  }

  private expired(entry: Entry, now: number): boolean {
    // A seenAt far in the future (the source went backwards) is stale too.
    return now - entry.seenAt >= KB_PRESENCE_TTL_MS || entry.seenAt - now >= KB_PRESENCE_TTL_MS;
  }

  private editorsOf(pageKey: string, selfId: string, now: number): KbPresenceEditor[] {
    const out: Array<{ userId: string; seenAt: number; wall: number }> = [];
    for (const key of this.byPage.get(pageKey) ?? []) {
      const entry = this.entries.get(key);
      if (!entry || entry.userId === selfId || this.expired(entry, now)) continue;
      out.push({ userId: entry.userId, seenAt: entry.seenAt, wall: entry.seenWall });
    }
    out.sort((a, b) => b.seenAt - a.seenAt || (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
    return out.map((e) => ({ user_id: e.userId, last_seen_at: new Date(e.wall).toISOString() }));
  }

  private makeRoom(tenantId: string, pageKey: string, userKey: string): void {
    const scopes: Array<[Map<string, Set<string>>, string, number]> = [
      [this.byUser, userKey, this.limits.perUser],
      [this.byPage, pageKey, this.limits.perPage],
      [this.byTenant, tenantId, this.limits.perTenant],
    ];
    for (const [index, scope, cap] of scopes) {
      const set = index.get(scope);
      while (set && set.size >= Math.max(cap, 1)) this.evictFirst(set);
    }
    while (this.entries.size >= Math.max(this.limits.global, 1)) {
      const first = this.entries.values().next().value as Entry | undefined;
      if (!first) break;
      this.unlink(first);
    }
  }

  private evictFirst(set: Set<string>): void {
    const key = set.values().next().value as string | undefined;
    const entry = key === undefined ? undefined : this.entries.get(key);
    if (entry) this.unlink(entry);
    else if (key !== undefined) set.delete(key);
  }

  private link(entry: Entry): void {
    this.entries.set(entry.key, entry);
    for (const [index, scope] of [
      [this.byUser, entry.userKey],
      [this.byPage, entry.pageKey],
      [this.byTenant, entry.tenantId],
    ] as const) {
      let set = index.get(scope);
      if (!set) index.set(scope, (set = new Set()));
      set.add(entry.key);
    }
  }

  private unlink(entry: Entry): void {
    this.entries.delete(entry.key);
    for (const [index, scope] of [
      [this.byUser, entry.userKey],
      [this.byPage, entry.pageKey],
      [this.byTenant, entry.tenantId],
    ] as const) {
      const set = index.get(scope);
      if (!set) continue;
      set.delete(entry.key);
      if (set.size === 0) index.delete(scope);
    }
  }
}
