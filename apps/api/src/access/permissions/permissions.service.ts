import { Injectable, Logger, ForbiddenException } from "@nestjs/common";
import { apiError } from "../../common/http/api-error.js";
import { PrismaService } from "../../database/prisma.service.js";
import { isTeamDeleted } from "../identity/open-team.js";
import { ClientModule, ModuleAction } from "@prisma/client";

/**
 * Represents a consolidated permission
 */
export interface Permission {
  module: ClientModule;
  action: ModuleAction;
}

/**
 * Represents a permission with its granted status
 */
export interface PermissionWithGrant extends Permission {
  isGranted: boolean;
}

/**
 * 🔐 PERMISSIONS SERVICE
 * Centralized service for consolidating and checking user permissions.
 *
 * Flow:
 * User → TenantUser → TenantUserAccessGroup → AccessGroup → AccessGroupPermission
 */
@Injectable()
export class PermissionsService {
  private readonly logger = new Logger(PermissionsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Get all consolidated permissions for a user in a specific tenant.
   * Fetches all AccessGroups the user belongs to and merges their permissions.
   *
   * @param userId - The user's ID (from User table)
   * @param tenantId - The tenant's ID
   * @returns Array of permissions sorted by module
   */
  async getConsolidatedPermissions(
    userId: string,
    tenantId: string,
  ): Promise<Permission[]> {
    this.logger.debug(
      `Getting consolidated permissions for user ${userId} in tenant ${tenantId}`,
    );

    // One statement: the union over EVERY active TenantUser of the tenant (the guard's rule, ALY-180 BR-06).
    const permissions = await this.prisma.accessGroupPermission.findMany({
      where: {
        is_granted: true, // Only granted permissions
        group: {
          tenant_users: {
            some: { user: { user_id: userId, tenant_id: tenantId, status: "active" } },
          },
        },
      },
      select: {
        module: true,
        action: true,
      },
      orderBy: [
        { module: "asc" },
        { action: "asc" },
      ],
    });

    // Remove duplicates (user might be in multiple groups with same permissions)
    const uniquePermissions = this.deduplicatePermissions(permissions);

    this.logger.debug(
      `User ${userId} has ${uniquePermissions.length} consolidated permissions`,
    );

    return uniquePermissions;
  }

  /**
   * Check if a user has a specific permission in a tenant.
   *
   * @param userId - The user's ID
   * @param tenantId - The tenant's ID
   * @param module - The module to check
   * @param action - The action to check
   * @returns true if the user has the permission, false otherwise
   */
  async hasPermission(
    userId: string,
    tenantId: string,
    module: ClientModule,
    action: ModuleAction,
  ): Promise<boolean> {
    this.logger.debug(
      `Checking permission ${module}:${action} for user ${userId} in tenant ${tenantId}`,
    );

    // One statement. The rule is the guard's and grantedActions': a granted permission of a group of ANY
    // active TenantUser of the tenant (ALY-180 BR-06, AC-12). It used to read ONE active TenantUser
    // (findFirst), which disagreed with the guard for a user with several active rows in one tenant.
    const permission = await this.prisma.accessGroupPermission.findFirst({
      where: {
        module,
        action,
        is_granted: true,
        group: {
          tenant_users: {
            some: { user: { user_id: userId, tenant_id: tenantId, status: "active" } },
          },
        },
      },
      select: { id: true },
    });

    const hasPermission = permission !== null;

    this.logger.debug(
      `Permission ${module}:${action} for user ${userId}: ${hasPermission}`,
    );

    return hasPermission;
  }

  /**
   * Which of `actions` on `module` the user holds in the tenant, in ONE query (the batch twin of `hasPermission`:
   * same rule, an active TenantUser of the tenant in a group with the granted permission). An unknown or inactive
   * user holds none.
   */
  async grantedActions(
    userId: string,
    tenantId: string,
    module: ClientModule,
    actions: ReadonlyArray<ModuleAction>,
  ): Promise<Set<ModuleAction>> {
    const rows = await this.prisma.accessGroupPermission.findMany({
      where: {
        module,
        action: { in: [...actions] },
        is_granted: true,
        group: {
          tenant_users: {
            some: { user: { user_id: userId, tenant_id: tenantId, status: "active" } },
          },
        },
      },
      select: { action: true },
      distinct: ["action"],
    });
    return new Set(rows.map((r) => r.action));
  }

  /**
   * Check multiple permissions at once.
   * Returns a map of permission string to boolean.
   *
   * @param userId - The user's ID
   * @param tenantId - The tenant's ID
   * @param permissions - Array of {module, action} to check
   * @returns Map of "module:action" -> boolean
   */
  async hasPermissions(
    userId: string,
    tenantId: string,
    permissions: Permission[],
  ): Promise<Map<string, boolean>> {
    const result = new Map<string, boolean>();

    // Get all consolidated permissions once
    const userPermissions = await this.getConsolidatedPermissions(userId, tenantId);
    const permissionSet = new Set(
      userPermissions.map((p) => `${p.module}:${p.action}`),
    );

    // Check each requested permission
    for (const perm of permissions) {
      const key = `${perm.module}:${perm.action}`;
      result.set(key, permissionSet.has(key));
    }

    return result;
  }

  /**
   * Get permissions as a simple string array for API responses.
   * Format: ["module:action", "module:action", ...]
   *
   * @param userId - The user's ID
   * @param tenantId - The tenant's ID
   * @returns Array of permission strings
   */
  async getPermissionsAsStrings(
    userId: string,
    tenantId: string,
  ): Promise<string[]> {
    const permissions = await this.getConsolidatedPermissions(userId, tenantId);
    return permissions.map((p) => `${p.module}:${p.action}`);
  }

  /**
   * Remove duplicate permissions from an array.
   */
  private deduplicatePermissions(permissions: Permission[]): Permission[] {
    const seen = new Set<string>();
    const unique: Permission[] = [];

    for (const perm of permissions) {
      const key = `${perm.module}:${perm.action}`;
      if (!seen.has(key)) {
        seen.add(key);
        unique.push(perm);
      }
    }

    return unique;
  }

  // ==================== TEAM ACCESS VALIDATION ====================

  /**
   * 🔐 Check if user can access a resource from a specific team.
   *
   * Rules:
   * - SELECT: User can view resources from ANY team (within tenant)
   * - INSERT/UPDATE/DELETE: User can only modify resources from their OWN team
   * - MANAGE: User can do everything on ANY team (override), except a deleted one (ALY-361 BR-05)
   *
   * @param userId - The user's ID
   * @param tenantId - The tenant's ID
   * @param module - The module being accessed (PROJECTS, SKILLS, etc.)
   * @param action - The action being performed (SELECT, INSERT, UPDATE, DELETE)
   * @param resourceTeamId - The team_id of the resource being accessed
   * @param userTeamId - The user's team_id (from req.user.teamId)
   * @returns true if access is allowed, false otherwise
   */
  async canAccessTeamResource(
    userId: string,
    tenantId: string,
    module: ClientModule,
    action: ModuleAction,
    resourceTeamId: string | null | undefined,
    userTeamId: string | null | undefined,
  ): Promise<boolean> {
    return (await this.decideTeamAccess(userId, tenantId, module, action, resourceTeamId, userTeamId)) === "allowed";
  }

  /** The rule of `canAccessTeamResource`, with the reason of a refusal. */
  private async decideTeamAccess(
    userId: string,
    tenantId: string,
    module: ClientModule,
    action: ModuleAction,
    resourceTeamId: string | null | undefined,
    userTeamId: string | null | undefined,
  ): Promise<"allowed" | "deleted_team" | "other_team"> {
    this.logger.debug(
      `Checking team access: user=${userId}, module=${module}, action=${action}, resourceTeam=${resourceTeamId}, userTeam=${userTeamId}`,
    );

    // Rule 1: SELECT is free for all content modules (view is always cross-team)
    const SHARED_MODULES: ClientModule[] = [
      ClientModule.api_catalog,
      ClientModule.documentation_items,
      ClientModule.skills,
      ClientModule.projects,
    ];
    if (action === ModuleAction.select && SHARED_MODULES.includes(module)) {
      this.logger.debug(`SELECT action on shared module ${module} - allowing access to any team`);
      return "allowed";
    }

    // Rule 2: If resource has no team (null), allow access
    if (!resourceTeamId) {
      this.logger.debug(`Resource has no team - allowing access`);
      return "allowed";
    }

    // Rule 3: If user is a member of the resource's team, allow
    if (userTeamId && resourceTeamId === userTeamId) {
      this.logger.debug(`User's active team matches resource team - allowing access`);
      return "allowed";
    }

    // Rule 4: Check if user has MANAGE permission for this module (cross-team access)
    const hasManage = await this.hasPermission(
      userId,
      tenantId,
      module,
      ModuleAction.manage,
    );

    if (hasManage && (await isTeamDeleted(this.prisma, resourceTeamId))) {
      this.logger.debug(`Access denied: the resource team was deleted, so MANAGE does not count`);
      return "deleted_team";
    }

    if (hasManage) {
      this.logger.debug(`User has MANAGE permission - allowing cross-team access`);
      return "allowed";
    }

    // No access
    this.logger.debug(
      `Access denied: user team (${userTeamId}) != resource team (${resourceTeamId}) and no MANAGE permission`,
    );
    return "other_team";
  }

  /**
   * 🔐 Assert that user can access a resource from a specific team.
   * Throws ForbiddenException if access is denied.
   *
   * @throws ForbiddenException if user cannot access the resource
   */
  async assertTeamAccess(
    userId: string,
    tenantId: string,
    module: ClientModule,
    action: ModuleAction,
    resourceTeamId: string | null | undefined,
    userTeamId: string | null | undefined,
  ): Promise<void> {
    const access = await this.decideTeamAccess(
      userId,
      tenantId,
      module,
      action,
      resourceTeamId,
      userTeamId,
    );

    if (access === "deleted_team") {
      // No `required`: no right opens a deleted team (ALY-361 BR-05).
      throw apiError(
        "FORBIDDEN_TEAM",
        "This resource belongs to a deleted team and can no longer be changed.",
        { module, action, team_id: resourceTeamId ?? null },
      );
    }
    if (access === "other_team") {
      throw apiError(
        "FORBIDDEN_TEAM",
        `You don't have permission to ${action} this resource. It belongs to a different team.`,
        { module, action, team_id: resourceTeamId ?? null, active_team_id: userTeamId ?? null, required: `${module}:manage` },
      );
    }
  }

  /**
   * 🔐 Check if user can create a resource in a specific team.
   * For INSERT operations, validates that either:
   * - The target team is the user's own team
   * - The user has MANAGE permission for the module
   *
   * @param userId - The user's ID
   * @param tenantId - The tenant's ID
   * @param module - The module being accessed
   * @param targetTeamId - The team where the resource will be created
   * @param userTeamId - The user's team_id
   * @returns true if creation is allowed, false otherwise
   */
  async canCreateInTeam(
    userId: string,
    tenantId: string,
    module: ClientModule,
    targetTeamId: string | null | undefined,
    userTeamId: string | null | undefined,
  ): Promise<boolean> {
    return this.canAccessTeamResource(
      userId,
      tenantId,
      module,
      ModuleAction.insert,
      targetTeamId,
      userTeamId,
    );
  }

  /**
   * 🔐 Assert that user can create a resource in a specific team.
   * Throws ForbiddenException if creation is not allowed.
   *
   * @throws ForbiddenException if user cannot create in the target team
   */
  async assertCanCreateInTeam(
    userId: string,
    tenantId: string,
    module: ClientModule,
    targetTeamId: string | null | undefined,
    userTeamId: string | null | undefined,
  ): Promise<void> {
    const canCreate = await this.canCreateInTeam(
      userId,
      tenantId,
      module,
      targetTeamId,
      userTeamId,
    );

    if (!canCreate) {
      throw apiError(
        "FORBIDDEN_TEAM",
        `You don't have permission to create resources in this team. You can only create in your own team.`,
        { module, action: "insert", team_id: targetTeamId ?? null, active_team_id: userTeamId ?? null, required: `${module}:manage` },
      );
    }
  }

  // ==================== TEAM MEMBERSHIP AUTHORIZATION (ALY-15 D-03) ====================

  /**
   * 🔐 Membership rule: the caller must be a member of the resource's team (`teamIds`) or hold
   * `<module>:manage`; then must hold `<module>:<action>`. The active team is never consulted.
   *
   * - not a member and no manage → throws `onNotMember()` (e.g. an entity 404 with no team details)
   * - member (or manage) without the action → 403 MISSING_PERMISSION (same shape as PermissionsGuard)
   */
  async assertTeamMembershipAccess(
    userId: string,
    tenantId: string,
    module: ClientModule,
    action: ModuleAction,
    resourceTeamId: string | null | undefined,
    teamIds: readonly string[],
    onNotMember: () => Error,
  ): Promise<void> {
    const isMember = !!resourceTeamId && teamIds.includes(resourceTeamId);
    if (!isMember && !(await this.hasPermission(userId, tenantId, module, ModuleAction.manage))) {
      this.logDenied("not_member", userId, module, action, resourceTeamId);
      throw onNotMember();
    }

    if (!(await this.hasPermission(userId, tenantId, module, action))) {
      this.logDenied("no_permission", userId, module, action, resourceTeamId);
      const required = `${module}:${action}`;
      throw apiError("MISSING_PERMISSION", `Insufficient permissions: requires ${required}`, {
        required: [required],
        mode: "any",
      });
    }
  }

  private logDenied(
    reason: "not_member" | "no_permission",
    userId: string,
    module: ClientModule,
    action: ModuleAction,
    resourceTeamId: string | null | undefined,
  ): void {
    this.logger.warn({
      event: "authz.denied",
      reason,
      user_id: userId,
      module,
      action,
      resource_team_id: resourceTeamId ?? null,
    });
  }
}
