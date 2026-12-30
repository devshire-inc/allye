import { ForbiddenException, Injectable, Optional } from '@nestjs/common';
import { ClientModule, ModuleAction, SkillScope } from '@prisma/client';
import { PermissionsService } from '../../access/permissions/permissions.service.js';
import { SkillsRepository } from './infrastructure/skills.repository.js';
import type { UserContext } from './skills.service.js';

export enum SkillGovernanceAction {
  CREATE = 'create',
  EDIT = 'edit',
  DRAFT = 'draft',
  DISTRIBUTE = 'distribute',
  INSTALL = 'install',
  SUBMIT = 'submit',
  APPROVE = 'approve',
  PUBLISH = 'publish',
  ARCHIVE = 'archive',
  REVOKE = 'revoke',
  DELETE = 'delete',
  TRASH = 'trash',
}

export type SkillGovernanceResource = {
  id?: string;
  scope: SkillScope | string;
  tenant_id: string | null;
  team_id: string | null;
  author_id: string;
  is_active?: boolean;
  maintainer_grants?: readonly { user_id: string; revoked_at: Date | null }[];
  maintainerGrants?: readonly { user_id: string; revoked_at: Date | null }[];
};

/**
 * Who is asking to view/install a skill: the caller's tenant (null when unknown
 * or not an active member) and the teams whose skills they may view there.
 */
export type SkillViewer = {
  userId: string;
  tenantId: string | null;
  teamIds: readonly string[];
};

/**
 * Viewer projection of an authenticated request context. Mirrors the library
 * read projection: authorizedTeamIds, then teamIds, then the single teamId.
 */
export function skillViewerFromUser(user: UserContext): SkillViewer {
  const teamIds = user.authorizedTeamIds
    ?? user.teamIds
    ?? (user.teamId ? [user.teamId] : []);
  return { userId: user.userId, tenantId: user.tenantId ?? null, teamIds };
}

/**
 * The single INSTALL predicate (BR-02, D-10): an active, non-marketplace skill
 * the viewer can view. No active-team equality, no module permission and no
 * admin bypass. Request-side and DB-side evaluations both call this function.
 */
export function canInstallSkill(
  resource: Pick<SkillGovernanceResource, 'scope' | 'tenant_id' | 'team_id' | 'author_id' | 'is_active'>,
  viewer: SkillViewer,
): boolean {
  if (resource.is_active === false) return false;
  if (resource.scope === SkillScope.personal) return resource.author_id === viewer.userId;
  if (!resource.tenant_id || resource.tenant_id !== viewer.tenantId) return false;
  if (resource.scope === SkillScope.organization) return true;
  if (resource.scope === SkillScope.team) {
    return resource.team_id !== null && viewer.teamIds.includes(resource.team_id);
  }
  return false;
}

type GovernanceAuthorizationCode =
  | 'SKILL_GOVERNANCE_SCOPE'
  | 'SKILL_GOVERNANCE_RESOURCE'
  | 'SKILL_GOVERNANCE_TENANT'
  | 'SKILL_GOVERNANCE_TEAM'
  | 'SKILL_GOVERNANCE_DENIED';

type GovernanceEvaluation =
  | { allowed: true }
  | { allowed: false; code: GovernanceAuthorizationCode };

/** Stable authorization error that never reveals resource contents or grants. */
export class GovernanceAuthorizationError extends ForbiddenException {
  constructor(readonly code: GovernanceAuthorizationCode) {
    super({
      statusCode: 403,
      code,
      message: 'Skill governance action is not authorized',
    });
  }
}

/**
 * Single server-side evaluator for Skill authority. Ordinary shared CRUD also
 * honors the persisted insert/update/delete module actions (with manage as the
 * master fallback); grants remain live for editor workflows, while elevated
 * lifecycle and distribution actions keep their prior authorization matrix.
 */
@Injectable()
export class GovernanceAuthorizationService {
  constructor(
    private readonly repository: SkillsRepository,
    @Optional() private readonly permissions?: PermissionsService,
  ) {}

  async can(
    user: UserContext,
    resource: SkillGovernanceResource,
    action: SkillGovernanceAction,
  ): Promise<boolean> {
    return (await this.evaluate(user, resource, action)).allowed;
  }

  async assert(
    user: UserContext,
    resource: SkillGovernanceResource,
    action: SkillGovernanceAction,
  ): Promise<void> {
    const evaluation = await this.evaluate(user, resource, action);
    if (!evaluation.allowed) throw new GovernanceAuthorizationError(evaluation.code);
  }

  async assertCanDecide(skill: SkillGovernanceResource, user: UserContext): Promise<void> {
    return this.assert(user, skill, SkillGovernanceAction.APPROVE);
  }

  /** Existing lifecycle seam; archive/revoke share the elevated action matrix. */
  async assertCanManageLifecycle(skill: SkillGovernanceResource, user: UserContext): Promise<void> {
    return this.assert(user, skill, SkillGovernanceAction.ARCHIVE);
  }

