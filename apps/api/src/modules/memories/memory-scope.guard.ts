import {
  CanActivate,
  ExecutionContext,
  HttpException,
  Injectable,
  ServiceUnavailableException,
} from "@nestjs/common";
import { PermissionsService } from "../../access/permissions/permissions.service.js";
import { MEMORY_SCOPES } from "../../access/permissions/memory-permissions.js";
import { apiError } from "../../common/http/api-error.js";
import { LoggerService } from "../../common/logging/logger.service.js";
import { getMemoryScopeEnforcement } from "../../config/environments.js";
import { PrismaService } from "../../database/prisma.service.js";
import { MEMORY_ROUTE_SCOPES, routeKeyOf } from "./memory-route-scopes.js";

/** Stable event name of the would-be denial log line. */
export const MEMORY_SCOPE_WOULD_DENY_EVENT = "memory_scope.would_deny";

/** Scope name used for a handler that has no entry in the table. */
const UNDECLARED_SCOPE = "memories:undeclared";

/**
 * Enforces the route-to-scope table (memory-route-scopes.ts) behind MEMORY_SCOPE_ENFORCEMENT
 * (ALY-36 AC-22, BR-10, D-22). Runs AFTER AuthGuard (class-level guards run first, so
 * `req.user` and the TEAM_HEADER_MODE hook `req.rejectedTeamId` are already settled) and BEFORE the
 * handler, so a scope denial happens before any resource lookup and leaks nothing about existence.
 *
 * Permission source: the user's access-group permissions, via PermissionsService.hasPermission
 * (granted rows of the active TenantUser's groups). A personal access token or an MCP delegation is
 * limited twice: by its own scopes (AuthGuard with pat-route-scopes.ts, the delegation guard) and by the group
 * permission of its user, here.
 *
 * Modes (MEMORY_SCOPE_ENFORCEMENT, read per call):
 *  - `on` (the default): 403 without a granted `memories:<action>` row; a failed permission read is a 503.
 *  - `log`: everything passes; a denial that comes from a configured group writes `memory_scope.would_deny`.
 *  - `off`: no check.
 *
 * The log line carries route (method + declared template, never the URL), user id and scope, nothing else: no
 * tenant, params, body or headers. The 403 is identical for every denied case of a scope (`MISSING_PERMISSION`, key
 * `memories.scope_required`, details.required = [`memories:<action>`]), so it reveals the scope and no role or group.
 */
@Injectable()
export class MemoryScopeGuard implements CanActivate {
  constructor(
    private readonly permissions: PermissionsService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const mode = getMemoryScopeEnforcement();
    if (mode === "off") return true;

    const route = routeKeyOf(context.getClass(), context.getHandler());
    const entry = route ? MEMORY_ROUTE_SCOPES[route] : undefined;
    const user = context.switchToHttp().getRequest()?.user;
    const userId: string | undefined = user?.userId;
    const tenantId: string | undefined = user?.tenantId;

    if (!entry) {
      // Fail closed on a handler without a declared scope (the reflection test prevents this).
      return this.deny(mode, route ?? "undeclared", userId, UNDECLARED_SCOPE, true);
    }
    const scope = MEMORY_SCOPES[entry.scope];
    const named = `${scope.module}:${scope.action}`;

    if (!userId || !tenantId) {
      return this.deny(mode, route!, userId, named, false);
    }

    let granted: boolean;
    let hasAnyMemoryRow = false;
    try {
      granted = await this.permissions.hasPermission(
        userId,
        tenantId,
        scope.module,
        scope.action,
      );
      if (!granted) {
        hasAnyMemoryRow =
          (await this.prisma.accessGroupPermission.count({
            where: {
              module: scope.module,
              group: {
                tenant_users: {
                  some: {
                    user: { user_id: userId, tenant_id: tenantId, status: "active" },
                  },
                },
              },
            },
          })) > 0;
      }
    } catch {
      if (mode === "on") {
        throw new ServiceUnavailableException("Authorization service unavailable");
      }
      return true;
    }

    if (granted) return true;
    return this.deny(mode, route!, userId, named, hasAnyMemoryRow);
  }

  /** `log` passes (logging only a real would-deny); `on` throws the fixed 403. */
  private deny(
    mode: "log" | "on",
    route: string,
    userId: string | undefined,
    scope: string,
    wouldDeny: boolean,
  ): boolean {
    if (mode === "log") {
      if (wouldDeny && userId) {
        try {
          LoggerService.logWarn(MEMORY_SCOPE_WOULD_DENY_EVENT, {
            service: "MemoryScopeGuard",
            method: "canActivate",
            user: { id: userId },
            data: { event: MEMORY_SCOPE_WOULD_DENY_EVENT, route, scope },
          });
        } catch {
          // A failing logger must never turn log mode into an outage.
        }
      }
      return true;
    }
    throw missingScope(scope);
  }
}

function missingScope(scope: string): HttpException {
  return apiError("MISSING_PERMISSION", "memories.scope_required", {
    required: [scope],
    mode: "all",
  });
}
