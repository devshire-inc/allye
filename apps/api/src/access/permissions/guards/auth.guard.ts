import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  HttpException,
  Injectable,
  Optional,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { hasValidMfaVerifiedAt, JwtService, TokenNotAcceptedException } from "../../jwt/jwt.service.js";
import { PatService } from "../../pat/pat.service.js";
import { PrismaService } from "../../../database/prisma.service.js";
import { SupabaseService } from "../../supabase/supabase.service.js";
import { ALLOW_QUERY_TOKEN } from "../decorators/allow-query-token.decorator.js";
import { ALLOW_SKILL_DISTRIBUTION_EXECUTION_TOKEN } from "../decorators/skill-distribution-execution-token.decorator.js";
import {
  getUserContext,
  invalidateUserContext,
  isUsableJwtContext,
  setUserContext,
  UserContext,
} from "../../../common/cache/user-context.cache.js";
import {
  IdentityRefusedException,
  isCachedTenantStillServed,
  loadIdentityContext,
} from "../../identity/identity-context.js";
import { hasDeletedTeamOfMember } from "../../identity/open-team.js";
import { registeredRouteFor } from "../mcp-delegation-routes.js";
import { hookCredentialInvalid, hookRouteForbidden } from "../../hook-credentials/hook-errors.js";
import type { HookRefusal } from "../../hook-credentials/hook-credential-auth.service.js";
import { carriesHookBearer, hookUser } from "./hook-credential.guard.js";
import { canProveSecondStep } from "../second-step.js";
import { hasVerifiedSecondFactor, isSudoRoute, stepUpRefusal } from "../step-up.js";
import { ReadOnlyCheck } from "../read-only-check.js";
import { isRefusedWhenReadOnly } from "../read-only-routes.js";
import { freshReauthRefusal, isFreshReauthRoute } from "../fresh-reauth.js";
import { LoggerService } from "../../../common/logging/logger.service.js";
import { apiError } from "../../../common/http/api-error.js";
import { AuthBoundaryError, authUnavailable } from "../../../common/http/auth-boundary-error.js";
import {
  getPatLegacyFullAccessUntil,
  getPatScopeMode,
  getTeamHeaderMode,
  getTeamHeaderScope,
} from "../../../config/environments.js";
import { readBillingSettings } from "../../../config/billing.js";
import { createLegacyUseLogThrottle, evaluateLegacyAccess, PAT_LEGACY_DENIED_MESSAGE } from "../../pat/pat-legacy.js";
import { resolvePatRule, routeKeyFor } from "../../pat/pat-route-scopes.js";
import { scopeCovers } from "../../pat/pat-scopes.js";
import { TEAM_HEADER_QUERY_ROUTES, teamHeaderClassFor } from "../team-header-route-classes.js";
import {
  isMemoryRoute,
  recordTeamHeaderIgnored,
  trustedClientKey,
} from "../../../modules/memories/team-header.guard.js";

/** `METHOD /route` without the query string: `?token=` carries a credential and never reaches a log. */
function routeOf(req: any): string {
  const path = req.route?.path ?? String(req.originalUrl ?? req.url ?? "").split("?")[0];
  return `${req.method ?? ""} ${path}`.trim();
}

/** NFR-03: a reason code, the principal kind, the route and the user id once verified; never tokens, claims or IPs. */
function logRejection(req: any, reason: string, userId?: string, principal: string = "jwt"): void {
  LoggerService.logWarn("auth.rejected", {
    service: "AuthGuard",
    method: "canActivate",
    ...(userId && { user: { id: userId } }),
    data: { event: "auth.rejected", reason, principal, route: routeOf(req) },
  });
}

/**
 * ALY-193 Observability: a refusal HookCredentialGuard decided after its read. Reason, the credential id when
 * known and the route template; never the token, its hash, the user or the IP (NFR-02).
 */
function logHookRejection(context: ExecutionContext, req: any, refusal: HookRefusal): void {
  const route = registeredRouteFor(context);
  LoggerService.logWarn("hook_credential.rejected", {
    service: "AuthGuard",
    method: "canActivate",
    data: {
      event: "hook_credential.rejected",
      reason: refusal.reason,
      ...(typeof refusal.credentialId === "string" && { credentialId: refusal.credentialId }),
      route: route ? `${route.method} ${route.route}` : routeOf(req),
    },
  });
}

