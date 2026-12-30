import { UnauthorizedException } from "@nestjs/common";

/**
 * Per-key in-flight counter for routes that hold a pooled connection while they wait (presence read,
 * session close). Per instance and best effort, like the other per-user slots of the module. The map
 * only holds keys with a call in flight, so it is bounded by the concurrent requests.
 */
export class KbInFlightCounter {
  private readonly counters = new Map<string, number>();

  async run<T>(key: string, cap: number, onFull: () => Error, fn: () => Promise<T>): Promise<T> {
    const current = this.counters.get(key) ?? 0;
    if (current >= cap) throw onFull();
    this.counters.set(key, current + 1);
    try {
      return await fn();
    } finally {
      const left = (this.counters.get(key) ?? 1) - 1;
      if (left <= 0) this.counters.delete(key);
      else this.counters.set(key, left);
    }
  }

  get size(): number {
    return this.counters.size;
  }
}

/** Presence reads and session closes of one caller in flight on one instance. */
export const KB_SESSION_OPS_IN_FLIGHT_PER_USER = 2;

/** Backlink and spec-page reads of one caller in flight on one instance (each is a joined, content-reading query). */
export const KB_LINK_READS_IN_FLIGHT_PER_USER = 4;

/** Attachment upload-url and complete calls of one caller in flight on one instance (a complete reads a staged object). */
export const KB_ATTACHMENT_OPS_IN_FLIGHT_PER_USER = 2;

/** Copies to another space of one caller in flight on one instance (each moves up to 50 objects and holds locks). */
export const KB_COPIES_IN_FLIGHT_PER_USER = 1;

/**
 * The slot key of a caller from the verified token's ids. Non-empty strings are required (a missing
 * id would otherwise share one slot between callers, or key on "undefined"): anything else is 401.
 */
export function callerSlotKey(caller: { tenantId?: unknown; userId?: unknown } | null | undefined): string {
  const { tenantId, userId } = caller ?? {};
  if (typeof tenantId !== "string" || tenantId.length === 0 || typeof userId !== "string" || userId.length === 0) {
    throw new UnauthorizedException();
  }
  return `${tenantId}:${userId}`;
}
