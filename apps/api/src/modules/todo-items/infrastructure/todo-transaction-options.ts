/**
 * Interactive-transaction options of the per-owner advisory-lock writes (todo move, checklist writes). The Prisma
 * defaults (maxWait 2 s, timeout 5 s) are too tight when one user's requests queue on the lock.
 */
export const TODO_LOCK_TRANSACTION_OPTIONS = { maxWait: 5000, timeout: 20000 } as const;
