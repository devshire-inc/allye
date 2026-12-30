import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac } from 'node:crypto';

export const ACCOUNT_FAILURE_LIMIT = 10;
export const ACCOUNT_FAILURE_WINDOW_MS = 900_000;
export const ACCOUNT_FAILURE_MAX_KEYS = 10_000;

const DOMAIN = 'allye:account-failure:v1';

/**
 * Per-account failed-credential counter for login (ALY-99 D-09), independent of source IP.
 * In memory and approximate by design; the keys are HMACs, never the email.
 */
@Injectable()
export class AccountFailureLimiter {
  private readonly hmacKey: Buffer;
  private readonly failures = new Map<string, number[]>();

  constructor(configService: ConfigService) {
    const secret = configService.get<string>('ENCRYPTION_KEY')?.trim();
    if (!secret) {
      throw new Error('ENCRYPTION_KEY is required to key the account failure limiter');
    }
    this.hmacKey = createHmac('sha256', secret).update(DOMAIN).digest();
  }

  keyFor(email: string): string {
    const digest = createHmac('sha256', this.hmacKey).update(email.trim().toLowerCase()).digest('hex');
    return `acct:${digest}`;
  }

  isBlocked(email: string): boolean {
    const key = this.keyFor(email);
    return this.live(key, Date.now()).length > ACCOUNT_FAILURE_LIMIT;
  }

  recordFailure(email: string): void {
    const key = this.keyFor(email);
    const now = Date.now();
    const stamps = this.live(key, now);
    if (stamps.length === 0 && this.failures.size >= ACCOUNT_FAILURE_MAX_KEYS) {
      const oldest = this.failures.keys().next().value;
      if (oldest !== undefined) this.failures.delete(oldest);
    }
    stamps.push(now);
    this.failures.delete(key);
    this.failures.set(key, stamps);
  }

  clear(email: string): void {
    this.failures.delete(this.keyFor(email));
  }

  size(): number {
    return this.failures.size;
  }

  /** Timestamps still inside the window; drops the entry when none remain. */
  private live(key: string, now: number): number[] {
    const stamps = this.failures.get(key);
    if (!stamps) return [];
    const fresh = stamps.filter((t) => now - t < ACCOUNT_FAILURE_WINDOW_MS);
    if (fresh.length === 0) this.failures.delete(key);
    else if (fresh.length !== stamps.length) this.failures.set(key, fresh);
    return fresh;
  }
}
