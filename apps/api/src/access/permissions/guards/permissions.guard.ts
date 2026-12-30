import { Injectable, CanActivate, ExecutionContext, ForbiddenException, HttpException, ServiceUnavailableException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthBoundaryError, mcpAuthUnavailable } from '../../../common/http/auth-boundary-error.js';
import { apiError } from '../../../common/http/api-error.js';
import { ALL_PERMISSIONS_KEY, NO_PERMISSION_REQUIRED_KEY, PERMISSIONS_KEY } from '../decorators/permissions.decorator.js';
import { PrismaService } from '../../../database/prisma.service.js';

export interface PermissionMetadata {
  module: string;
  action: string;
}

/**
 * 403 MISSING_PERMISSION: "Insufficient permissions" plus which permission(s) are required.
 * `mode: "any"` means one of `required` is enough; `"all"` lists the ones still missing.
 */
function missingPermission(required: PermissionMetadata[], mode: 'any' | 'all'): HttpException {
  const names = required.map((r) => `${r.module}:${r.action}`);
  const label = mode === 'any' && names.length > 1 ? `one of ${names.join(', ')}` : names.join(', ');
  return apiError('MISSING_PERMISSION', `Insufficient permissions: requires ${label}`, { required: names, mode });
}

/** Request-scoped permission memo (a Map on the request object, never shared between requests). */
const PERMISSION_MEMO = Symbol('allye.permissionMemo');

@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(
    private reflector: Reflector,
    private prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const { requiredPermissions, requiredAllPermissions } = this.effectiveRequirement(context);

    // No requirement (declared opt-out, or a route with no metadata at all): allow, as before ALY-223.3.
    // Undecorated routes are rejected by the route census, not at runtime, so no existing route changes behavior.
    if (!requiredPermissions && !requiredAllPermissions) {
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const user = request.user;
    const delegated = user?.isMcpDelegation === true;

    if (!user || !user.userId) {
      if (delegated) throw new AuthBoundaryError('MCP_FORBIDDEN');
      throw new ForbiddenException('User not authenticated');
    }

    let resolvedPermissions: Set<string>;
    try {
      resolvedPermissions = await this.getUserPermissions(request, user.userId, user.tenantId);
    } catch (error) {
      if (delegated) throw mcpAuthUnavailable('permissions_guard.resolve_permissions', error, request.requestId);
      throw new ServiceUnavailableException('Authorization service unavailable');
    }

    if (requiredPermissions?.length) {
      const hasAnyPermission = requiredPermissions.some(
        required => resolvedPermissions.has(`${required.module}:${required.action}`),
      );
      if (!hasAnyPermission) {
        if (delegated) throw new AuthBoundaryError('MCP_FORBIDDEN');
        throw missingPermission(requiredPermissions, 'any');
      }
    }

    if (requiredAllPermissions?.length) {
      const hasAllPermissions = requiredAllPermissions.every(
        required => resolvedPermissions.has(`${required.module}:${required.action}`),
      );
      if (!hasAllPermissions) {
        if (delegated) throw new AuthBoundaryError('MCP_FORBIDDEN');
        const missing = requiredAllPermissions.filter(
          required => !resolvedPermissions.has(`${required.module}:${required.action}`),
        );
        throw missingPermission(missing, 'all');
      }
    }

    request.user = {
      ...user,
      permissions: [...resolvedPermissions],
    };
    return true;
  }

  /**
   * ALY-223.3 (D-04): handler-level metadata (either key, or the opt-out) overrides class-level metadata as a
   * whole; with none at handler level the class-level metadata applies. A requirement beats an opt-out declared
   * at the same level. The "OR" key and the "AND" key of the losing level are ignored entirely.
   */
  private effectiveRequirement(context: ExecutionContext): {
    requiredPermissions?: PermissionMetadata[];
    requiredAllPermissions?: PermissionMetadata[];
  } {
    for (const target of [context.getHandler(), context.getClass?.()]) {
      if (!target) continue;
      const any = this.reflector.get<PermissionMetadata[] | undefined>(PERMISSIONS_KEY, target);
      const all = this.reflector.get<PermissionMetadata[] | undefined>(ALL_PERMISSIONS_KEY, target);
      if (any || all) return { requiredPermissions: any ?? undefined, requiredAllPermissions: all ?? undefined };
      if (this.reflector.get<string | undefined>(NO_PERMISSION_REQUIRED_KEY, target)) return {};
    }
    return {};
  }

  /**
   * All granted permissions of the user in the tenant: the union over EVERY active TenantUser row of the
   * tenant (same rule as PermissionsService.hasPermission/grantedActions, ALY-180 BR-06). One statement,
   * memoised on the request (`PERMISSION_MEMO`) so a second guard pass on the same request costs none.
   * Never shared across requests: the next request reads the database again, so a revoked grant, a removed
   * group or a suspended TenantUser is denied on the very next request.
   */
  private async getUserPermissions(
    request: Record<symbol, unknown>,
    userId: string,
    tenantId?: string | null,
  ): Promise<Set<string>> {
    if (!tenantId) return new Set();

    const memo = ((request[PERMISSION_MEMO] as Map<string, Promise<Set<string>>> | undefined) ??= new Map());
    const key = `${tenantId}:${userId}`;
    const cached = memo.get(key);
    if (cached) return new Set(await cached);

    const loading = this.loadPermissions(userId, tenantId);
    memo.set(key, loading);
    try {
      return new Set(await loading);
    } catch (error) {
      memo.delete(key); // a failure is never memoised
      throw error;
    }
  }

  private async loadPermissions(userId: string, tenantId: string): Promise<Set<string>> {
    const rows = await this.prisma.accessGroupPermission.findMany({
      where: {
        is_granted: true,
        group: {
          tenant_users: {
            some: { user: { user_id: userId, tenant_id: tenantId, status: 'active' } },
          },
        },
      },
      select: { module: true, action: true },
      distinct: ['module', 'action'],
    });
    return new Set(rows.map((row) => `${row.module}:${row.action}`));
  }
}
