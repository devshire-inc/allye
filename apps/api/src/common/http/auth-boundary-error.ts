import { HttpException } from '@nestjs/common';
import { LoggerService } from '../logging/logger.service.js';
import { isKbRequest } from '../logging/redact-sensitive.js';

const failures = {
  MCP_SERVICE_UNAUTHORIZED: { status: 401, message: 'MCP service credential is invalid' },
  MCP_GRANT_INVALID: { status: 401, message: 'MCP grant is no longer active' },
  MCP_INSUFFICIENT_SCOPE: { status: 403, message: 'MCP scope is insufficient' },
  MCP_FORBIDDEN: { status: 403, message: 'MCP operation is not authorized' },
  MCP_AUTH_UNAVAILABLE: { status: 503, message: 'MCP authorization is temporarily unavailable', retryable: true },
  AUTH_PROVIDER_RATE_LIMITED: {
    status: 429,
    message: 'Too many attempts from your network. Wait a few minutes and try again.',
    retryable: true,
  },
  AUTH_REFRESH_UNAVAILABLE: { status: 503, message: 'Session refresh is temporarily unavailable', retryable: true },
  AUTH_UNAVAILABLE: { status: 503, message: 'Authentication is temporarily unavailable', retryable: true },
  MFA_CHECK_UNAVAILABLE: {
    status: 503,
    message: 'The multi-factor check is temporarily unavailable. Try again shortly.',
    retryable: true,
  },
  // A password change that did not finish. Listed here so the filter lets the text through (5xx).
  PASSWORD_UPDATE_FAILED: {
    status: 503,
    message: 'We could not update your password. Your link is still valid; try again in a moment.',
    retryable: true,
  },
  SESSION_END_FAILED: {
    status: 503,
    message: 'Your password was changed, but we could not end every open session. Sign in with the new password and change it again.',
    retryable: true,
  },
  // No `retryable`: a client must never send a change of seats again by itself (ALY-380).
  BILLING_UNAVAILABLE: { status: 503, message: 'The billing service did not answer. Try again in some minutes.' },
  EMBEDDING_UNAVAILABLE: { status: 503, message: 'Embedding generation is temporarily unavailable', retryable: true },
} as const;

/** Marks an AuthBoundaryError whose factory already wrote the error log, so the global filter does not log it a second time. */
const ALREADY_LOGGED = Symbol.for('allye.auth-boundary.already-logged');

export function isAlreadyLogged(exception: unknown): boolean {
  return typeof exception === 'object' && exception !== null && Reflect.get(exception, ALREADY_LOGGED) === true;
}

export type AuthBoundaryErrorCode = keyof typeof failures;

export class AuthBoundaryError extends HttpException {
  constructor(code: AuthBoundaryErrorCode) {
    const failure = failures[code];
    super({ code, message: failure.message }, failure.status);
  }
}

export function safeHttpExceptionMessage(
  exception: unknown,
  request?: { path?: string; url?: string; originalUrl?: string; route?: { path?: unknown } },
): string | object {
  if (exception instanceof HttpException) {
    // Unmatched /kb path (ALY-42 NFR-03): Nest's "Cannot GET <url>" would echo the slug back into
    // the error report; answer a fixed 404 instead.
    if (
      request !== undefined &&
      exception.getStatus() === 404 &&
      typeof request.route?.path !== 'string' &&
      isKbRequest(request)
    ) {
      return { statusCode: 404, message: 'Not Found', error: 'Not Found' };
    }
    const response = exception.getResponse();
    if (typeof response === 'object' && 'code' in response && typeof response.code === 'string' && Object.hasOwn(failures, response.code)) {
      const code = response.code as AuthBoundaryErrorCode;
      const failure = failures[code];
      return { code, message: failure.message, ...('retryable' in failure && { retryable: failure.retryable }) };
    }
    if (exception.getStatus() < 500) return response;
  }
  return { message: 'Internal Server Error', error: 'Internal Server Error', statusCode: 500 };
}

export type McpAuthUnavailableSite =
  | 'mcp_delegation.require_active_grant'
  | 'mcp_delegation.load_active_identity'
  | 'permissions_guard.resolve_permissions'
  | 'profile.get_profile_mcp';

const MAX_CAUSE_MESSAGE = 500;
const MAX_CAUSE_INPUT = 1000;
const MAX_CAUSE_DEPTH = 3;
// Plain "session" is common prose ("Session: expired"); only compound session keys (session_id, sessionToken…) are secrets.
const SENSITIVE_KEY =
  '[\\w-]*(?:authorization|cookie|token|secret|passw(?:or)?d|pwd|session[_-]?(?:id|token|key|secret)|credential|api[_-]?key|service[_-]?role|_key)[\\w-]*';