  private async evaluate(
    user: UserContext,
    resource: SkillGovernanceResource,
    action: SkillGovernanceAction,
  ): Promise<GovernanceEvaluation> {
    if (resource.is_active === false) {
      return { allowed: false, code: 'SKILL_GOVERNANCE_RESOURCE' };
    }
    if (action === SkillGovernanceAction.INSTALL) {
      return canInstallSkill(resource, skillViewerFromUser(user))
        ? { allowed: true }
        : { allowed: false, code: 'SKILL_GOVERNANCE_DENIED' };
    }
    if (resource.scope === SkillScope.personal) {
      if (
        action === SkillGovernanceAction.APPROVE ||
        action === SkillGovernanceAction.PUBLISH ||
        action === SkillGovernanceAction.ARCHIVE ||
        action === SkillGovernanceAction.REVOKE
      ) {
        // Personal skills have no tenant-scoped skills:manage authority.
        return { allowed: false, code: 'SKILL_GOVERNANCE_DENIED' };
      }
      return resource.author_id === user.userId
        ? { allowed: true }
        : { allowed: false, code: 'SKILL_GOVERNANCE_DENIED' };
    }
    if (resource.scope !== SkillScope.team && resource.scope !== SkillScope.organization) {
      return { allowed: false, code: 'SKILL_GOVERNANCE_SCOPE' };
    }
    if (!resource.tenant_id || resource.tenant_id !== user.tenantId) {
      return { allowed: false, code: 'SKILL_GOVERNANCE_TENANT' };
    }

    const activeTeamId = user.activeTeamId ?? user.teamId ?? null;
    if (resource.scope === SkillScope.team && resource.team_id !== activeTeamId) {
      return { allowed: false, code: 'SKILL_GOVERNANCE_TEAM' };
    }

    if (action === SkillGovernanceAction.CREATE) {
      if (await this.isContainerOwner(resource, user)) return { allowed: true };
      return (await this.hasCrudPermission(user, resource.tenant_id, ModuleAction.insert))
        ? { allowed: true }
        : { allowed: false, code: 'SKILL_GOVERNANCE_DENIED' };
    }

    if (
      action === SkillGovernanceAction.EDIT ||
      action === SkillGovernanceAction.DRAFT ||
      action === SkillGovernanceAction.DISTRIBUTE ||
      action === SkillGovernanceAction.SUBMIT
    ) {
      if (await this.isContainerOwner(resource, user)) return { allowed: true };
      if (!resource.id) return { allowed: false, code: 'SKILL_GOVERNANCE_DENIED' };
      const lookup = this.repository.findActiveEditorGrant;
      const activeGrant = typeof lookup === 'function'
        ? await lookup.call(this.repository, resource.id, user.userId)
        : (resource.maintainer_grants ?? resource.maintainerGrants ?? [])
          .some((grant) => grant.user_id === user.userId && grant.revoked_at == null);
      if (activeGrant) return { allowed: true };
      if (
        action === SkillGovernanceAction.EDIT &&
        await this.hasCrudPermission(user, resource.tenant_id, ModuleAction.update)
      ) {
        return { allowed: true };
      }
      return { allowed: false, code: 'SKILL_GOVERNANCE_DENIED' };
    }

    if (action === SkillGovernanceAction.TRASH) {
      if (await this.isContainerOwner(resource, user)) return { allowed: true };
      return (await this.hasCrudPermission(user, resource.tenant_id, ModuleAction.delete))
        ? { allowed: true }
        : { allowed: false, code: 'SKILL_GOVERNANCE_DENIED' };
    }

    if (action === SkillGovernanceAction.DELETE && await this.isContainerOwner(resource, user)) {
      return { allowed: true };
    }

    return (await this.hasPermission(user, resource.tenant_id, ModuleAction.manage))
      ? { allowed: true }
      : { allowed: false, code: 'SKILL_GOVERNANCE_DENIED' };
  }

  private async hasCrudPermission(
    user: UserContext,
    tenantId: string,
    action: ModuleAction,
  ): Promise<boolean> {
    return (
      await this.hasPermission(user, tenantId, action) ||
      await this.hasPermission(user, tenantId, ModuleAction.manage)
    );
  }

  private async hasPermission(
    user: UserContext,
    tenantId: string,
    action: ModuleAction,
  ): Promise<boolean> {
    return Boolean(
      this.permissions && await this.permissions.hasPermission(
        user.userId,
        tenantId,
        ClientModule.skills,
        action,
      ),
    );
  }

  private isContainerOwner(
    resource: SkillGovernanceResource,
    user: UserContext,
  ): Promise<boolean> {
    return this.repository.isSkillContainerOwner(
      resource,
      user.userId,
      user.tenantId,
      user.activeTeamId ?? user.teamId ?? null,
    );
  }
}
