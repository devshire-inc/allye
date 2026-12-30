import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";
import { KbPrincipal, KbSpaceDescriptor, KbSpaceKindValue } from "../policy/kb-policy.types.js";
import { readableSpacesWhere } from "../policy/readable-space-ids.js";

/** A space with the project facts the policy and the listing need, as read from the database. */
export interface KbSpaceRecord {
  id: string;
  descriptor: KbSpaceDescriptor;
  projectKey: string | null;
  projectName: string | null;
}

/** Narrowing of `listReadable`; a key is omitted, never `null`, when its filter is not requested. */
export interface KbListReadableOptions {
  /** Teams whose project spaces stay listed (see `projectTeamScope`); omitted means no team filter. */
  projectTeamIds?: readonly string[];
}

interface SpaceJoinRow {
  id: string;
  kind: KbSpaceKindValue;
  tenant_id: string;
  project_id: string | null;
  owner_user_id: string | null;
  orphaned_at: Date | null;
  deleted_at: Date | null;
  project_key: string | null;
  project_name: string | null;
  project_team_id: string | null;
  project_status: string | null;
  project_deleted: boolean;
  team_deleted: boolean;
}

const SELECT_SPACES = Prisma.sql`
  SELECT s.id, s.kind::text AS kind, s.tenant_id, s.project_id, s.owner_user_id, s.orphaned_at, s.deleted_at,
         p.key AS project_key, p.name AS project_name, p.team_id AS project_team_id,
         p.status::text AS project_status,
         (s.kind = 'project' AND (p.id IS NULL OR p.deleted_at IS NOT NULL)) AS project_deleted,
         (s.kind = 'project' AND (t.id IS NULL OR t.deleted_at IS NOT NULL)) AS team_deleted
    FROM kb_spaces s
    LEFT JOIN projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id
    LEFT JOIN teams t ON t.id = p.team_id AND t.tenant_id = p.tenant_id`;

function toRecord(row: SpaceJoinRow): KbSpaceRecord {
  return {
    id: row.id,
    projectKey: row.project_key,
    projectName: row.project_name,
    descriptor: {
      kind: row.kind,
      tenantId: row.tenant_id,
      projectId: row.project_id,
      projectTeamId: row.project_team_id,
      projectArchived: row.project_status === "archived",
      projectDeleted: row.project_deleted,
      teamDeleted: row.team_deleted,
      ownerUserId: row.owner_user_id,
      orphanedAt: row.orphaned_at,
      deletedAt: row.deleted_at,
    },
  };
}

/**
 * Prisma queries only; every query is tenant scoped.
 *
 * Readers and writers must agree on the same row even on a database without the partial unique
 * indexes (`prisma db push`): every lookup that expects one row per (kind, project_id | owner)
 * orders by (created_at, id) and takes the first, exactly like the ensure* read-back in
 * kb-space-provisioning.ts. The orphan sweeper (ALY-42.22) MUST update by
 * (tenant_id, owner_user_id, kind = 'personal'), never by a single id.
 */
@Injectable()
export class KbSpacesRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Spaces the caller can read, same rules as `readableSpaceIds`, with their descriptors. With
   * `projectTeamIds` (ALY-155 BR-01, D-04) one predicate keeps only the project spaces of those teams
   * on top of the unchanged read ACL; company and personal spaces are untouched and `[]` drops every
   * project space. Without it the statement is the same text and values as before the filter existed.
   */
  async listReadable(principal: KbPrincipal, options: KbListReadableOptions = {}): Promise<KbSpaceRecord[]> {
    const teamFilter =
      options.projectTeamIds === undefined
        ? Prisma.empty
        : Prisma.sql` AND (s.kind <> 'project' OR p.team_id = ANY(${[...options.projectTeamIds]}::text[]))`;
    const rows = await this.prisma.$queryRaw<SpaceJoinRow[]>(Prisma.sql`
      ${SELECT_SPACES}
       WHERE ${readableSpacesWhere(principal)}${teamFilter}
       ORDER BY s.kind::text, p.key NULLS FIRST, s.created_at, s.id`);
    // Dedupe by (kind, project or owner): the oldest row wins, same as findPersonal and ensure*.
    const seen = new Set<string>();
    return rows.filter((row) => {
      const identity = `${row.kind}:${row.project_id ?? row.owner_user_id ?? ""}`;
      if (seen.has(identity)) return false;
      seen.add(identity);
      return true;
    }).map(toRecord);
  }

  /** One space of the tenant by id, whatever its state (the policy decides). */
  async findById(tenantId: string, spaceId: string): Promise<KbSpaceRecord | null> {
    const rows = await this.prisma.$queryRaw<SpaceJoinRow[]>(Prisma.sql`
      ${SELECT_SPACES}
       WHERE s.tenant_id = ${tenantId} AND s.id = ${spaceId}`);
    return rows[0] ? toRecord(rows[0]) : null;
  }

  /** The caller's own personal space if it exists, orphaned or not. */
  async findPersonal(tenantId: string, ownerUserId: string): Promise<KbSpaceRecord | null> {
    const rows = await this.prisma.$queryRaw<SpaceJoinRow[]>(Prisma.sql`
      ${SELECT_SPACES}
       WHERE s.tenant_id = ${tenantId} AND s.kind = 'personal' AND s.owner_user_id = ${ownerUserId}
       ORDER BY s.created_at, s.id LIMIT 1`);
    return rows[0] ? toRecord(rows[0]) : null;
  }
}
