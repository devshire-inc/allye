import type { Prisma } from "@prisma/client";

/**
 * A deleted team is closed for everyone (ALY-361 BR-01, BR-02): its row and its memberships stay, so every read that
 * decides access asks for an open team. Plain conditions and functions, shared without any DI change.
 */

/** A team that is not deleted. */
export const OPEN_TEAM = { deleted_at: null } as const satisfies Prisma.TeamWhereInput;

/** A project that is not deleted, in a team that is not deleted. */
export const OPEN_PROJECT = { deleted_at: null, team: OPEN_TEAM } as const satisfies Prisma.ProjectWhereInput;

type TeamReader = Pick<Prisma.TransactionClient, "team">;

/** True only for a team that exists and is deleted; an unknown id is not a deleted team. */
export async function isTeamDeleted(db: TeamReader, teamId: string): Promise<boolean> {
  const team = await db.team.findFirst({ where: { id: teamId, deleted_at: { not: null } }, select: { id: true } });
  return team !== null;
}

/**
 * True when one of the ids is a deleted team of the organization that still has a membership row of the person. Any
 * other id, also a deleted team of somebody else, answers false like an unknown one (ALY-361 BR-07).
 */
export async function hasDeletedTeamOfMember(
  db: TeamReader,
  member: { userId: string; tenantId: string },
  teamIds: readonly string[],
): Promise<boolean> {
  const team = await db.team.findFirst({
    where: {
      id: { in: [...teamIds] },
      tenant_id: member.tenantId,
      deleted_at: { not: null },
      members: { some: { user_id: member.userId } },
    },
    select: { id: true },
  });
  return team !== null;
}
