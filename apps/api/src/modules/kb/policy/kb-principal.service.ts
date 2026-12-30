import { Injectable } from "@nestjs/common";
import { PermissionsService } from "../../../access/permissions/permissions.service.js";
import { PrismaService } from "../../../database/prisma.service.js";
import { KbPrincipal } from "./kb-policy.types.js";

/**
 * Builds the policy principal from `req.user`, verifies the ACTIVE tenant membership (same
 * `tenantUser` row and status the permissions service uses) AND an active global `users.status` and loads the caller's permissions, all
 * once per request (memoized on the request object itself, so nothing survives the request).
 * An inactive or removed member gets `active: false` and no permissions:
 * the policy then grants nothing, personal space included. It never throws for that case.
 *
 * MCP delegation already puts the delegating user's identity in `req.user`; its context
 * (isMcpDelegation, scopes, grantId, clientId) is carried through uninterpreted. Every kb route MUST
 * be gated by the delegation route allowlist and scopes (ALY-42.4, ALY-42.19) before the policy.
 */
@Injectable()
export class KbPrincipalService {
  private readonly perRequest = new WeakMap<object, Promise<KbPrincipal>>();

  constructor(
    private readonly permissions: PermissionsService,
    private readonly prisma: PrismaService,
  ) {}

  fromRequest(req: any): Promise<KbPrincipal> {
    const user = req?.user;
    if (!user || typeof user.userId !== "string" || !user.userId || typeof user.tenantId !== "string" || !user.tenantId) {
      return Promise.reject(new Error("kb principal requires req.user.userId and req.user.tenantId"));
    }
    const cached = this.perRequest.get(req);
    if (cached) return cached;
    const loading = this.load(user);
    this.perRequest.set(req, loading);
    loading.catch(() => this.perRequest.delete(req));
    return loading;
  }

  /**
   * The same identity read again, NOT memoized (ALY-158 R2): the active membership and the permissions
   * as they are now, for a long operation that re-checks the policy under its locks (the purge, per
   * slice). Teams and the delegation context are copied from `principal`: membership teams come from
   * the token (D-22), so a team removed mid-request is seen only with the next token, like every route.
   */
  refresh(principal: KbPrincipal): Promise<KbPrincipal> {
    return this.build(principal.userId, principal.tenantId, [...principal.teamIds], {
      isMcpDelegation: principal.isMcpDelegation === true,
      scopes: principal.scopes ? [...principal.scopes] : undefined,
      grantId: principal.grantId,
      clientId: principal.clientId,
    });
  }

  private load(user: any): Promise<KbPrincipal> {
    // Membership only (D-22): the active team is never consulted.
    const teamIds: string[] = Array.isArray(user.teamIds) ? user.teamIds : [];
    return this.build(user.userId, user.tenantId, teamIds, {
      isMcpDelegation: user.isMcpDelegation === true,
      scopes: Array.isArray(user.scopes) ? [...user.scopes] : undefined,
      grantId: typeof user.grantId === "string" ? user.grantId : undefined,
      clientId: typeof user.clientId === "string" ? user.clientId : undefined,
    });
  }

  private async build(
    userId: string,
    tenantId: string,
    teamIds: readonly string[],
    delegation: Pick<KbPrincipal, "isMcpDelegation" | "scopes" | "grantId" | "clientId">,
  ): Promise<KbPrincipal> {
    const membership = await this.prisma.tenantUser.findFirst({
      // Both statuses must be active, in one query (fail closed); AuthGuard checks them on every request too.
      where: { user_id: userId, tenant_id: tenantId, status: "active", user: { status: "active" } },
      select: { id: true },
    });
    if (!membership) {
      return { userId, tenantId, teamIds: [], permissions: new Set(), active: false, ...delegation };
    }
    const granted = await this.permissions.getPermissionsAsStrings(userId, tenantId);
    return { userId, tenantId, teamIds, permissions: new Set(granted), active: true, ...delegation };
  }
}
