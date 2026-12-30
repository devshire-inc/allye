import { randomUUID } from "node:crypto";
import { Injectable, OnModuleInit, OnModuleDestroy } from "@nestjs/common";
import { Subject } from "rxjs";
import { LoggerService } from "../../common/logging/logger.service.js";
import { EventsRepository } from "./infrastructure/events.repository.js";
import { CreateSseEventDto } from "./dto/sse-event.dto.js";
import { SseEvent } from "./interfaces/sse-event.interface.js";

type EventCallback = (event: SseEvent) => void;
type SubscriptionUnsubscribe = { unsubscribe: () => void };

/** Open streams one user may hold; opening one more closes the user's oldest (ALY-202 BR-12, D-13). */
export const MAX_USER_STREAMS = 10;

type UserSubscriber = { callback: EventCallback; onEvict: () => void };

@Injectable()
export class EventsService implements OnModuleInit, OnModuleDestroy {
  /**
   * Map of tenant:team -> Set of event callbacks
   * Each callback is called when an event is emitted for that tenant/team
   */
  private readonly subscribers = new Map<string, Set<EventCallback>>();
  /**
   * Map of tenant:u:<userId> -> open user streams, oldest first (Set keeps insertion order).
   * Ephemeral events (never persisted) are delivered here; this is the seam a later bus plugs into.
   */
  private readonly userSubscribers = new Map<string, Set<UserSubscriber>>();
  private cleanupInterval: NodeJS.Timeout | null = null;

  constructor(private readonly repository: EventsRepository) {}

  onModuleInit() {
    // Start cleanup task every 5 minutes
    this.cleanupInterval = setInterval(() => {
      this.cleanupExpiredEvents().catch((error) => {
        LoggerService.logError("Error cleaning up expired events", { error: { message: String(error) } });
      });
    }, 5 * 60 * 1000); // 5 minutes
  }

  /**
   * Generate subscription key for tracking subscribers
   */
  private getSubscriptionKey(tenant_id: string, team_id: string): string {
    return `${tenant_id}:${team_id}`;
  }

  /** `tenant:u:<userId>` cannot collide with `tenant:<teamUuid>`. */
  private getUserKey(tenant_id: string, user_id: string): string {
    return `${tenant_id}:u:${user_id}`;
  }

  /**
   * Subscribe to a user's own channel. Keeps at most MAX_USER_STREAMS per user: opening one more
   * calls `onEvict` of that user's oldest subscription (which must close its stream) and drops it.
   */
  subscribeUser(
    tenant_id: string,
    user_id: string,
    callback: EventCallback,
    onEvict: () => void,
  ): SubscriptionUnsubscribe {
    const key = this.getUserKey(tenant_id, user_id);
    let subs = this.userSubscribers.get(key);
    if (!subs) {
      subs = new Set();
      this.userSubscribers.set(key, subs);
    }
    const entry: UserSubscriber = { callback, onEvict };
    const set = subs;
    set.add(entry);

    while (set.size > MAX_USER_STREAMS) {
      const oldest = set.values().next().value as UserSubscriber;
      set.delete(oldest);
      try {
        oldest.onEvict();
      } catch (error) {
        console.error(`[SSE] Error evicting user stream:`, error);
      }
    }

    return {
      unsubscribe: () => {
        set.delete(entry);
        if (set.size === 0 && this.userSubscribers.get(key) === set) {
          this.userSubscribers.delete(key);
        }
      },
    };
  }

  /** Users with at least one open local stream (targets of `live.resync` after a bus reconnect). */
  listUserRecipients(): Array<{ tenantId: string; userId: string }> {
    const out: Array<{ tenantId: string; userId: string }> = [];
    for (const [key, subs] of this.userSubscribers) {
      if (subs.size === 0) continue;
      const at = key.indexOf(":u:");
      if (at <= 0) continue;
      out.push({ tenantId: key.slice(0, at), userId: key.slice(at + 3) });
    }
    return out;
  }

