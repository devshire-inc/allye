import { isAxiosError, isCancel, type AxiosError } from "axios";

import { getAuthBridgeCode, type AuthBridgeErrorCode } from "@/lib/api/auth-bridge";
import { isElectron } from "@/lib/desktop";
import { extractApiErrorMessage, getHttpErrorMessage } from "@/lib/http-errors";
import { shellStrings } from "@/lib/kb-strings/shell";
import { PASSKEY_DEVICE_TEXTS, PasskeyDeviceError } from "@/lib/passkeys";
import {
  describeProjectsError,
  GENERIC_ERROR_DESCRIPTION,
  GENERIC_ERROR_TITLE,
  type ProjectsErrorContext,
} from "@/lib/projects/error-messages";
import { KbApiError } from "@/services/kb.service";
import { Logger } from "@/services/logger.service";

import { classifyFailure, FAILURE_COPY, logOnce, type FailureKind } from "./failure-copy";

// toUserError (ALY-69.11, AC-13, BR-07, D-09, D-10, D-12, D-13): one pure mapper from any thrown value
// to what the UI shows, composing the existing Projects / KB / validation.* copy. The only side effects are
// exactly one Logger.error for unexpected errors and one Logger.warn for the failures of `failure-copy`.
// Codes are read only from error.message.code (D-13).

export interface UserErrorLink {
  label: string;
  /** In-app router path (no basename). */
  path: string;
}

export interface UserError {
  title: string;
  /** Detail: the server's message when the title is mapped copy (D-10), or the generic hint. */
  message?: string;
  code?: string;
  status?: number;
  fields?: Record<string, string>;
  action?: UserErrorLink;
  links?: UserErrorLink[];
  /** Only set when `isUnexpected` (support needs it, known errors do not). */
  requestId?: string;
  isUnexpected: boolean;
}

export type UserErrorContext = ProjectsErrorContext;

const MAX_TEXT = 300;
const MAX_ID = 100;
const MAX_FIELDS = 20;

// Characters that can reorder or hide what an announcement or a label says, removed outright: the C1
// controls but NEL (U+0080-U+0084, U+0086-U+009F), the combining grapheme joiner (U+034F), the Arabic letter
// mark (U+061C), the Hangul fillers (U+115F, U+1160, U+3164, U+FFA0), the Mongolian vowel separator
// (U+180E), the zero-width space (U+200B), bidi embeddings and overrides (U+202A-U+202E), the word joiner and
// invisible operators (U+2060-U+2064), bidi isolates (U+2066-U+2069), the BOM (U+FEFF), the interlinear
// annotation characters (U+FFF9-U+FFFB) and the tag characters (U+E0000-U+E007F).
// Kept, because real text needs them: ZWNJ (U+200C, Persian), ZWJ (U+200D, emoji sequences), LRM / RLM
// (U+200E / U+200F, mixed-direction text) and the soft hyphen (U+00AD). One flat class, no nesting; the
// combining U+034F comes first, so it follows no character it could combine with (no-misleading-character-class).
const INVISIBLE =
  /[\u{34F}\u{80}-\u{84}\u{86}-\u{9F}\u{61C}\u{115F}\u{1160}\u{180E}\u{200B}\u{202A}-\u{202E}\u{2060}-\u{2064}\u{2066}-\u{2069}\u{3164}\u{FEFF}\u{FFA0}\u{FFF9}-\u{FFFB}\u{E0000}-\u{E007F}]/gu;
// Line breaks and C0 controls: each run becomes one space (NEL U+0085, LS U+2028 and PS U+2029 included).
// eslint-disable-next-line no-control-regex
const CONTROL_RUN = /[\u{0}-\u{1F}\u{7F}\u{85}\u{2028}\u{2029}]+/gu;

function clean(value: unknown, max = MAX_TEXT): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(INVISIBLE, "").replace(CONTROL_RUN, " ").trim();
  if (text.length === 0) return undefined;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// eslint-disable-next-line no-control-regex
const UNSAFE_PATH = /[\\\u0000-\u001f\u007f]/;

/** In-app router path: starts with a single "/", no backslash, no control characters. */
export function isSafeInAppPath(path: unknown): path is string {
  return typeof path === "string" && path.startsWith("/") && !path.startsWith("//") && !UNSAFE_PATH.test(path);
}

