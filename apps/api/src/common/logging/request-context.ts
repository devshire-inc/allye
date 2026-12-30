import { AsyncLocalStorage } from "node:async_hooks";

export interface RequestNumbers {
  correlationId: string;
  requestId: string;
}

const storage = new AsyncLocalStorage<RequestNumbers>();

/** Runs `fn` with the numbers of one request readable anywhere downstream, also after waiting (ALY-337 BR-06). */
export function runWithRequestNumbers(numbers: RequestNumbers, fn: () => void): void {
  storage.run(numbers, fn);
}

/** The numbers of the current request; undefined outside one. */
export function getRequestNumbers(): RequestNumbers | undefined {
  return storage.getStore();
}

/**
 * Runs `fn`, and what it starts, outside every request: for a worker that many requests share, which would otherwise keep
 * the numbers of the request that happened to start it.
 */
export function runOutsideRequest(fn: () => void): void {
  storage.exit(fn);
}
