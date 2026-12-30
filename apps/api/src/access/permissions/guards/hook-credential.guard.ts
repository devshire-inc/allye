import { CanActivate, ExecutionContext, Injectable } from "@nestjs/common";
import type { Request } from "express";
import {
  HookCredentialAuthService,
  type HookPrincipal,
  type HookRefusal,
} from "../../hook-credentials/hook-credential-auth.service.js";
import { hookRouteScope } from "../../hook-credentials/hook-credential-routes.js";
import { hookCredentialInvalid, hookRouteForbidden, hookTenantFixed } from "../../hook-credentials/hook-errors.js";
import { HOOK_BEARER_RE } from "../../hook-credentials/hook-token.js";
import { registeredRouteFor } from "../mcp-delegation-routes.js";

/** Any Authorization value that carries `bearer alyh_` (scheme case-insensitive, any spacing) is owned here. */
const HOOK_OWNED_RE = /^\s*bearer\s+alyh_/i;
const BEARER_PREFIX_LENGTH = "Bearer ".length;

export interface HookRequest extends Request {
  hookPrincipal?: HookPrincipal;
  hookRefusal?: HookRefusal;
  user?: Record<string, unknown>;
}

type HeaderBag = Record<string, string | string[] | undefined>;
interface HeaderCarrier {
  headers?: HeaderBag;
  rawHeaders?: string[];
}

/** Every Authorization value: the parsed header (Node keeps only the first) and every raw occurrence. */
function authorizationValues(request: HeaderCarrier): { values: string[]; rawCount: number } {
  const values: string[] = [];
  const parsed = request.headers?.authorization;
  if (typeof parsed === "string") values.push(parsed);
  else if (Array.isArray(parsed)) values.push(...parsed);
  const raw = Array.isArray(request.rawHeaders) ? request.rawHeaders : [];
  let rawCount = 0;
  for (let index = 0; index + 1 < raw.length; index += 2) {
    if (String(raw[index]).toLowerCase() === "authorization") {
      rawCount += 1;
      values.push(String(raw[index + 1]));
    }
  }
  return { values, rawCount };
}

/** True when any Authorization header value carries an `alyh_` bearer (BR-04 ownership). `?token=` never counts. */
export function carriesHookBearer(request: HeaderCarrier): boolean {
  return authorizationValues(request).values.some((value) => HOOK_OWNED_RE.test(value));
}

/** The `req.user` of a hook principal (D-18): user and tenant only, no team. */
export function hookUser(principal: HookPrincipal): Record<string, unknown> {
  return {
    userId: principal.userId,
    tenantId: principal.tenantId,
    teamId: undefined,
    teamIds: [],
    hookCredentialId: principal.credentialId,
    scopes: [...principal.scopes],
    isHookCredential: true,
    principal: "hook",
  };
}

/**
 * Global guard that owns `alyh_` bearers (ALY-193 BR-04, BR-05, D-10), after McpDelegationGuard and before
 * UserThrottlerGuard. A request without one passes with no work (NFR-01). For an owned request, in this order
 * and with no database read, it throws:
 *   1. 403 HOOK_CREDENTIAL_ROUTE_FORBIDDEN when the registered route and method are not allowlisted. First, so
 *      every non-allowlisted handler answers the same code whatever the bearer's form (AC-07);
 *   2. 401 HOOK_CREDENTIAL_INVALID for more than one Authorization header or a value that is not exactly
 *      `Bearer alyh_<43 base64url>` (AC-09);
 *   3. 403 HOOK_CREDENTIAL_TENANT_FIXED for X-Tenant-Id, X-User-Id or a tenantId query parameter (AC-11);
 *      X-Team-Id is ignored.
 * Then one read. A refusal after the read is recorded on `req.hookRefusal` and the request continues without a
 * principal, so the throttler keys it by IP and AuthGuard throws and logs it. Pre-read refusals log nothing.
 */
@Injectable()
export class HookCredentialGuard implements CanActivate {
  constructor(private readonly auth: HookCredentialAuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<HookRequest>();
    const { values, rawCount } = authorizationValues(request);
    if (!values.some((value) => HOOK_OWNED_RE.test(value))) return true;

    const scope = hookRouteScope(registeredRouteFor(context), request.method);
    if (!scope) throw hookRouteForbidden();

    const authorization = request.headers?.authorization;
    if (rawCount > 1 || typeof authorization !== "string" || !HOOK_BEARER_RE.test(authorization)) {
      throw hookCredentialInvalid();
    }

    const query = (request.query ?? {}) as Record<string, unknown>;
    if (
      request.headers["x-tenant-id"] !== undefined ||
      request.headers["x-user-id"] !== undefined ||
      Object.prototype.hasOwnProperty.call(query, "tenantId")
    ) {
      throw hookTenantFixed();
    }

    const result = await this.auth.authenticate(authorization.slice(BEARER_PREFIX_LENGTH), scope);
    if (result.refusal) {
      request.hookRefusal = result.refusal;
      return true;
    }
    request.hookPrincipal = result.principal;
    request.user = hookUser(result.principal);
    return true;
  }
}
