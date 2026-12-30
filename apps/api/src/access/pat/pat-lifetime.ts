/** ALY-213 D-06: a PAT created without an expiry lives this many days. */
export const PAT_DEFAULT_LIFETIME_DAYS = 90;

/** ALY-213 D-06: the longest lifetime a PAT may be created with; exactly this many days is accepted, one millisecond more is not. */
export const PAT_MAX_LIFETIME_DAYS = 365;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function patDefaultExpiry(now: number): Date {
  return new Date(now + PAT_DEFAULT_LIFETIME_DAYS * MS_PER_DAY);
}

export function exceedsPatMaxLifetime(expiresAtMs: number, now: number): boolean {
  return expiresAtMs - now > PAT_MAX_LIFETIME_DAYS * MS_PER_DAY;
}