/**
 * Href for an in-app path (D-12 paths carry no basename). Web build: Vite `BASE_URL` (`/hq/`);
 * desktop build (`./`, hash routing): `#/path`. Non-root-relative or protocol-relative paths yield `#`.
 */
export function pathToHref(path: string): string {
  if (!isSafeInAppPath(path)) return "#";
  const base = import.meta.env.BASE_URL;
  if (base.startsWith("/")) return `${base.replace(/\/$/, "")}${path}`;
  return `#${path}`;
}

// i18n-key shaped text (e.g. `teams.not_found`) is never shown raw; `Request failed` is toKbApiError's
// placeholder when the body had no message.
const KEY_SHAPE = /^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$/i;

function usableServerText(value: unknown): string | undefined {
  const text = clean(value);
  if (!text || text === "Request failed" || KEY_SHAPE.test(text)) return undefined;
  return text;
}

/** D-13: the code is read only from response.data.error.message.code. */
function codeOf(error: { response?: { data?: unknown } }): string | undefined {
  const data = error.response?.data;
  if (typeof data !== "object" || data === null) return undefined;
  const inner = (data as { error?: unknown }).error;
  if (typeof inner !== "object" || inner === null) return undefined;
  const message = (inner as { message?: unknown }).message;
  if (typeof message !== "object" || message === null || Array.isArray(message)) return undefined;
  return clean((message as { code?: unknown }).code, MAX_ID);
}

// Auth bridge copy (ALY-228, BR-04, AC-03, AC-12). One English message per API code that says what to do next.
// Retry-type codes carry no path action: the screen's own Retry (ErrorState onRetry) is the next action.
const NEW_LINK_LABEL = "Request a new link";
const LINK_EXPIRED_COPY = "This link has expired or was already used. Request a new one.";

interface BridgeCopy {
  title: string;
  action?: "new-link" | "back-to-login";
}

const PASSKEY_REQUIRED_COPY = "Your organization requires two-step verification. Sign in with your passkey";

const BRIDGE_COPY: Partial<Record<AuthBridgeErrorCode, BridgeCopy>> = {
  LINK_EXPIRED: { title: LINK_EXPIRED_COPY, action: "new-link" },
  LINK_USED: { title: LINK_EXPIRED_COPY, action: "new-link" },
  LINK_INVALID_TYPE: { title: LINK_EXPIRED_COPY, action: "new-link" },
  MAIL_UNAVAILABLE: { title: "We could not send the email. Try again in a few minutes." },
  MAIL_RATE_LIMITED: { title: "Too many emails sent. Wait a few minutes and try again." },
  MFA_TICKET_INVALID: { title: "Your verification session expired. Sign in again.", action: "back-to-login" },
  MFA_CODE_INVALID: { title: "Invalid code. Please try again." },
  MFA_LOCKED: { title: "Too many wrong codes. Wait before you try again." },
  SUDO_SESSION_UNAVAILABLE: { title: "Sign in again to verify with your authenticator.", action: "back-to-login" },
  OAUTH_CODE_INVALID: { title: "We could not complete sign-in with that provider. Try again." },
  OAUTH_REDIRECT_NOT_ALLOWED: { title: "That sign-in destination is not allowed.", action: "back-to-login" },
  // The accept page offers the next step itself (ALY-332)
  INVITE_OTHER_PERSON: { title: "This invitation was sent to another person. Sign in with the account that received it." },
  INVITE_STEP_CHANGED: { title: "Your account changed since this page was opened. Load the invitation again." },
  INVITE_TENANT_GONE: { title: "This invitation is no longer valid because the organization was deleted." },
  CODE_INVALID: { title: "That code is not right or has expired" },
  INVITE_PENDING: { title: "Open the invitation in your e-mail first" },
  JOIN_PASS_INVALID: { title: "Your sign-in for this invitation has expired. Sign in again to join." },
  PASSKEY_INVALID: { title: PASSKEY_DEVICE_TEXTS.failed },
  PASSKEY_REQUIRED: { title: `${PASSKEY_REQUIRED_COPY}.` },
  PASSKEY_LIMIT: { title: "You can have up to 10 passkeys. Remove one first." },
  PASSKEY_LAST_FACTOR: { title: "Your organization requires two-step verification. Add another passkey or an authenticator app first." },
  PASSKEY_ALREADY_REGISTERED: { title: PASSKEY_DEVICE_TEXTS.registered },
};

