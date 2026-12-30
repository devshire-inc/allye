import { HttpException, HttpStatus } from "@nestjs/common";

/**
 * The error table of Live requests (ALY-268 "Edge cases and errors", D-02). Every expected failure has its own code and a
 * fixed message; the body is `{code, message, retryAfter?}` (a lost race adds `by`). 4xx bodies pass through the global
 * filter unchanged; a 429 also sets Retry-After. Messages never carry a hash, a text or an id. One table, reused by the
 * api-reference.
 */
export const LIVE_REQUEST_ERRORS = {
  invalid_request: { status: HttpStatus.BAD_REQUEST, message: "The request does not match the contract." },
  not_found: { status: HttpStatus.NOT_FOUND, message: "Request not found." },
  run_not_found: { status: HttpStatus.NOT_FOUND, message: "Session not found." },
  interactive_session_required: { status: HttpStatus.FORBIDDEN, message: "Only a signed-in Allye session of the owner can answer." },
  already_answered: { status: HttpStatus.CONFLICT, message: "This request was already answered." },
  expired: { status: HttpStatus.GONE, message: "This request has expired." },
  hash_mismatch: { status: HttpStatus.CONFLICT, message: "The request does not match the one that was shown." },
  nonce_mismatch: { status: HttpStatus.FORBIDDEN, message: "The answer token does not match." },
  request_locked: { status: 423, message: "This request is locked after repeated mismatches." },
  invalid_answer: { status: HttpStatus.BAD_REQUEST, message: "The answer does not fit the request." },
  option_not_offered: { status: HttpStatus.FORBIDDEN, message: "This option is not offered for this request." },
  not_answered: { status: HttpStatus.CONFLICT, message: "This request has not been answered yet." },
  hash_conflict: { status: HttpStatus.CONFLICT, message: "A request for this call is already open with a different hash." },
  rate_limited: { status: HttpStatus.TOO_MANY_REQUESTS, message: "Too many requests; retry later." },
  not_answerable: { status: HttpStatus.CONFLICT, message: "This request cannot be answered from Allye." },
  push_not_configured: { status: HttpStatus.NOT_FOUND, message: "Push notifications are not configured." },
  invalid_subscription: { status: HttpStatus.BAD_REQUEST, message: "The push subscription is not valid." },
  // The one uppercase code (ALY-289 D-28): the app's shared reauthRequired matches a 403 with exactly this string.
  REAUTH_REQUIRED: { status: HttpStatus.FORBIDDEN, message: "Confirm your password or MFA code again to continue." },
} as const;

export type LiveRequestErrorCode = keyof typeof LIVE_REQUEST_ERRORS;

export interface LiveRequestErrorExtras {
  retryAfter?: number;
  by?: "terminal" | "allye";
  /** Replaces the fixed message (only where several causes share one code, e.g. the token classes of interactive_session_required). */
  message?: string;
}

export class LiveRequestError extends HttpException {
  readonly code: LiveRequestErrorCode;
  /** Applied as the Retry-After header by the global filter (429 only; numeric seconds). */
  readonly headers?: Record<string, string>;

  constructor(code: LiveRequestErrorCode, extras: LiveRequestErrorExtras = {}) {
    const { status, message: fixed } = LIVE_REQUEST_ERRORS[code];
    const message = extras.message ?? fixed;
    const body: Record<string, unknown> = { code, message };
    if (extras.retryAfter !== undefined) body.retryAfter = extras.retryAfter;
    if (extras.by !== undefined) body.by = extras.by;
    super(body, status);
    this.code = code;
    if (status === HttpStatus.TOO_MANY_REQUESTS && extras.retryAfter !== undefined) {
      this.headers = { "Retry-After": String(extras.retryAfter) };
    }
  }
}

export function rateLimited(retryAfterSeconds: number): LiveRequestError {
  const retryAfter = Math.min(3600, Math.max(1, Math.ceil(retryAfterSeconds)));
  return new LiveRequestError("rate_limited", { retryAfter });
}