  /**
   * Deliver an event to one user's open streams only. Never persisted (no sse_events row) and
   * never sent to the team channel (ALY-202 BR-06).
   */
  broadcastEphemeral(
    tenant_id: string,
    user_id: string,
    event_name: string,
    data: Record<string, any> = {},
  ): void {
    const subs = this.userSubscribers.get(this.getUserKey(tenant_id, user_id));
    if (!subs || subs.size === 0) return;

    const now = new Date();
    const event: SseEvent = {
      id: randomUUID(),
      event_type: event_name,
      payload: data,
      created_at: now,
      expires_at: now,
      tenant_id,
      team_id: "",
    };
    // Copy: a callback may close its stream and unsubscribe while we iterate.
    for (const { callback } of [...subs]) {
      try {
        callback({ ...event });
      } catch (error) {
        console.error(`[SSE] Error in subscriber callback:`, error);
      }
    }
  }

  /**
   * Subscribe to events for a specific tenant/team
   * Returns subscription object with unsubscribe method
   */
  subscribe(
    tenant_id: string,
    team_id: string,
    callback: EventCallback,
  ): SubscriptionUnsubscribe {
    const key = this.getSubscriptionKey(tenant_id, team_id);

    // Create set of subscribers if doesn't exist
    if (!this.subscribers.has(key)) {
      this.subscribers.set(key, new Set());
    }

    // Add callback to set
    const callbacks = this.subscribers.get(key)!;
    callbacks.add(callback);


    // Return unsubscribe function
    return {
      unsubscribe: () => {
        callbacks.delete(callback);

        // Clean up empty sets
        if (callbacks.size === 0) {
          this.subscribers.delete(key);
        }
      },
    };
  }

  /**
   * Emit an event - save to database and broadcast to all subscribers
   */
  async emitEvent(
    tenant_id: string,
    team_id: string,
    event_type: string,
    payload: Record<string, any> = {},
    ttlMinutes: number = 60,
  ): Promise<SseEvent> {
    const now = new Date();
    const expires_at = new Date(now.getTime() + ttlMinutes * 60 * 1000);

    // Create event in database
    const event = await this.repository.create({
      tenant_id,
      team_id,
      event_type,
      payload,
      expires_at,
    });

    // Broadcast to all connected subscribers
    this.broadcastEvent(tenant_id, team_id, event);

    return event;
  }

  /**
   * Broadcast event to all subscribers for a tenant/team
   */
  private broadcastEvent(
    tenant_id: string,
    team_id: string,
    event: SseEvent,
  ): void {
    const key = this.getSubscriptionKey(tenant_id, team_id);
    const callbacks = this.subscribers.get(key);

    if (!callbacks || callbacks.size === 0) {
      return;
    }

    // Call each subscriber callback
    callbacks.forEach((callback) => {
      try {
        callback({
          id: event.id,
          event_type: event.event_type,
          payload: event.payload,
          created_at: event.created_at,
          expires_at: event.expires_at,
          tenant_id: event.tenant_id,
          team_id: event.team_id,
        });
      } catch (error) {
        console.error(`[SSE] Error in subscriber callback:`, error);
      }
    });
  }

  /**
   * Poll for events - retrieve events from database for client polling
   */
  async pollEvents(
    tenant_id: string,
    team_id: string,
    since?: Date,
    limit: number = 100,
  ): Promise<SseEvent[]> {
    if (since) {
      return this.repository.findAfter(tenant_id, team_id, since, limit);
    }

    return this.repository.findByTenantAndTeam(tenant_id, team_id, undefined, limit);
  }

  /**
   * Clean up expired events from the database
   */
  async cleanupExpiredEvents(): Promise<number> {
    const deletedCount = await this.repository.deleteExpiredEvents();
    LoggerService.logDebug(`Cleaned up ${deletedCount} expired SSE events`);
    return deletedCount;
  }

  /**
   * Destroy service - cleanup interval
   */
  onModuleDestroy() {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
    }
    // Clear all subscribers
    this.subscribers.clear();
    this.userSubscribers.clear();
  }
}