// Sign-in with a code by e-mail: the same status says something else when a code is asked for and when it is entered.
const CODE_LIMIT_COPY: Readonly<Record<string, string>> = {
  "ask-sign-in-code": "Too many requests from your network. Try again in an hour, or use your password, Google or GitHub.",
  "enter-sign-in-code": "Too many tries. Wait a minute and try again.",
};

function signInCodeError(error: AxiosError, operation: string | undefined): UserError | null {
  const status = error.response?.status;
  if (!operation || !Object.hasOwn(CODE_LIMIT_COPY, operation)) return null;
  if (status === 429) return { title: CODE_LIMIT_COPY[operation], status, isUnexpected: false };
  if (status === 503) return { title: getHttpErrorMessage(502), message: "Try again in a moment.", status, isUnexpected: false };
  return null;
}

/** Where "Request a new link" leads: a reset link is requested on /forgot-password, the others from the login page. */
function newLinkPath(operation: string | undefined): string {
  return operation === "reset-password" ? "/forgot-password" : "/login";
}

function bridgeUserError(code: AuthBridgeErrorCode, status: number, ctx: UserErrorContext): UserError | null {
  if (code === "LINK_USED" && ctx.operation === "verify-email") {
    return {
      title: "Your email is already confirmed",
      code,
      status,
      action: { label: "Back to login", path: "/login" },
      isUnexpected: false,
    };
  }
  if (code === "PASSKEY_REQUIRED" && isElectron()) {
    return { title: `${PASSKEY_REQUIRED_COPY} in the browser, or add an authenticator app there first.`, code, status, isUnexpected: false };
  }
  const copy = BRIDGE_COPY[code];
  if (!copy) return null;
  const action =
    copy.action === "new-link"
      ? { label: NEW_LINK_LABEL, path: newLinkPath(ctx.operation) }
      : copy.action === "back-to-login"
        ? { label: "Back to login", path: "/login" }
        : undefined;
  return { title: copy.title, code, status, action, isUnexpected: false };
}

// Account deletion and export (ALY-246, D-90, BR-06): exact English copy per API code, never the server text.
const ACCOUNT_COPY: Readonly<Record<string, string>> = {
  ACCOUNT_DELETE_CONFIRMATION_MISMATCH: "The email you typed does not match your account email.",
  ACCOUNT_DELETE_SHARED_TENANT:
    "Your workspace still has other members or pending invitations. Remove them before deleting your account.",
  REAUTH_REQUIRED: "Confirm that it is you to continue.",
  TEAM_HEADER_REJECTED: "This was meant for a team you are no longer in. Check the selected team and try again.",
};

const EXPORT_THROTTLED = "You have requested too many exports.";

