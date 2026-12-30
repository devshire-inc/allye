import { BadRequestException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { OPEN_TEAM } from "../../../access/identity/open-team.js";

/** Who is asking: caller, their organization (null or empty is refused) and visible teams. */
export interface MemoryVisibilityScope {
  userId: string;
  tenantId: string | null;
  teamIds: readonly string[];
}

export interface MemoryVisibilityRow {
  user_id: string;
  scope: string;
  team_id: string | null;
  tenant_id: string | null;
  invalidated_at: Date | null;
  /** Only read when hideForeignArchived is set. */
  archived_at?: Date | null;
}

export interface MemoryVisibilityOptions {
  includeInvalidated?: boolean;
  /**
   * Opt-in (default false): also hide ANOTHER author's archived row, keeping
   * the caller's own archived rows. Used wherever a hop, peer or edge endpoint
   * is joined (graph, relations, neighbours, stats peers), so an archived
   * teammate row never leaks through an edge. getVisible and hydration do not
   * use it (they already drop every archived row).
   */
  hideForeignArchived?: boolean;
}

const SAFE_ALIAS = /^[a-z_][a-z0-9_]*$/;

/**
 * The organization every memory read and write is bound to (ALY-331 BR-01):
 * the one of the authenticated credential. An empty one is refused, never
 * guessed and never read as "all organizations".
 */
export function requireOrganization(tenantId: string | null | undefined): string {
  if (!tenantId) {
    throw new BadRequestException("A memory request needs an organization");
  }
  return tenantId;
}

/**
 * The single visibility predicate: own personal OR team-scope in a visible
 * team, AND tenant, AND not invalidated (unless opted in). Every value is
 * bound; no function wraps an indexed column (NFR-01). An empty team set
 * binds an empty array, so the team branch matches nothing.
 */
export function buildVisibilityFragment(
  callerId: string,
  teamIds: readonly string[],
  tenantId: string | null,
  alias: string = "m",
  opts: MemoryVisibilityOptions = {},
): Prisma.Sql {
  if (!SAFE_ALIAS.test(alias)) {
    throw new Error("invalid sql alias");
  }
  const organization = requireOrganization(tenantId);
  const col = (c: string) => Prisma.raw(`${alias}.${c}`);
  const invalidated = opts.includeInvalidated
    ? Prisma.empty
    : Prisma.sql` AND ${col("invalidated_at")} IS NULL`;
  const archived = opts.hideForeignArchived
    ? Prisma.sql` AND (${col("archived_at")} IS NULL OR ${col("user_id")} = ${callerId})`
    : Prisma.empty;
  return Prisma.sql`(((${col("scope")} = 'personal' AND ${col("user_id")} = ${callerId}) OR (${col("scope")} = 'team' AND ${col("team_id")} IS NOT NULL AND ${col("team_id")} = ANY(${[...teamIds]}::text[]))) AND ${col("tenant_id")} = ${organization}${invalidated}${archived})`;
}

/**
 * A team memory of a deleted team is closed, also to its author (ALY-361 BR-03). The reads that go by author, and not
 * by the caller's teams, add this condition. Personal memories, and old team memories without a team, stay open.
 */
export const NOT_IN_DELETED_TEAM = {
  OR: [{ scope: { not: "team" } }, { team_id: null }, { team: OPEN_TEAM }],
} satisfies Prisma.MemoryWhereInput;

/** NOT_IN_DELETED_TEAM for raw SQL on `memories m`. Never NULL: `scope` is NOT NULL and EXISTS is true or false. */
export const NOT_IN_DELETED_TEAM_SQL = Prisma.sql`NOT (m.scope = 'team' AND EXISTS (SELECT 1 FROM teams closed WHERE closed.id = m.team_id AND closed.deleted_at IS NOT NULL))`;

export class MemoryAccessPolicy {
  canRead(
    scope: MemoryVisibilityScope,
    row: MemoryVisibilityRow,
    opts: MemoryVisibilityOptions = {},
  ): boolean {
    if (!scope.tenantId || row.tenant_id !== scope.tenantId) return false;
    if (!opts.includeInvalidated && row.invalidated_at !== null) return false;
    if (
      opts.hideForeignArchived &&
      row.archived_at != null &&
      row.user_id !== scope.userId
    ) {
      return false;
    }
    if (row.scope === "personal") return row.user_id === scope.userId;
    if (row.scope === "team") {
      return row.team_id !== null && scope.teamIds.includes(row.team_id);
    }
    return false;
  }

  /** Author = memories.user_id equality; no admin override (D-14). */
  isAuthor(actorUserId: string, row: { user_id: string }): boolean {
    return row.user_id === actorUserId;
  }
}
