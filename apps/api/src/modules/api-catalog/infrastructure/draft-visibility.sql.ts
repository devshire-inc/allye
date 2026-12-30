import { Prisma } from "@prisma/client";
import {
  DraftVisibility,
  normalizeTeamIds,
} from "../domain/draft-visibility.js";

/**
 * The ONE SQL form of the draft rule (D-04), used by the data and the count
 * statement of every search route. `alias` is the specifications table alias.
 *
 * - Everybody, managers and the creator too: no draft of a deleted team (ALY-361 BR-05).
 * - Managers: nothing else.
 * - Others: also non-drafts, own drafts and drafts of the caller's teams. The team
 *   list is always a bound real array (empty array => `= ANY('{}')` is false);
 *   a missing user id drops the creator branch (fail closed).
 */
export function draftVisibilitySql(
  visibility: DraftVisibility,
  alias = "s",
): Prisma.Sql {
  const a = Prisma.raw(alias);
  const notClosed = Prisma.sql`AND NOT (${a}.lifecycle_status = 'draft' AND EXISTS (SELECT 1 FROM teams closed WHERE closed.id = ${a}.team_id AND closed.deleted_at IS NOT NULL))`;
  if (visibility.hasManagePermission === true) return notClosed;

  const teamIds = normalizeTeamIds(visibility.teamIds);
  const branches: Prisma.Sql[] = [
    Prisma.sql`${a}.lifecycle_status <> 'draft'`,
    Prisma.sql`${a}.team_id = ANY(${teamIds}::text[])`,
  ];
  if (typeof visibility.userId === "string" && visibility.userId.length > 0) {
    branches.splice(1, 0, Prisma.sql`${a}.created_by = ${visibility.userId}`);
  }
  return Prisma.sql`AND (${Prisma.join(branches, " OR ")}) ${notClosed}`;
}
