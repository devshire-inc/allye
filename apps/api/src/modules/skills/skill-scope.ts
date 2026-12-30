import { BadRequestException } from "@nestjs/common";

export const INTERNAL_SKILL_SCOPES = [
  "personal",
  "team",
  "organization",
] as const;

export type InternalSkillScope = (typeof INTERNAL_SKILL_SCOPES)[number];

export interface SkillScopeActor {
  userId: string;
  tenantId: string | null;
  activeTeamId?: string | null;
  /** Backward-compatible alias used by service callers. */
  teamId?: string | null;
  /** Team memberships authorized for reads in the active tenant. */
  authorizedTeamIds?: string[];
  /** Optional parent-tenant evidence for callers outside HTTP auth. */
  authorizedTeams?: Array<{ id: string; tenantId: string }>;
}

export interface SkillScopeInput {
  scope: string;
  tenantId?: string | null;
  teamId?: string | null;
}

export interface SkillScopeTarget {
  scope: InternalSkillScope;
  ownerId: string;
  tenantId: string | null;
  teamId: string | null;
}

export interface SkillOwner {
  type: string;
  id: string | null;
  name?: string;
}

const invalid = (message: string): never => {
  throw new BadRequestException(message);
};

/**
 * Resolve a write target from authenticated context. Request supplied tenant/team
 * identifiers are treated as assertions and are never allowed to override the
 * authenticated scope.
 */
export function resolveSkillScopeTarget(
  actor: SkillScopeActor,
  input: SkillScopeInput,
): SkillScopeTarget {
  if (!INTERNAL_SKILL_SCOPES.includes(input.scope as InternalSkillScope)) {
    return invalid(
      "Skill writes support only personal, team, or organization scope; marketplace is legacy read-only",
    );
  }

  const scope = input.scope as InternalSkillScope;
  const requestedTenantId = input.tenantId ?? null;
  const requestedTeamId = input.teamId ?? null;
  const activeTeamId = actor.activeTeamId !== undefined
    ? actor.activeTeamId
    : actor.teamId ?? null;

  if (scope === "personal") {
    if (requestedTenantId || requestedTeamId) {
      return invalid("Personal skills cannot target a tenant or team");
    }
    return {
      scope,
      ownerId: actor.userId,
      tenantId: null,
      teamId: null,
    };
  }

  if (!actor.tenantId) {
    return invalid(`An authorized organization is required for ${scope} skills`);
  }

  if (requestedTenantId && requestedTenantId !== actor.tenantId) {
    return invalid("Skill target tenant does not match the authenticated organization");
  }

  if (scope === "organization") {
    if (requestedTeamId) {
      return invalid("Organization skills cannot target a team");
    }
    return {
      scope,
      ownerId: actor.tenantId,
      tenantId: actor.tenantId,
      teamId: null,
    };
  }

  if (!activeTeamId) {
    return invalid("A selected team is required to write a team skill");
  }

  if (requestedTeamId && requestedTeamId !== activeTeamId) {
    return invalid("Team skill writes must use the selected team");
  }

  const authorizedTeamIds = actor.authorizedTeamIds;
  if (authorizedTeamIds && !authorizedTeamIds.includes(activeTeamId)) {
    return invalid("You are not authorized to write to the selected team");
  }

  const authorizedTeam = actor.authorizedTeams?.find(
    (team) => team.id === activeTeamId,
  );
  if (authorizedTeam && authorizedTeam.tenantId !== actor.tenantId) {
    return invalid("Selected team does not belong to the authenticated organization");
  }

  return {
    scope,
    ownerId: activeTeamId,
    tenantId: actor.tenantId,
    teamId: activeTeamId,
  };
}

export function ownerForSkill(skill: {
  scope: string;
  author_id: string;
  tenant_id?: string | null;
  team_id?: string | null;
  author?: { name?: string | null } | null;
  team?: { name?: string | null } | null;
  tenant?: { name?: string | null } | null;
}): SkillOwner {
  const withName = (
    type: string,
    id: string | null,
    name: string | null | undefined,
  ): SkillOwner => ({
    type,
    id,
    ...(name ? { name } : {}),
  });

  switch (skill.scope) {
    case "personal":
      return withName("personal", skill.author_id, skill.author?.name);
    case "team":
      return withName("team", skill.team_id ?? null, skill.team?.name);
    case "organization":
      return withName(
        "organization",
        skill.tenant_id ?? null,
        skill.tenant?.name,
      );
    default:
      return { type: skill.scope, id: null };
  }
}
