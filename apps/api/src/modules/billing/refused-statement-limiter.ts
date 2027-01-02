import { Injectable } from "@nestjs/common";
import { dcrSourceKey } from "../oauth/oauth-dcr-limits.middleware.js";

const WINDOW_MS = 15 * 60 * 1000;
export const MAX_REFUSED_STATEMENTS = 30;
/** Above this many addresses the oldest are forgotten, so the memory stays small. */
const MAX_ADDRESSES = 10_000;

/**
 * Counts refused statements for each network address (IPv6 by its /64), in memory. Only refused ones count: a statement with a valid
 * signature always passes, also from an address that somebody else uses for guesses (ALY-380 D-142).
 */
@Injectable()
export class RefusedStatementLimiter {
  private readonly windows = new Map<string, { startedAt: number; refused: number }>();

  /** Counts one refused statement. Returns how many seconds to wait when the address is over the limit, else null. */
  count(address: string | undefined, now: number = Date.now()): number | null {
    const key = dcrSourceKey(address);
    let window = this.windows.get(key);
    if (!window || now - window.startedAt >= WINDOW_MS) {
      // put at the end again, so that the first entry is always the oldest
      this.windows.delete(key);
      window = { startedAt: now, refused: 0 };
      this.windows.set(key, window);
      const [oldest] = this.windows.keys();
      if (this.windows.size > MAX_ADDRESSES) this.windows.delete(oldest);
    }
    window.refused += 1;
    return window.refused <= MAX_REFUSED_STATEMENTS ? null : Math.max(1, Math.ceil((window.startedAt + WINDOW_MS - now) / 1000));
  }
}