/** Legacy full-access PAT uses are logged at most once per PAT per hour (ALY-213 AC-08). */
const legacyUseLogThrottle = createLegacyUseLogThrottle(() => Date.now());

/** Header-class POST routes that save nothing: for a deleted team in the header they are reads (ALY-361 BR-07). */
const READ_ONLY_POST_ROUTES: ReadonlySet<string> = new Set([
  "POST /api/memories/search",
  "POST /api/skills/:id/distributions/:distributionId/execution-context",
  "POST /api/skills/:id/distributions/results",
  "POST /api/skills/:id/releases/:releaseId/artifact/compatibility",
  "POST /api/skills/:id/releases/:releaseId/compatibility",
  "POST /api/skills/import/list",
  "POST /api/skills/validate",
]);

/** True for a write that takes its team from X-Team-Id or ?teamId (ALY-361 BR-07). */
function writesInNamedTeam(routeKey: string | null, body: any): boolean {
  if (routeKey === null) return false;
  // Classed ignores-header, but a new project without team_id goes to the active team.
  if (routeKey === "POST /api/projects") return !body?.team_id;
  const [method, ...path] = routeKey.split(" ");
  if (method === "GET" || READ_ONLY_POST_ROUTES.has(routeKey)) return false;
  return teamHeaderClassFor(method, path.join(" ")) === "header";
}

/** Every id in the value: a repeated header arrives joined with commas, a repeated ?teamId as a list or an object. */
function namedTeamIds(value: unknown): string[] {
  if (typeof value === "string") {
    return value.split(",").map((id) => id.trim().toLowerCase()).filter((id) => id !== "" && !id.includes("\0"));
  }
  return value !== null && typeof value === "object" ? Object.values(value).flatMap(namedTeamIds) : [];
}