function plural(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** "45 seconds", "12 minutes", "1 hour 5 minutes": whole seconds rounded up, then the two largest units. */
function humanizeWait(totalSeconds: number): string {
  const seconds = Math.ceil(totalSeconds);
  if (seconds < 60) return plural(seconds, "second");
  const minutesTotal = Math.ceil(seconds / 60);
  if (minutesTotal < 60) return plural(minutesTotal, "minute");
  const hours = Math.floor(minutesTotal / 60);
  const minutes = minutesTotal % 60;
  return minutes === 0 ? plural(hours, "hour") : `${plural(hours, "hour")} ${plural(minutes, "minute")}`;
}

function waitSeconds(raw: unknown): number | undefined {
  const value = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** The export throttle answers 429 with `code` and `retryAfterSeconds` at the TOP level of the body (D-90). */
function exportThrottled(error: AxiosError): UserError | null {
  const data: unknown = error.response?.data;
  if (typeof data !== "object" || data === null) return null;
  const body = data as { code?: unknown; retryAfterSeconds?: unknown };
  if (body.code !== "EXPORT_RATE_LIMITED") return null;
  const seconds = waitSeconds(body.retryAfterSeconds) ?? waitSeconds(readHeader(error.response?.headers, "retry-after"));
  return {
    title: seconds === undefined ? `${EXPORT_THROTTLED} Try again later.` : `${EXPORT_THROTTLED} Try again in ${humanizeWait(seconds)}.`,
    code: "EXPORT_RATE_LIMITED",
    status: 429,
    isUnexpected: false,
  };
}

function isCancelled(error: unknown): boolean {
  if (isCancel(error)) return true;
  if (typeof error !== "object" || error === null) return false;
  const named = error as { name?: unknown; code?: unknown };
  return named.name === "AbortError" || named.name === "CanceledError" || named.code === "ERR_CANCELED";
}

function readHeader(headers: unknown, name: string): string | undefined {
  if (typeof headers !== "object" || headers === null) return undefined;
  const bag = headers as { get?: unknown } & Record<string, unknown>;
  const raw = typeof bag.get === "function" ? (bag.get as (n: string) => unknown)(name) : bag[name];
  return clean(raw, MAX_ID);
}

function requestIdOf(error: unknown): string | undefined {
  if (!isAxiosError(error)) return undefined;
  const fromHeader = readHeader(error.response?.headers, "x-request-id");
  if (fromHeader) return fromHeader;
  const data: unknown = error.response?.data;
  if (typeof data === "object" && data !== null) {
    return clean((data as { requestId?: unknown }).requestId, MAX_ID);
  }
  return undefined;
}

/** What a log may say about the request: never the query, the body or the headers. */
function requestFields(error: unknown): { url?: string; method?: string } {
  if (!isAxiosError(error)) return {};
  return { url: clean(error.config?.url?.split(/[?#]/)[0], 200), method: clean(error.config?.method, 20) };
}

interface LogState {
  logged: boolean;
}

function unexpected(
  error: unknown,
  ctx: UserErrorContext,
  state: LogState,
  status?: number,
  code?: string,
): UserError {
  const requestId = requestIdOf(error);
  // Never pass the raw error: an AxiosError carries request config (body, auth headers).
  const safe =
    error instanceof Error ? Object.assign(new Error(clean(error.message) ?? "Error"), { name: clean(error.name, MAX_ID) ?? "Error" }) : undefined;
  if (!state.logged) {
    state.logged = true;
    logOnce(error, () =>
      Logger.error("[v2] unexpected error", safe, {
        operation: clean(ctx.operation, MAX_ID),
        projectKey: clean(ctx.projectKey, MAX_ID),
        entityKey: clean(ctx.entityKey, MAX_ID),
        specKey: clean(ctx.specKey, MAX_ID),
        status,
        code,
        ...requestFields(error),
        requestId,
      }),
    );
  }
  return {
    title: GENERIC_ERROR_TITLE,
    message: GENERIC_ERROR_DESCRIPTION,
    code,
    status,
    requestId,
    isUnexpected: true,
  };
}

/** A failure of `failure-copy`: its own copy, one warning, and no request id for the user (known errors carry none). */
function expectedFailure(kind: FailureKind, error: unknown): UserError {
  const axiosError = isAxiosError(error) ? error : undefined;
  const response = axiosError?.response;
  const status = response?.status;
  // A refresh outage names its code in either envelope, as the auth bridge codes do.
  const code = response && (codeOf({ response }) ?? clean((response.data as { code?: unknown } | null)?.code, MAX_ID));
  logOnce(error, () =>
    Logger.warn(`[v2] ${kind} failure`, {
      status,
      code: code ?? clean(axiosError?.code, MAX_ID),
      ...requestFields(error),
      requestId: requestIdOf(error),
    }),
  );
  return { ...FAILURE_COPY[kind], code, status, isUnexpected: false };
}

function kbCopy(code: string | null | undefined): string | undefined {
  if (!code || !code.startsWith("KB_") || !Object.hasOwn(shellStrings.errors, code)) return undefined;
  const copy: unknown = (shellStrings.errors as Record<string, unknown>)[code];
  return typeof copy === "string" ? copy : undefined;
}

function sameText(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function withDetail(base: UserError, detail: string | undefined): UserError {
  const message = clean(detail);
  return message && !sameText(message, base.title) ? { ...base, message } : base;
}

function fieldsOf(raw: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!raw) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw).slice(0, MAX_FIELDS)) {
    const text = clean(value);
    if (text) out[clean(key, 80) ?? key] = text;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function linksOf(
  links: ReadonlyArray<{ label: string; path: string }> | undefined,
): UserErrorLink[] | undefined {
  const out = (links ?? [])
    .map((l) => ({ label: clean(l.label) ?? "", path: l.path }))
    .filter((l) => l.label && isSafeInAppPath(l.path));
  return out.length > 0 ? out : undefined;
}

/**
 * True when a raw thrown value or a `UserError` carries HTTP status 404 (a missing entity). Pure: it logs
 * nothing and never changes what `toUserError` returns, so detail screens can pass `retryable={false}`
 * to `ErrorState` for a missing page only (401/403 can be transient and keep Retry).
 */
export function isNotFoundError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if (isAxiosError(error)) return error.response?.status === 404;
  const status = (error as { status?: unknown }).status;
  return status === 404;
}

// Clipboard write (ALY-254.1, AC-15): a browser that blocks the write (NotAllowedError, SecurityError) or has
// no Clipboard API (reading `writeText` of undefined throws a TypeError) is an expected failure with a next step.
const COPY_BLOCKED_TITLE = "Couldn't copy";
const COPY_BLOCKED_MESSAGE = "Your browser blocked clipboard access. Select the text and copy it manually.";

function isClipboardFailure(error: unknown, ctx: UserErrorContext): boolean {
  return ctx.operation === "copy" && (error instanceof DOMException || error instanceof TypeError);
}

/** The one `UserError` for a plan refusal (ALY-239.4, ALY-343.1): the mapped sentence is final, never the server text. */
function planLimitError(error: unknown, ctx: UserErrorContext, status: number): UserError {
  const view = describeProjectsError(error, ctx);
  return {
    title: clean(view.title) ?? GENERIC_ERROR_TITLE,
    message: clean(view.description),
    code: "PLAN_LIMIT_REACHED",
    status,
    action: view.action,
    isUnexpected: false,
  };
}

function convert(error: unknown, ctx: UserErrorContext, state: LogState): UserError | null {
  if (isCancelled(error)) return null;
  if (isClipboardFailure(error, ctx)) {
    return { title: COPY_BLOCKED_TITLE, message: COPY_BLOCKED_MESSAGE, isUnexpected: false };
  }

  if (error instanceof PasskeyDeviceError) return { title: PASSKEY_DEVICE_TEXTS[error.reason], isUnexpected: false };

  if (error instanceof KbApiError) {
    const status = error.status || undefined;
    if (error.status === 0 || error.status >= 500) {
      return unexpected(error, ctx, state, status, clean(error.code, MAX_ID));
    }
    if (error.serverCode === "PLAN_LIMIT_REACHED") {
      const refusal = planLimitError({ code: error.serverCode, message: "", details: error.details }, ctx, error.status);
      // The attachment toast already has this sentence as its title (lib/kb-attachments): no second copy under it.
      return ctx.operation === "kb.attachment" ? { ...refusal, message: undefined } : refusal;
    }
    const server = usableServerText(error.message);
    const mapped = kbCopy(error.code);
    const base: UserError = {
      title: mapped ?? server ?? clean(getHttpErrorMessage(error.status)) ?? GENERIC_ERROR_TITLE,
      code: clean(error.code, MAX_ID),
      status: error.status,
      isUnexpected: false,
    };
    return mapped ? withDetail(base, server) : base;
  }

  const codeError = isAxiosError(error) ? signInCodeError(error, ctx.operation) : null;
  if (codeError) return codeError;

  const failure = classifyFailure(error);
  if (failure) return expectedFailure(failure, error);

  if (isAxiosError(error) && error.response) {
    const status = error.response.status;
    const bridgeCode = getAuthBridgeCode(error);
    const bridge = bridgeCode ? bridgeUserError(bridgeCode, status, ctx) : null;
    if (bridge) return bridge;
    const code = codeOf(error);
    if (status >= 500) return unexpected(error, ctx, state, status, code);

    if (status === 429) {
      const throttled = exportThrottled(error);
      if (throttled) return throttled;
    }
    if (code && Object.hasOwn(ACCOUNT_COPY, code)) {
      return { title: ACCOUNT_COPY[code], code, status, isUnexpected: false };
    }

    const bodyMessage = ((): unknown => {
      const data: unknown = error.response.data;
      const inner = (data as { error?: { message?: unknown } } | null)?.error?.message;
      return typeof inner === "object" && inner !== null && !Array.isArray(inner)
        ? (inner as { message?: unknown }).message
        : undefined;
    })();
    const serverDetail = usableServerText(bodyMessage);
    const serverText = clean(extractApiErrorMessage(error)) ?? GENERIC_ERROR_TITLE;

    const kb = kbCopy(code);
    if (kb) return withDetail({ title: kb, code, status, isUnexpected: false }, serverDetail);

    // This 403 is not a permission or sudo case.
    if (code === "PLAN_LIMIT_REACHED") return planLimitError(error, ctx, status);
    const view = describeProjectsError(error, ctx);
    if (code && view.known && view.code === code) {
      const detail =
        serverDetail && !sameText(serverDetail, view.title) ? serverDetail : clean(view.description);
      return withDetail(
        {
          title: clean(view.title) ?? GENERIC_ERROR_TITLE,
          code,
          status,
          fields: fieldsOf(view.fields),
          action: view.action && isSafeInAppPath(view.action.path) ? view.action : undefined,
          links: linksOf(view.links),
          isUnexpected: false,
        },
        detail,
      );
    }
    return { title: serverText, code, status, isUnexpected: false };
  }

  return unexpected(error, ctx, state);
}

export function toUserError(error: unknown, ctx: UserErrorContext = {}): UserError | null {
  const state: LogState = { logged: false };
  try {
    return convert(error, ctx, state);
  } catch {
    return unexpected(error, ctx, state);
  }
}

/** A UserError-shaped value: a string title and a boolean isUnexpected (ErrorState renders it as is, after
 *  sanitizeUserError; patterns use it on values a caller rejects with, ALY-70.3 Board). */
export function isUserError(value: unknown): value is UserError {
  return (
    typeof value === "object" &&
    value !== null &&
    "title" in value &&
    typeof value.title === "string" &&
    "isUnexpected" in value &&
    typeof value.isUnexpected === "boolean"
  );
}

/** Caller text cleaned like every UserError string: invisible and bidi control characters removed (C1
 *  controls but NEL, the combining grapheme joiner, ALM, the Hangul fillers, U+180E, ZWSP, bidi embeddings /
 *  overrides / isolates, U+2060-U+2064, BOM, the interlinear annotation characters, tag characters; ZWNJ,
 *  ZWJ, LRM, RLM and the soft hyphen are kept), each run of C0 controls and line breaks (NEL, LS, PS)
 *  replaced by one space, trimmed, capped at 300 characters; undefined when nothing is left (no generic
 *  fallback: the caller's text or nothing). */
export function cleanUserText(value: unknown): string | undefined {
  return clean(value);
}

/**
 * Re-validates a UserError-shaped value: caps, control characters and line breaks (one space per
 * run), invisible and bidi control characters (removed as cleanUserText does: joiners and directional marks
 * kept), safe in-app paths. Never trusts the caller's object.
 */
export function sanitizeUserError(value: UserError): UserError {
  const action =
    value.action && isSafeInAppPath(value.action.path) && clean(value.action.label)
      ? { label: clean(value.action.label) as string, path: value.action.path }
      : undefined;
  return {
    title: clean(value.title) ?? GENERIC_ERROR_TITLE,
    message: clean(value.message),
    code: clean(value.code, MAX_ID),
    status: typeof value.status === "number" ? value.status : undefined,
    fields: fieldsOf(value.fields),
    action,
    links: linksOf(Array.isArray(value.links) ? value.links : undefined),
    requestId: clean(value.requestId, MAX_ID),
    isUnexpected: value.isUnexpected === true,
  };
}

/** True for a 403 whose `response.data.error.message.code` is SUDO_REQUIRED (D-13: same envelope as toUserError). */
export function sudoRequired(error: unknown): boolean {
  return isAxiosError(error) && error.response?.status === 403 && codeOf(error) === "SUDO_REQUIRED";
}

/** True for a 403 whose `response.data.error.message.code` is REAUTH_REQUIRED (ALY-246: fresh re-authentication). */
export function reauthRequired(error: unknown): boolean {
  return isAxiosError(error) && error.response?.status === 403 && codeOf(error) === "REAUTH_REQUIRED";
}
