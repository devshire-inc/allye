import { Prisma } from "@prisma/client";
import { KbPrincipal } from "./kb-policy.types.js";

/** Anything with `$queryRaw`: PrismaService or a transaction client. */
export type KbQueryClient = Pick<Prisma.TransactionClient, "$queryRaw">;

/**
 * Set-based form of kb-policy.ts `canRead` (ALY-42 BR-03). WHERE condition over the aliases
 *   s = kb_spaces, p = projects (LEFT JOIN on project_id and tenant_id), t = teams (LEFT JOIN on p.team_id)
 * Same rules as the pure policy, tenant scoped, every value a bound parameter, nothing cached.
 * Each rule is a clause tagged `-- rule:<name>`; the structural spec pins that every term of the
 * policy and of kb-project-access.adapter.ts has its clause. The real parity matrix against a
 * database (pure policy vs this SQL over every descriptor row) is ALY-42.16's job.
 *
 * A tenant admin has no extra read in a project space or in someone's personal space. An inactive
 * principal reads nothing. An archived project stays readable (no status clause on purpose).
 */
export function readableSpacesWhere(principal: KbPrincipal): Prisma.Sql {
  if (!principal.active) return Prisma.sql`FALSE`;
  const has = (permission: string) => principal.permissions.has(permission);
  const docRead = has("documentation_items:select") || has("documentation_items:manage");
  const projectsManage = has("projects:manage");
  const teamIds = [...principal.teamIds];

  return Prisma.sql`s.tenant_id = ${principal.tenantId} -- rule:tenant
    AND s.deleted_at IS NULL -- rule:space-not-deleted
    AND (
      (
        s.kind = 'personal' -- rule:personal
        AND s.owner_user_id = ${principal.userId} -- rule:owner
        AND s.orphaned_at IS NULL -- rule:not-orphaned
      )
      OR (
        ${docRead}::boolean -- rule:doc-select-or-manage
        AND (
          s.kind = 'company' -- rule:company
          OR (
            s.kind = 'project' -- rule:project
            AND p.id IS NOT NULL AND p.deleted_at IS NULL -- rule:project-live
            AND t.id IS NOT NULL AND t.deleted_at IS NULL -- rule:team-live
            AND (
              ${projectsManage}::boolean -- rule:projects-manage
              OR p.team_id = ANY(${teamIds}::text[]) -- rule:member
            )
          )
        )
      )
    )`;
}

/** Ids of every space the caller can read, in one query. Never cached across requests. */
export async function readableSpaceIds(db: KbQueryClient, principal: KbPrincipal): Promise<string[]> {
  if (!principal.active) return [];
  const rows = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT s.id
      FROM kb_spaces s
      LEFT JOIN projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id
      LEFT JOIN teams t ON t.id = p.team_id AND t.tenant_id = p.tenant_id
     WHERE ${readableSpacesWhere(principal)}`);
  return rows.map((row) => row.id);
}