/** Straight, backtick and curly quotes that may wrap a key in logs and inspected objects, optionally backslash-escaped (escaped JSON). */
const KEY_QUOTE = '(?:\\\\?[\'"`\u2018\u2019\u201c\u201d])?';

/** Upstream error messages may echo credentials: keep the diagnostic text, never the secret. */
function sanitizeCauseMessage(value: unknown): string {
  let text: string;
  try {
    text = String(value);
  } catch {
    return '[unprintable]';
  }
  // Truncate BEFORE any regex so adversarial messages cannot make redaction super-linear.
  return text
    .slice(0, MAX_CAUSE_INPUT)
    // A cookie header holds several pairs and attributes: redact the rest of the line; a bracketed/braced value
    // (JSON or util.inspect, possibly pretty-printed over several lines) is redacted to the end of the bounded input.
    .replace(new RegExp(`(\\b(?:set-)?cookies?\\b${KEY_QUOTE}\\s*[:=]\\s*)(?:[\\[{][\\s\\S]*|[^\\n]*)`, 'gi'), '$1[REDACTED]')
    .replace(/\b(Bearer|Basic)\s+[^\s"',;]+/gi, '$1 [REDACTED]')
    .replace(/\beyJ[\w-]*\.[\w-]+\.[\w-]*/g, '[REDACTED_JWT]')
    .replace(/\b(?:sb_secret|sbp)_[\w-]+/gi, '[REDACTED]')
    // A PEM private key spans several lines: redact the whole block (to the end of the input when unterminated).
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[REDACTED_PEM]')
    // Sensitive key, matched only from the start of its [\w-] run (keeps dash-joined words linear). It runs before the
    // URL userinfo rule so a secret containing "@" can never be split by it. Inside a URL authority (after "://" with no
    // whitespace, "/" or "@" in between) the key may be part of the userinfo: the authority before it is redacted too,
    // since a userinfo password may sit right before the key. A bracketed/braced value (nesting cannot be
    // tracked linearly; a value already redacted above is not one) or an unterminated quote is redacted to the end of
    // the bounded input, since it may span lines; a double/single-quoted value (escapes allowed) together with anything
    // glued after its closing quote; any other value to the end of the line.
    .replace(
      new RegExp(`(?:(\\b[a-z][a-z0-9+.-]{0,31}:\\/\\/)[^\\s/@]*)?(${KEY_QUOTE}(?<![\\w-])${SENSITIVE_KEY}${KEY_QUOTE}\\s*[:=]\\s*)((?:\\[(?!REDACTED)|\\{)[\\s\\S]*|"(?:\\\\.|[^"\\\\])*"[^\\s,;&}\\]]*|'(?:\\\\.|[^'\\\\])*'[^\\s,;&}\\]]*|["'][\\s\\S]*|[^\\n]*)`, 'gi'),
      (_match: string, scheme: string | undefined, key: string) => (scheme === undefined ? `${key}[REDACTED]` : `${scheme}[REDACTED]`),
    )
    // Plain "session" is usually prose; its value is redacted only when it looks like a token (16+ token characters
    // with at least one digit; a JWT was already redacted above).
    .replace(
      new RegExp(`(${KEY_QUOTE}(?<![\\w-])session${KEY_QUOTE}\\s*[:=]\\s*${KEY_QUOTE})(?=[\\w+/=.-]*\\d)[\\w+/=.-]{16,}`, 'gi'),
      '$1[REDACTED]',
    )
    // URL userinfo: either one whitespace-free run up to its last "@" (userinfo may hold "/" or "@"), or "user:" then a
    // password that may hold whitespace but never crosses "/", "=" or a line break — so an e-mail later in the text, or
    // key=value prose, is not taken for userinfo. In that whitespace form, a "host:port" followed by a delimiter
    // ("h:8080 failed for bob@corp.test") is not userinfo unless the "@" is followed by a host and then ":" digits or "/"
    // ("user:1234 pa ss@db:5432/app" still is).
    .replace(
      /(\b[a-z][a-z0-9+.-]{0,31}:\/\/)(?:\S*@|[^\s/:@]*:(?:(?!\d+[\s,;)])[^/=\n]*@|[^/=\n]*@(?=[\w.-]+(?::\d|\/))))/gi,
      '$1[REDACTED]@',
    )
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .slice(0, MAX_CAUSE_MESSAGE);
}

function causeClassOf(value: unknown): string {
  if (typeof value === 'object' && value !== null) return value.constructor?.name || 'Object';
  return typeof value;
}

function causeCodeOf(value: unknown): string | undefined {
  const code = typeof value === 'object' && value !== null ? Reflect.get(value, 'code') : undefined;
  return typeof code === 'string' || typeof code === 'number' ? sanitizeCauseMessage(code).slice(0, 64) : undefined;
}

function causeMessageOf(value: unknown): string {
  return sanitizeCauseMessage(value instanceof Error ? value.message : value);
}

/**
 * The one reporting path of the MCP-auth 503 catch-alls (ALY-31 AC-01/AC-04/NFR-01): writes exactly one
 * error-level line with the request id, the site, the sanitized cause chain (no stack) and the countable
 * `mcp_auth.unavailable` event, then returns the unchanged 503 MCP_AUTH_UNAVAILABLE error to throw.
 * Diagnostics are best effort: a hostile cause or a failing sink never changes the response (BR-03).
 */
export function mcpAuthUnavailable(site: McpAuthUnavailableSite, cause: unknown, requestId?: string): AuthBoundaryError {
  try {
    const chain: Array<{ class: string; message: string; code?: string }> = [];
    const seen = new Set<unknown>();
    let current: unknown = cause;
    while (chain.length < MAX_CAUSE_DEPTH && current !== undefined && current !== null && !seen.has(current)) {
      seen.add(current);
      const code = causeCodeOf(current);
      chain.push({ class: causeClassOf(current), message: causeMessageOf(current), ...(code !== undefined && { code }) });
      current = typeof current === 'object' ? Reflect.get(current, 'cause') : undefined;
    }
    const causeClass = causeClassOf(cause);
    const code = causeCodeOf(cause);
    LoggerService.logError('mcp_auth.unavailable', {
      requestId,
      service: 'AuthBoundary',
      method: site,
      error: { message: causeMessageOf(cause), name: causeClass, ...(code !== undefined && { code }) },
      data: { event: 'mcp_auth.unavailable', service: 'allye-api', site, causeClass, cause: chain },
    });
  } catch {
    // Reporting must never replace the 503 the caller is about to throw.
  }
  return new AuthBoundaryError('MCP_AUTH_UNAVAILABLE');
}

export type RefreshUnavailableSite = 'refresh-token' | 'refresh-mfa-check' | 'auth-guard';

/** Error-level line of a refresh 503 (ALY-278 BR-08/AC-11): request id, site, error class and sanitized cause; no token, no IP, no raw message. */
function logRefreshUnavailable(event: string, site: RefreshUnavailableSite, cause: unknown, requestId?: string): void {
  try {
    const causeClass = causeClassOf(cause);
    const code = causeCodeOf(cause);
    LoggerService.logError(event, {
      requestId,
      service: 'AuthBoundary',
      method: site,
      error: { message: causeMessageOf(cause), name: causeClass, ...(code !== undefined && { code }) },
      data: { event, service: 'allye-api', site, causeClass },
    });
  } catch {
    // Reporting must never replace the 503 the caller is about to throw.
  }
}

/** 503 AUTH_REFRESH_UNAVAILABLE for a failed refresh (db read, pool timeout, signing or unknown error); logs at error level first. */
export function refreshUnavailable(cause: unknown, requestId?: string): AuthBoundaryError {
  logRefreshUnavailable('auth_refresh.unavailable', 'refresh-token', cause, requestId);
  return new AuthBoundaryError('AUTH_REFRESH_UNAVAILABLE');
}

/** 503 MFA_CHECK_UNAVAILABLE when only the GoTrue factor lookup of a refresh failed; logs at error level first. */
export function mfaCheckUnavailable(cause: unknown, requestId?: string): AuthBoundaryError {
  logRefreshUnavailable('auth_refresh.mfa_check_unavailable', 'refresh-mfa-check', cause, requestId);
  return new AuthBoundaryError('MFA_CHECK_UNAVAILABLE');
}

/** 503 AUTH_UNAVAILABLE when the AuthGuard JWT path fails on infrastructure (ALY-286 AC-09); logs at error level first. */
export function authUnavailable(cause: unknown, requestId?: string): AuthBoundaryError {
  logRefreshUnavailable('auth_guard.unavailable', 'auth-guard', cause, requestId);
  const error = new AuthBoundaryError('AUTH_UNAVAILABLE');
  Reflect.set(error, ALREADY_LOGGED, true);
  return error;
}

/** 503 BILLING_UNAVAILABLE (ALY-380). Who throws it has already written its own line, with the reason. */
export function billingUnavailable(): AuthBoundaryError {
  const error = new AuthBoundaryError('BILLING_UNAVAILABLE');
  Reflect.set(error, ALREADY_LOGGED, true);
  return error;
}
