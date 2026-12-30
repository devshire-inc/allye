import { AsyncLocalStorage } from "node:async_hooks";

interface ClientIpStore {
  ip?: string;
}

const storage = new AsyncLocalStorage<ClientIpStore>();

/** Runs `fn` with the validated client IP (or none) readable anywhere downstream. */
export function runWithClientIp(ip: string | undefined, fn: () => void): void {
  storage.run({ ip }, fn);
}

/** The validated public client IP of the current request; undefined outside one. Never throws. */
export function getClientIp(): string | undefined {
  try {
    return storage.getStore()?.ip;
  } catch {
    return undefined;
  }
}
