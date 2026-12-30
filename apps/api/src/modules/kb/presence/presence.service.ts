import { Injectable, Optional } from "@nestjs/common";
import { KbPresence } from "../kb.contract.js";
import { kbForbidden, kbLimitExceeded, kbNotFound } from "../kb.errors.js";
import { callerSlotKey, KbInFlightCounter, KB_SESSION_OPS_IN_FLIGHT_PER_USER } from "../limits/kb-in-flight.js";
import { KB_LIMIT_NAMES } from "../limits/kb-limits.js";
import { KbRateLimiter } from "../limits/kb-rate-limiter.js";
import { KbPageResolver } from "../pages/kb-page-resolver.js";
import type { KbPrincipal } from "../policy/kb-policy.types.js";
import { KB_PRESENCE_TTL_MS, KbPresenceStore } from "./presence-store.js";

/**
 * `POST pages/:page/presence` (AC-17, D-24). The actor is the principal built from the token, never
 * a body field. Order of D-04: resolve and read (KB_NOT_FOUND), write (KB_FORBIDDEN), then the
 * trashed page (KB_NOT_FOUND again: nobody edits a page in the trash). Nothing is written to the
 * database and no save ever consults presence. The store is per instance and best effort.
 */
@Injectable()
export class KbPresenceService {
  private readonly inFlight = new KbInFlightCounter();

  constructor(
    private readonly resolver: KbPageResolver,
    private readonly store: KbPresenceStore,
    /** Shared per-user rate (ALY-42.14): heartbeats and session closes spend the same `sessionOps` bucket. */
    @Optional() private readonly rates: KbRateLimiter = new KbRateLimiter(),
  ) {}

  /**
   * `caller` is the verified token's tenant and user (the slot key); `loadPrincipal` and everything
   * after it runs INSIDE the per-user in-flight slot, so the cap bounds the database reads too.
   */
  async heartbeat(
    caller: { tenantId: string; userId: string },
    loadPrincipal: () => Promise<KbPrincipal>,
    pageRef: unknown,
  ): Promise<KbPresence> {
    const key = callerSlotKey(caller);
    return this.inFlight.run(
      key,
      KB_SESSION_OPS_IN_FLIGHT_PER_USER,
      () =>
        kbLimitExceeded(KB_LIMIT_NAMES.concurrentWrites, {
          status: 429,
          headers: { "Retry-After": "1" },
          hint: "Too many presence calls are in progress. Retry shortly.",
        }),
      async () => {
        const principal = await loadPrincipal();
        const resolved = await this.resolver.resolveReadable(principal, pageRef);
        if (!resolved.capabilities.write) throw kbForbidden();
        if (resolved.page.deletedAt !== null) throw kbNotFound();
        await this.rates.consume(principal, "sessionOps", { hint: "Too many presence heartbeats. Retry shortly." });
        const editors = this.store.beat(principal.tenantId, resolved.page.id, principal.userId);
        return { page_id: resolved.page.id, editors, ttl_seconds: KB_PRESENCE_TTL_MS / 1000 };
      },
    );
  }
}
