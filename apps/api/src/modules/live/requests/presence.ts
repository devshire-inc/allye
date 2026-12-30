import { Injectable } from "@nestjs/common";

/**
 * Owner presence for Live requests (ALY-268.3, D-11). The port answers one question: has this user a connected Allye client
 * seen within the last N ms? The default implementation is an in-process registry of the owner's open SSE streams with a
 * last-seen time. With several API instances a stream may sit on another one: a registry miss means "not seen", which makes the
 * request not answerable (fail closed). The push subscriptions' last success is a second signal, read by the requests service
 * from the database, not here.
 */
export interface LivePresence {
  ownerSeenWithin(userId: string, withinMs: number): boolean;
}

export const LIVE_PRESENCE = Symbol("LIVE_PRESENCE");

export interface PresenceHandle {
  /** The stream is alive (call it on each heartbeat). */
  touch(): void;
  /** The stream closed. */
  release(): void;
}

type Clock = () => number;

@Injectable()
export class PresenceRegistry implements LivePresence {
  /** userId -> open streams (stream token -> last-seen epoch ms). */
  private readonly streams = new Map<string, Map<symbol, number>>();

  /** The time source; tests replace it (no real waiting). */
  now: Clock = Date.now;

  /** Registers one connected owner stream (interactive sessions only; the caller decides which). */
  register(userId: string): PresenceHandle {
    const token = Symbol("stream");
    let set = this.streams.get(userId);
    if (!set) {
      set = new Map();
      this.streams.set(userId, set);
    }
    set.set(token, this.now());
    return {
      touch: () => {
        const current = this.streams.get(userId);
        if (current?.has(token)) current.set(token, this.now());
      },
      release: () => {
        const current = this.streams.get(userId);
        if (!current) return;
        current.delete(token);
        if (current.size === 0) this.streams.delete(userId);
      },
    };
  }

  ownerSeenWithin(userId: string, withinMs: number): boolean {
    const set = this.streams.get(userId);
    if (!set) return false;
    const cutoff = this.now() - withinMs;
    for (const lastSeen of set.values()) if (lastSeen >= cutoff) return true;
    return false;
  }
}