type PatScopeDenial = {
  reason: "unmapped" | "deny" | "malformed" | "legacy_expired" | "scope";
  requiredScope: string | null;
  message: string;
  howToFix: string;
};

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly pats: PatService,
    private readonly prisma: PrismaService,
    private readonly supabaseService: SupabaseService,
    private readonly reflector: Reflector,
    // never silently absent: where no module provides it, the guard makes its own from the same settings
    @Optional() private readonly readOnly: ReadOnlyCheck = new ReadOnlyCheck(prisma, readBillingSettings()),
  ) {}

  /** Authenticate, refuse a write to a read-only organization, then step-up for @RequireSudo routes (ALY-192 BR-01, D-01): one exit. */
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    await this.authenticate(context, req);
    await this.refuseReadOnly(context, req);
    await this.enforceStepUp(context, req);
    this.enforceFreshReauth(context, req);
    return true;
  }

  /**
   * ALY-380 D-54: one place for sessions, access tokens, agents and devices. After the caller is known and outside authenticate()'s catch:
   * the refusal stays a 403, and a state that cannot be read is a 503.
   */
  private async refuseReadOnly(
    context: ExecutionContext,
    req: { method?: string; body?: unknown; requestId?: string; user?: { tenantId?: string | null } },
  ): Promise<void> {
    if (!this.readOnly.isOn || !isRefusedWhenReadOnly(registeredRouteFor(context), req.method ?? "", req.body)) return;
    if (!req.user?.tenantId) throw new UnauthorizedException("User not associated with any tenant");
    await this.readOnly.assertWritable(req.user.tenantId, undefined, req.requestId);
  }

  /**
   * Step-up runs after the principal is resolved and outside authenticate()'s catch, so its 403 is never
   * turned into a 401. Default-deny: see stepUpRefusal.
   */
  private async enforceStepUp(context: ExecutionContext, req: any): Promise<void> {
    if (!isSudoRoute(context.getHandler(), context.getClass())) return;
    // ALY-193 BR-04, AC-08: a hook credential never passes a sudo route; its refusal names the route, not step-up.
    if (req.user?.principal === "hook") {
      logRejection(req, "sudo_hook_forbidden", req.user?.userId, "hook");
      throw hookRouteForbidden();
    }
    const route = registeredRouteFor(context);
    const routeKey = route ? `${route.method} ${route.route}` : null;
    let refusal = stepUpRefusal(req.user, routeKey);
    // Without a recent code and without an organization that demands one, the person's own factors decide (ALY-337)
    if (refusal && req.user?.principal === "jwt" && req.user.anyTenantMfaRequired === false) {
      refusal = stepUpRefusal({ ...req.user, hasSecondFactor: await this.readSecondFactor(req) }, routeKey);
    }
    if (!refusal) return;
    const principal = typeof req.user?.principal === "string" ? req.user.principal : "unknown";
    logRejection(req, refusal.reason, req.user?.userId, principal);
    throw new ForbiddenException({ code: refusal.code, message: refusal.message });
  }

  /** A failed reading refuses the sensitive action with 503 (ALY-337 D-06). */
  private async readSecondFactor(req: any): Promise<boolean> {
    try {
      return hasVerifiedSecondFactor(await this.supabaseService.listMfaFactors(req.user.userId));
    } catch (error) {
      throw authUnavailable(error, req.requestId);
    }
  }

  /**
   * Fresh re-authentication for @RequireFreshReauth routes (ALY-245 D-99): after the principal is resolved and
   * outside authenticate()'s catch, so the 403 stays a 403. Default-deny: see freshReauthRefusal. The log carries
   * the reason, user id and principal kind only.
   */
  private enforceFreshReauth(context: ExecutionContext, req: any): void {
    if (!isFreshReauthRoute(context.getHandler(), context.getClass())) return;
    const refusal = freshReauthRefusal(req.user?.principal, req.user?.authTime);
    if (!refusal) return;
    const principal = typeof req.user?.principal === "string" ? req.user.principal : "unknown";
    logRejection(req, refusal.reason, req.user?.userId, principal);
    throw new ForbiddenException({ code: refusal.code, message: refusal.message });
  }

  /** Resolves the principal and sets req.user (delegation, PAT, execution token or API access token). */
  private async authenticate(context: ExecutionContext, req: any): Promise<void> {
    // The global delegation guard has already verified service JWT, route,
    // grant activity and current memberships. Never re-resolve this identity
    // through PAT/JWT or the user context cache.
    if (req.mcpDelegation?.isMcpDelegation === true) {
      req.user = {
        userId: req.mcpDelegation.userId,
        tenantId: req.mcpDelegation.tenantId,
        teamId: req.mcpDelegation.teamId,
        teamIds: req.mcpDelegation.teamIds,
        grantId: req.mcpDelegation.grantId,
        clientId: req.mcpDelegation.clientId,
        resource: req.mcpDelegation.resource,
        scopes: req.mcpDelegation.scopes,
        isMcpDelegation: true,
        principal: "delegation",
      };
      return;
    }

    // ALY-193 D-10: the global HookCredentialGuard owns alyh_ bearers. A refusal it recorded after its read is
    // thrown here; its principal never reaches the PAT, JWT, identity-loader or user-context-cache paths.
    if (req.hookRefusal) {
      logHookRejection(context, req, req.hookRefusal as HookRefusal);
      throw (req.hookRefusal as HookRefusal).error;
    }
    if (req.hookPrincipal) {
      req.user = hookUser(req.hookPrincipal);
      return;
    }
    // An alyh_ bearer HookCredentialGuard neither served nor refused. `?token=` is not a header: it keeps going
    // to the JWT path below and gets TOKEN_NOT_ACCEPTED.
    if (carriesHookBearer(req)) throw hookCredentialInvalid();

    // Try to get token from Authorization header first
    const header = req.headers["authorization"];

    // Fallback to query parameter (needed for EventSource/SSE which can't send custom headers).
    // Only a GET handler marked @AllowQueryToken() reads it (ALY-99 AC-04); it carries API access tokens only:
    // no PAT or execution-token resolution (BR-05, AC-27).
    const queryTokenAllowed =
      req.method === "GET" && this.reflector.getAllAndOverride<boolean>(ALLOW_QUERY_TOKEN, [context.getHandler()]) === true;
    const queryToken =
      queryTokenAllowed && !header && typeof req.query?.token === "string" && req.query.token ? req.query.token : undefined;
    const authorization = queryToken ? `Bearer ${queryToken}` : header;

    // PAT takes precedence if header starts with pat_
    let patUser: Awaited<ReturnType<PatService["resolveBearer"]>> = null;
    try {
      patUser = queryToken ? null : await this.pats.resolveBearer(authorization);
    } catch (e) {
      // An inactive user, membership or tenant behind a valid PAT (ALY-192 Observability); the 401 is unchanged.
      if (e instanceof IdentityRefusedException) logRejection(req, e.reason, e.userId, "pat");
      throw e;
    }
    if (patUser) {
      if (!patUser.tenantId) {
        throw new UnauthorizedException("User not associated with any tenant");
      }

      this.refuseOtherTenant(req, patUser.tenantId, patUser.ownerId, "pat");
      this.enforcePatScope(context, req, patUser);

      // Apply same X-Team-Id header logic as JWT users
      const headerTeamId = await this.memberTeamIdOrAbsent(
        req,
        patUser.teamIds ?? [],
        { userId: patUser.ownerId, tenantId: patUser.tenantId },
        "pat",
        this.routeKeyOf(context),
        patUser.patId,
      );
      let activeTeamId: string | undefined;

      if (headerTeamId) {
        activeTeamId = headerTeamId;
      } else if (patUser.teamIds?.length === 1) {
        activeTeamId = patUser.teamIds[0];
      } else {
        activeTeamId = undefined;
      }

      req.user = {
        userId: patUser.ownerId,
        tenantId: patUser.tenantId,
        teamId: activeTeamId,
        teamIds: patUser.teamIds || [],
        isPat: true,
        patId: patUser.patId,
        // from the verified token row; kept apart from `scopes` (delegation) so no other reader mistakes it
        patScopes: patUser.scopes,
        principal: "pat",
      };
      return;
    }

    try {
      const executionClaims = queryToken ? null : await this.jwt.verifySkillDistributionExecutionBearer(authorization);
      if (executionClaims) {
        const allowed = this.reflector.getAllAndOverride<boolean>(ALLOW_SKILL_DISTRIBUTION_EXECUTION_TOKEN, [
          context.getHandler(),
          context.getClass(),
        ]);
        if (!allowed) {
          throw new UnauthorizedException("Skill distribution execution tokens are only accepted by complete and fail endpoints");
        }
        req.user = {
          userId: executionClaims.actor,
          tenantId: null,
          teamId: undefined,
          teamIds: [],
          permissions: [],
          isSkillDistributionExecution: true,
          principal: "execution",
        };
        req.skillDistributionExecutionClaims = executionClaims;
        return;
      }

      const user = await this.jwt.verifyBearer(authorization);

      // The organization is the one signed into the token (ALY-331 D-02); the request never selects another one.
      if (user.tenantId) this.refuseOtherTenant(req, user.tenantId, user.userId, "jwt");
      const userContext = await this.resolveJwtContext(user.userId, user.tenantId, user.sessionStart);

      // MFA Enforcement: if tenant requires MFA and the user has neither an authenticator app nor a passkey, block
      if (userContext.tenantMfaRequired && userContext.hasMfaEnrolled === false) {
        throw new UnauthorizedException({
          code: 'MFA_ENROLLMENT_REQUIRED',
          message: 'MFA enrollment is required by your organization',
        });
      }

      // The factors could not be read (hasMfaEnrolled is undefined): only a session that already proved its second factor
      // goes on. Everybody else gets a 503, never access.
      if (
        userContext.tenantMfaRequired === true &&
        typeof userContext.hasMfaEnrolled !== "boolean" &&
        !hasValidMfaVerifiedAt(user.mfaVerifiedAt)
      ) {
        throw authUnavailable(new Error("second factors could not be read"), req?.requestId);
      }

      // MFA assurance (BR-06): an enrolled user of an MFA tenant needs a token minted after MFA.
      if (
        userContext.tenantMfaRequired === true &&
        userContext.hasMfaEnrolled === true &&
        !hasValidMfaVerifiedAt(user.mfaVerifiedAt)
      ) {
        logRejection(req, "mfa_verification_required", user.userId);
        throw new UnauthorizedException({
          code: 'MFA_VERIFICATION_REQUIRED',
          message: 'Sign in again and complete MFA.',
        });
      }

      // Read X-Team-Id header or query param (SSE/EventSource can't send headers)
      const headerTeamId = await this.memberTeamIdOrAbsent(
        req,
        userContext.teamIds,
        { userId: user.userId, tenantId: user.tenantId },
        "jwt",
        this.routeKeyOf(context),
      );
      let activeTeamId: string | undefined;

      if (headerTeamId) {
        // Explicit header — use it
        activeTeamId = headerTeamId;
      } else if (userContext.teamIds.length === 1) {
        // Single team — auto-resolve
        activeTeamId = userContext.teamIds[0];
      } else {
        // Multiple teams + no header — leave null (interceptor will catch writes)
        activeTeamId = undefined;
      }

      req.user = {
        userId: user.userId,
        email: user.email,
        name: user.name,
        sessionStart: user.sessionStart,
        tenantId: userContext.tenantId,
        teamId: activeTeamId,
        teamIds: userContext.teamIds,
        tenantMfaRequired: userContext.tenantMfaRequired === true,
        mfaVerifiedAt: user.mfaVerifiedAt,
        exp: user.exp,
        authTime: user.authTime,
        anyTenantMfaRequired: userContext.anyTenantMfaRequired,
        principal: "jwt",
      };
    } catch (e) {
      if (e instanceof TokenNotAcceptedException) logRejection(req, e.reason);
      if (e instanceof IdentityRefusedException) logRejection(req, e.reason, e.userId, "jwt");
      if (e instanceof UnauthorizedException || e instanceof ForbiddenException || e instanceof AuthBoundaryError) throw e;
      if (e instanceof HttpException && e.getStatus() < 500) {
        if (e.getStatus() === 401) throw new UnauthorizedException((e as any)?.message || "Unauthorized");
        throw e;
      }
      // Database, pool, key/config, non-HTTP and 5xx failures are infrastructure, never a 401 (ALY-286 BR-03).
      throw authUnavailable(e, req?.requestId);
    }
  }

  /**
   * 403 TENANT_FIXED when `X-Tenant-Id` or `?tenantId=` is present and is not exactly the organization of the
   * credential (ALY-331 AC-11, D-06). Each one counts on its own; an empty value or a list is refused too.
   */
  private refuseOtherTenant(req: any, tenantId: string, userId: string, principal: "jwt" | "pat"): void {
    const named = [req.headers["x-tenant-id"], req.query?.tenantId].filter((value) => value !== undefined);
    if (named.every((value) => value === tenantId)) return;
    logRejection(req, "tenant_fixed", userId, principal);
    throw new ForbiddenException({
      code: "TENANT_FIXED",
      message: "This credential works in one organization only and the request names another one.",
    });
  }

  /**
   * ALY-213 BR-01, BR-05, D-05, D-07: a PAT reaches a route only when its scopes cover the route's rule. In `log`
   * mode a would-be denial is logged and the call continues; in `enforce` mode it is a 403 before the handler runs.
   * Called from the PAT branch only, outside the JWT try/catch, so the 403 stays a 403.
   */
  private enforcePatScope(
    context: ExecutionContext,
    req: any,
    patUser: NonNullable<Awaited<ReturnType<PatService["resolveBearer"]>>>,
  ): void {
    const registered = registeredRouteFor(context);
    const label = registered ? routeKeyFor(registered.method, registered.route) : routeOf(req);
    const denial = this.patScopeDenial(registered, label, patUser);
    if (!denial) return;
    if (getPatScopeMode() === "log") {
      LoggerService.logWarn("pat.scope_would_deny", {
        service: "AuthGuard",
        method: "canActivate",
        data: {
          event: "pat.scope_would_deny",
          patId: patUser.patId,
          route: label,
          reason: denial.reason,
          ...(denial.requiredScope && { requiredScope: denial.requiredScope }),
        },
      });
      return;
    }
    throw new ForbiddenException({
      code: "PAT_SCOPE_REQUIRED",
      message: denial.message,
      required_scope: denial.requiredScope,
      route: label,
      how_to_fix: denial.howToFix,
    });
  }

  /** The reason a PAT may not call the route, or null when it may. Legacy use is logged here (throttled). */
  private patScopeDenial(
    registered: ReturnType<typeof registeredRouteFor>,
    label: string,
    patUser: NonNullable<Awaited<ReturnType<PatService["resolveBearer"]>>>,
  ): PatScopeDenial | null {
    const createToken = "Create a token with explicit scopes in Settings → Tokens.";
    if (patUser.scopeState === "legacy") {
      if (evaluateLegacyAccess(Date.now(), getPatLegacyFullAccessUntil()) === "allowed") {
        if (legacyUseLogThrottle.shouldLog(patUser.patId ?? patUser.ownerId)) {
          LoggerService.logWarn("pat.legacy_full_access_used", {
            service: "AuthGuard",
            method: "canActivate",
            data: { event: "pat.legacy_full_access_used", patId: patUser.patId, route: label },
          });
        }
        return null;
      }
      return { reason: "legacy_expired", requiredScope: null, message: PAT_LEGACY_DENIED_MESSAGE, howToFix: createToken };
    }
    if (patUser.scopeState !== "scoped") {
      return {
        reason: "malformed",
        requiredScope: null,
        message: "The scopes stored for this token are invalid. Create a new token with explicit scopes in Settings → Tokens.",
        howToFix: createToken,
      };
    }
    const rule = registered ? resolvePatRule(registered.method, registered.route) : undefined;
    if (!rule) {
      return {
        reason: "unmapped",
        requiredScope: null,
        message: `This route (${label}) is not available to tokens.`,
        howToFix: "Use a signed-in web session or an authorized client for this route.",
      };
    }
    if (rule.class === "any-pat") return null;
    if (rule.class === "deny") {
      return {
        reason: "deny",
        requiredScope: null,
        message: `This resource is not available to tokens (${label}).`,
        howToFix: "Use a signed-in web session or an authorized client for this resource.",
      };
    }
    if (scopeCovers(patUser.scopes, rule.scope)) return null;
    return {
      reason: "scope",
      requiredScope: rule.scope,
      message: `This token lacks the scope '${rule.scope}' required for ${label}. Create a token with that scope in Settings → Tokens.`,
      howToFix: `Create a token with the scope '${rule.scope}' in Settings → Tokens.`,
    };
  }

  /** `METHOD /api/route` of the handler from its Nest metadata (as enforcePatScope), or null when it has none. */
  private routeKeyOf(context: ExecutionContext): string | null {
    const registered = registeredRouteFor(context);
    return registered ? routeKeyFor(registered.method, registered.route) : null;
  }

  /**
   * Returns the requested X-Team-Id (or teamId query) only when the caller is a
   * member; a non-member value is treated as absent and logged (D-17, no 403), except:
   * - memory routes (ALY-36 AC-26), unchanged;
   * - header-class routes under TEAM_HEADER_SCOPE=all (ALY-222 D-01..D-03): a foreign X-Team-Id (the SSE ?teamId
   *   on /events/stream) is a 403 in enforce mode and an ignored, logged value in warn mode;
   * - a write that names a deleted team of the caller is a 403 in every mode and scope (ALY-361 BR-07, D-07);
   * - any other write that takes its team from this value is a 403 in every mode and scope when the value is not
   *   one team of the caller, so it never lands in another team than the one named. Memory routes excepted.
   * Logs the route without its query string so tokens never reach the log.
   */
  private async memberTeamIdOrAbsent(
    req: any,
    teamIds: string[],
    caller: { userId: string; tenantId: string },
    auth: "jwt" | "pat",
    routeKey: string | null,
    patId?: string,
  ): Promise<string | undefined> {
    const requested = req.headers["x-team-id"] || req.query?.teamId;
    if (!requested) return undefined;

    // Before the rules below: they would ignore the value, and the write would land in the caller's only open team.
    if (writesInNamedTeam(routeKey, req.body)) {
      await this.refuseDeletedTeam(req, requested, teamIds, caller, auth);
      // Every other value that is not one team of the caller. Memory routes keep the rule of TEAM_HEADER_MODE.
      if (!isMemoryRoute(req) && !teamIds.includes(requested)) {
        LoggerService.logWarn("x_team_id.rejected", {
          service: "AuthGuard",
          method: "canActivate",
          user: { id: caller.userId },
          data: { event: "x_team_id.rejected", reason: "write_in_foreign_team", route: routeOf(req), auth },
        });
        throw await this.teamHeaderRejected(teamIds);
      }
    }

    // New rule first: on a stream route a member header must not hide a foreign ?teamId.
    if (this.isForeignOnHeaderRoute(req, teamIds, routeKey)) {
      const mode = getTeamHeaderMode();
      if (mode === "enforce") throw await this.teamHeaderRejected(teamIds);
      LoggerService.logWarn("x_team_id.rejected", {
        service: "AuthGuard",
        method: "canActivate",
        user: { id: caller.userId },
        data: {
          event: "x_team_id.rejected",
          route: routeOf(req),
          auth,
          class: "header",
          mode,
          scope: "all",
        },
      });
      return teamIds.includes(requested) ? requested : undefined;
    }

    if (teamIds.includes(requested)) return requested;

    // Memory routes only (ALY-36 AC-26): remember that a header was rejected
    // (the attempted id is untrusted and never echoed) so the save can warn; enforce mode answers a
    // fixed 403, identical for a nonexistent and a foreign team.
    if (isMemoryRoute(req)) {
      req.rejectedTeamId = String(requested);
      if (getTeamHeaderMode() === "enforce") {
        throw new ForbiddenException("memories.team_header_rejected");
      }
      recordTeamHeaderIgnored(trustedClientKey(auth, patId));
      return undefined;
    }

    LoggerService.logWarn("x_team_id.rejected", {
      service: "AuthGuard",
      method: "canActivate",
      user: { id: caller.userId },
      data: { event: "x_team_id.rejected", route: routeOf(req), auth },
    });
    return undefined;
  }

  /** 403 TEAM_DELETED. Only ids outside the caller's open teams are read; a read that fails is a 503, never a write. */
  private async refuseDeletedTeam(
    req: any,
    requested: unknown,
    teamIds: string[],
    caller: { userId: string; tenantId: string },
    auth: "jwt" | "pat",
  ): Promise<void> {
    const others = namedTeamIds(requested).filter((id) => !teamIds.includes(id));
    if (others.length === 0) return;
    let deleted: boolean;
    try {
      deleted = await hasDeletedTeamOfMember(this.prisma, caller, others);
    } catch (error) {
      throw authUnavailable(error, req.requestId);
    }
    if (!deleted) return;
    LoggerService.logWarn("x_team_id.rejected", {
      service: "AuthGuard",
      method: "canActivate",
      user: { id: caller.userId },
      data: { event: "x_team_id.rejected", reason: "team_deleted", route: routeOf(req), auth },
    });
    throw apiError(
      "TEAM_DELETED",
      "The team named in this request was deleted, so nothing was saved. Choose another team or reload the page.",
    );
  }

  /**
   * True only under TEAM_HEADER_SCOPE=all, on a non-memory route the table classes `header`, when the validated
   * input names a team the caller is not in. Validated input: X-Team-Id, or ?teamId alone on the SSE route
   * (BR-04: other ?teamId values are business filters). No route key (no Nest metadata) is ignores-header.
   */
  private isForeignOnHeaderRoute(req: any, teamIds: string[], routeKey: string | null): boolean {
    if (getTeamHeaderScope() !== "all" || routeKey === null) return false;
    if (isMemoryRoute(req)) return false;
    const [method, ...path] = routeKey.split(" ");
    if (teamHeaderClassFor(method, path.join(" ")) !== "header") return false;
    const input = TEAM_HEADER_QUERY_ROUTES.has(routeKey) ? req.query?.teamId : req.headers["x-team-id"];
    if (input === undefined || input === null || input === "") return false;
    // A non-string value (?teamId=a&teamId=b) is never a member.
    return typeof input !== "string" || !teamIds.includes(input);
  }

  /** D-03 body: only the caller's own teams are loaded (rejection in enforce mode only); the supplied id is never echoed. */
  private async teamHeaderRejected(teamIds: string[]): Promise<ForbiddenException> {
    let teams: Array<{ id: string; name: string }> = [];
    if (teamIds.length > 0) {
      try {
        teams = await this.prisma.team.findMany({
          where: { id: { in: teamIds } },
          select: { id: true, name: true },
          orderBy: { name: "asc" },
        });
      } catch {
        // The 403 never depends on the lookup: an empty list, no error text in the response.
        teams = [];
      }
    }
    const base = "The X-Team-Id header does not name one of your teams.";
    const names = teams.map((team) => team.name).join(", ");
    return new ForbiddenException({
      statusCode: 403,
      code: "TEAM_HEADER_REJECTED",
      message: teams.length > 0 ? `${base} Remove it or choose one of: ${names}.` : `${base} Remove it.`,
      teams,
      how_to_fix: teamIds.length > 0 ? "choose_team" : "remove_header",
    });
  }

  /**
   * The JWT context (BR-02, BR-03, D-04): a cached entry is used only when it carries its MFA facts and a
   * status read confirms the user, the membership and the tenant; a stale entry is dropped and the context
   * is loaded again (AC-11, AC-19). There is one entry per person and it counts only for the organization it was
   * made for (ALY-331 D-09). A context without its factors is never cached.
   */
  private async resolveJwtContext(userId: string, tenantId: string, sessionStart?: number): Promise<UserContext> {
    const cached = getUserContext(userId);
    if (cached && cached.tenantId === tenantId) {
      const served = isUsableJwtContext(cached)
        ? await isCachedTenantStillServed(this.prisma, userId, cached.tenantId, sessionStart)
        : null;
      if (served) {
        // Teams come from the status read, never from the entry: a removal shows on the next request (AC-01).
        const { teamIds } = served;
        const soleTeam = teamIds.length === 1 ? teamIds[0] : undefined;
        return { ...cached, teamIds, teamId: soleTeam, activeTeamId: soleTeam };
      }
      invalidateUserContext(userId);
    }

    const userContext = await this.loadUserContext(userId, tenantId, sessionStart);
    if (isUsableJwtContext(userContext)) {
      setUserContext(userId, userContext);
    }
    return userContext;
  }

  /**
   * Loads the status-checked identity (one query) and, for an MFA tenant, whether the person can prove a second step: with a
   * passkey, else with a factor at the provider.
   */
  private async loadUserContext(
    userId: string,
    tenantId: string,
    sessionStart?: number,
  ): Promise<UserContext> {
    const identity = await loadIdentityContext(this.prisma, userId, { tenantId, sessionStart });
    const tenantMfaRequired = identity.tenantMfaRequired;
    const teamIds = identity.teamIds;

    // Only check MFA enrollment if tenant requires it (avoid unnecessary Supabase call)
    // With an authenticator app or a passkey: whoever has one of them proves the second step with it
    let hasMfaEnrolled: boolean | undefined = undefined;
    if (tenantMfaRequired) {
      let isUnreadable = false;
      const canProve = await canProveSecondStep(this.prisma, userId, async () => {
        try {
          const mfaFactors = await this.supabaseService.listMfaFactors(userId);
          return (mfaFactors?.factors || []).some((f: any) => f.factor_type === 'totp' && f.status === 'verified');
        } catch {
          // Unknown, decided in authenticate(). The error is not logged: upstream messages may carry details that do
          // not belong in logs.
          LoggerService.logWarn("mfa_lookup_failed", {
            service: "AuthGuard",
            method: "loadUserContext",
            user: { id: userId },
            data: { event: "mfa_lookup_failed" },
          });
          isUnreadable = true;
          return false;
        }
      });
      hasMfaEnrolled = isUnreadable ? undefined : canProve;
    }

    return {
      userId,
      tenantId: identity.tenantId,
      teamId: teamIds.length === 1 ? teamIds[0] : undefined,
      teamIds,
      activeTeamId: teamIds.length === 1 ? teamIds[0] : undefined,
      tenantMfaRequired,
      hasMfaEnrolled,
      // Step-up looks at every allowed membership, never only the organization of the session.
      anyTenantMfaRequired: identity.allowedTenants.some((tenant) => tenant.mfaRequired),
    };
  }
}
