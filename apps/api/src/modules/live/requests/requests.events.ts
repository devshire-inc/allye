import { Inject, Injectable, Optional } from "@nestjs/common";
import { LiveBus } from "../live-bus.js";
import type { LiveRequestRow } from "../infrastructure/live-requests.repository.js";
import { LivePushService } from "../push/push.service.js";
import type { LiveRequestEventsPort } from "./requests.service.js";
import type { LiveQuestion, LiveRequestEvent, LiveRequestStateChange } from "./requests.types.js";
import type { LiveRequestNonce } from "./nonce.js";

/**
 * The `request` event of the owner's stream (ALY-268.7; AC-13, AC-15, AC-24, BR-03, D-02).
 *
 * Shape (exact, D-02): {id, runId, state, expiresAt, answerable, kind, tool, risk, phrase?, questions?, hash?, nonce?}.
 * - `nonce` and `hash` (ALY-268.14) only while the row is pending AND answerable and a nonce could be issued; the nonce is issued
 *   statelessly by LiveRequestNonce.issue(row), never stored or logged.
 * - `phrase` / `questions` only while pending AND answerable and the row still holds them. A row that left pending, or that is
 *   not answerable (no texts gate / Detailed Live off / no usable key), carries neither texts, hash nor nonce (BR-03, AC-24).
 * - A request that was never answerable is never announced (the service skips `opened` for it): it is never offered.
 * Recipient: LiveBus.publish(tenantId, userId, ...) is keyed by ONE user of ONE tenant (no team or tenant fan-out); the stream
 * additionally strips texts, hash and nonce on any non-interactive or Detailed-Live-off stream (live-coalescer.ts, D-23).
 */
export function buildRequestEvent(row: LiveRequestRow, nonce: Pick<LiveRequestNonce, "issue"> | null): LiveRequestEvent {
  const event: LiveRequestEvent = {
    id: row.id,
    runId: row.run_id,
    state: row.state,
    expiresAt: row.expires_at.toISOString(),
    answerable: row.answerable,
    kind: row.kind,
    tool: row.tool,
    risk: row.risk,
  };
  if (row.state !== "pending" || !row.answerable) return event;
  if (row.phrase !== null) event.phrase = row.phrase;
  if (Array.isArray(row.questions)) event.questions = row.questions as LiveQuestion[];
  const issued = nonce?.issue(row) ?? null;
  if (issued !== null) {
    // ALY-268.14: the hash is served under exactly the nonce's condition (a decision needs both).
    event.hash = row.hash;
    event.nonce = issued;
  }
  return event;
}

/** Publishes `request` events on the owner's live stream through the bus (cross-replica, one recipient). */
@Injectable()
export class LiveRequestEventsPublisher implements LiveRequestEventsPort {
  constructor(
    private readonly bus: LiveBus,
    @Optional() @Inject(LivePushService) private readonly push?: Pick<LivePushService, "notifyRequestOpened">,
  ) {}

  opened(tenantId: string, userId: string, event: LiveRequestEvent): Promise<void> {
    // ALY-268.9 AC-14: only the ids go to the push service (never a text), it is not awaited and it never throws.
    if (this.push && event.state === "pending" && event.answerable) {
      void this.push.notifyRequestOpened({ tenantId, userId, requestId: event.id, runId: event.runId }).catch(() => undefined);
    }
    return this.bus.publish(tenantId, userId, "request", { ...event });
  }

  stateChanged(tenantId: string, userId: string, change: LiveRequestStateChange): Promise<void> {
    return this.bus.publish(tenantId, userId, "request", { ...change });
  }
}
