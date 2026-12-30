import { isAxiosError, isCancel } from "axios";

import { RefreshTimeoutError } from "@/lib/token-refresh";

// The failures that are nobody's bug (ALY-280, AC-16, BR-09, D-40, D-41): each has its own English copy and is
// logged once. A leaf on purpose, as the session retry state uses it too and it enters the initial JS: its only
// imports are axios and the refresh module, guarded by v2/ui/errors/__tests__/failure-copy.test.ts. No Logger
// here: the caller passes the write. The copy never promises the user is still signed in. It lives in `lib`
// (ALY-286 D-02) so non-v2 code can use it; `v2/ui/errors/failure-copy.ts` re-exports it.

export type FailureKind = "timeout" | "network" | "session-unconfirmed";

export interface FailureCopy {
  title: string;
  message: string;
}

export const FAILURE_COPY: Readonly<Record<FailureKind, FailureCopy>> = {
  timeout: { title: "Allye took too long to respond.", message: "Try again in a moment." },
  network: { title: "Can't reach Allye.", message: "Check your connection and try again." },
  "session-unconfirmed": { title: "We couldn't confirm your session.", message: "Try again in a moment." },
};

/** axios also answers a browser abort with ECONNABORTED (adapters/xhr.js), and nothing timed out there. */
const BROWSER_ABORT_MESSAGE = "Request aborted";

function isTimeout(error: { code?: string; message: string }): boolean {
  return error.code === "ETIMEDOUT" || (error.code === "ECONNABORTED" && error.message !== BROWSER_ABORT_MESSAGE);
}

function isSessionOutageCode(code: unknown): boolean {
  return code === "AUTH_REFRESH_UNAVAILABLE" || code === "MFA_CHECK_UNAVAILABLE";
}

/** In `error.message.code` (the API's envelope, D-13) or at the top level, as `getAuthBridgeCode` reads them. */
function isSessionOutage(status: number, data: unknown): boolean {
  if (status < 500) return false;
  const body = data as { code?: unknown; error?: { message?: { code?: unknown } } } | null | undefined;
  return isSessionOutageCode(body?.error?.message?.code) || isSessionOutageCode(body?.code);
}

/** A request the caller itself cancelled (axios `CanceledError`, `ERR_CANCELED` or a fetch `AbortError`): no failure. */
function isCancellation(error: unknown): boolean {
  if (isCancel(error)) return true;
  if (typeof error !== "object" || error === null) return false;
  const { code, name } = error as { code?: unknown; name?: unknown };
  return code === "ERR_CANCELED" || name === "AbortError" || name === "CanceledError";
}

/**
 * Pure. A cancelled request is no failure (`null`, ALY-292 D-05), so it never gets the network copy; the caller
 * still checks a `KbApiError` first: KB keeps its own copy (D-41). A browser abort that axios reports as
 * `ECONNABORTED` ("Request aborted") stays `network`.
 */
export function classifyFailure(error: unknown): FailureKind | null {
  if (error instanceof RefreshTimeoutError) return "timeout";
  if (isCancellation(error)) return null;
  if (!isAxiosError(error)) return null;
  if (isTimeout(error)) return "timeout";
  if (!error.response) return "network";
  return isSessionOutage(error.response.status, error.response.data) ? "session-unconfirmed" : null;
}

// At most once per error object identity (display code may call toUserError on every render).
const loggedErrors = new WeakSet<object>();

/** Runs `write` unless this error object was logged already. A thrown non-object has no identity to remember. */
export function logOnce(error: unknown, write: () => void): void {
  if (typeof error === "object" && error !== null) {
    if (loggedErrors.has(error)) return;
    loggedErrors.add(error); // exactly one log, even if the logger itself throws
  }
  try {
    write();
  } catch {
    // logging must never break error handling
  }
}
