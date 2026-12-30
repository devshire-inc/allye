import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { KB_LIMITS } from "../limits/kb-limits.js";
import { spaceWriteContention, sqlStateOf } from "../pages/tx-retry.js";
import { KbPrincipal } from "../policy/kb-policy.types.js";
import { NOW_UTC } from "../versions/kb-time.js";

/**
 * Space provisioning as plain functions of a Prisma client, so the projects module can call them
 * inside its own transaction without importing a Nest module (no ProjectsModule <-> KbModule cycle).
 *
 * Every ensure is `INSERT ... ON CONFLICT DO NOTHING` followed by a deterministic SELECT of the
 * winner (oldest row, tenant scoped). The conflict target is deliberately NOT spelled out: on a
 * database built by `prisma db push` the partial unique indexes do not exist and an explicit
 * `ON CONFLICT (col) WHERE ...` would raise 42P10; the bare form still uses the partial unique
 * indexes of kb_core wherever they exist. The loser of a race waits for the winner's commit and
 * then reads its row. An existing row is never touched, so an orphaned personal space stays orphaned.
 * Raw inserts supply every NOT NULL column explicitly, tenant_id included (db/migrations
 * 202610111900_kb_core README: Contracts).
 *
 * Notes: (a) the company space is ensured on the read path of listing (SELECT first, INSERT only
 * when missing); (b) an orphaned or soft-deleted personal space yields no usable space forever, by
 * design (BR-15); (c) ProjectsService.create depends on the kb tables (the kb_core pre migration runs
 * before the deploy); (d) ensurePersonalSpace must only be called for an active principal; (e) the
 * orphan sweeper (ALY-42.22) MUST update by (tenant_id, owner_user_id, kind = 'personal'), never by
 * a single id, so a duplicate on a database without the partial indexes is orphaned as well.
 */
export type KbSqlClient = Pick<Prisma.TransactionClient, "$executeRaw" | "$queryRaw">;

export interface KbSpaceRef {
  id: string;
  orphanedAt: Date | null;
}

interface SpaceRow {
  id: string;
  orphaned_at: Date | null;
}

function toRef(rows: SpaceRow[]): KbSpaceRef | null {
  const row = rows[0];
  return row ? { id: row.id, orphanedAt: row.orphaned_at ?? null } : null;
}

/** One company space per tenant. Null when the tenant does not exist. */
export async function ensureCompanySpace(db: KbSqlClient, tenantId: string): Promise<KbSpaceRef | null> {
  const read = () =>
    db.$queryRaw<SpaceRow[]>(Prisma.sql`
      SELECT id, orphaned_at FROM "kb_spaces"
       WHERE tenant_id = ${tenantId} AND kind = 'company'
       ORDER BY created_at, id LIMIT 1`);
  const existing = toRef(await read());
  if (existing) return existing;
  await db.$executeRaw(Prisma.sql`
    INSERT INTO "kb_spaces" ("id", "tenant_id", "kind", "created_at", "updated_at")
    SELECT ${randomUUID()}, t.id, 'company'::"KbSpaceKind", now(), now()
      FROM tenants t
     WHERE t.id = ${tenantId}
    ON CONFLICT DO NOTHING`);
  return toRef(await read());
}

/**
 * One project space per live project. `tenant_id` comes from the project row, so a wrong tenant can
 * never squat the project's only space. Null when the project is not live in that tenant.
 */
export async function ensureProjectSpace(
  db: KbSqlClient,
  input: { tenantId: string; projectId: string },
): Promise<KbSpaceRef | null> {
  await db.$executeRaw(Prisma.sql`
    INSERT INTO "kb_spaces" ("id", "tenant_id", "kind", "project_id", "created_at", "updated_at")
    SELECT ${randomUUID()}, p.tenant_id, 'project'::"KbSpaceKind", p.id, now(), now()
      FROM projects p
     WHERE p.id = ${input.projectId} AND p.tenant_id = ${input.tenantId} AND p.deleted_at IS NULL
    ON CONFLICT DO NOTHING`);
  return toRef(
    await db.$queryRaw<SpaceRow[]>(Prisma.sql`
      SELECT id, orphaned_at FROM "kb_spaces"
       WHERE tenant_id = ${input.tenantId} AND project_id = ${input.projectId} AND kind = 'project'
       ORDER BY created_at, id LIMIT 1`),
  );
}

/**
 * Rollout gap: projects created by the OLD build after the post backfill have no space. One
 * set-based, tenant-scoped INSERT ... SELECT over the projects the caller can read (live project and
 * team, membership of the project's team or projects:manage) that still lack a space.
 */
export async function ensureReadableProjectSpaces(
  db: Pick<Prisma.TransactionClient, "$executeRaw">,
  principal: KbPrincipal,
): Promise<number> {
  if (!principal.active) return 0;
  // Without documentation_items:select or manage the caller cannot read any project space anyway.
  if (!principal.permissions.has("documentation_items:select") && !principal.permissions.has("documentation_items:manage")) {
    return 0;
  }
  const manager = principal.permissions.has("projects:manage");
  const teamIds = [...principal.teamIds];
  return db.$executeRaw(Prisma.sql`
    INSERT INTO "kb_spaces" ("id", "tenant_id", "kind", "project_id", "created_at", "updated_at")
    SELECT gen_random_uuid()::text, p.tenant_id, 'project'::"KbSpaceKind", p.id, now(), now()
      FROM projects p
      JOIN teams t ON t.id = p.team_id AND t.tenant_id = p.tenant_id AND t.deleted_at IS NULL
     WHERE p.tenant_id = ${principal.tenantId}
       AND p.deleted_at IS NULL
       AND (${manager}::boolean OR p.team_id = ANY(${teamIds}::text[]))
       AND NOT EXISTS (SELECT 1 FROM "kb_spaces" s WHERE s.project_id = p.id AND s.kind = 'project')
     ORDER BY p.id
    ON CONFLICT DO NOTHING`);
}

/**
 * The caller's personal space, created on the first write that addresses `~me` (D-07). An existing
 * orphaned space is returned as it is (`orphanedAt` set): it is never recreated or un-orphaned.
 */
export async function ensurePersonalSpace(
  db: KbSqlClient,
  input: { tenantId: string; ownerUserId: string },
): Promise<KbSpaceRef | null> {
  await db.$executeRaw(Prisma.sql`
    INSERT INTO "kb_spaces" ("id", "tenant_id", "kind", "owner_user_id", "created_at", "updated_at")
    SELECT ${randomUUID()}, t.id, 'personal'::"KbSpaceKind", ${input.ownerUserId}, now(), now()
      FROM tenants t
     WHERE t.id = ${input.tenantId}
    ON CONFLICT DO NOTHING`);
  return toRef(
    await db.$queryRaw<SpaceRow[]>(Prisma.sql`
      SELECT id, orphaned_at FROM "kb_spaces"
       WHERE tenant_id = ${input.tenantId} AND owner_user_id = ${input.ownerUserId} AND kind = 'personal'
       ORDER BY created_at, id LIMIT 1`),
  );
}

/**
 * AC-56: a project rename marks every live page of its space for reindexing (set-based, same
 * transaction as the rename); trashed pages are re-marked when they are restored (AC-23).
 *
 * LOCK ORDER: the set-based UPDATE touches every page row of the space, so it takes the
 * space-tree advisory lock (same key as `KbPagesRepository.lockSpaceTree`) BEFORE the first page
 * row, like every other tree writer (space, then page). Without it a concurrent move or rebalance
 * could deadlock against the bulk update. `lock_timeout` is bounded first (the other kb writers'
 * value, transaction-local): a busy space aborts the whole rename with the content-free 429
 * `space_write_contention` and nothing is committed (documented, retryable). The bound applies to
 * the rest of the rename transaction.
 */
export async function markProjectSpaceReindex(
  db: Pick<Prisma.TransactionClient, "$executeRaw" | "$queryRaw">,
  input: { tenantId: string; projectId: string },
): Promise<number> {
  try {
    const spaces = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT id FROM kb_spaces
       WHERE tenant_id = ${input.tenantId} AND project_id = ${input.projectId} AND kind = 'project'
       ORDER BY id`);
    if (spaces.length === 0) return 0;
    await db.$executeRaw(Prisma.sql`SELECT set_config('lock_timeout', ${KB_LIMITS.lockTimeout}, true)`);
    for (const space of spaces) {
      await db.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${space.id}, 0))`);
    }
    return await db.$executeRaw(Prisma.sql`
      UPDATE kb_pages
         SET index_dirty_at = ${NOW_UTC}, index_attempts = 0
       WHERE tenant_id = ${input.tenantId}
         AND deleted_at IS NULL
         AND space_id IN (
           SELECT id FROM kb_spaces
            WHERE tenant_id = ${input.tenantId} AND project_id = ${input.projectId} AND kind = 'project')`);
  } catch (error) {
    const state = sqlStateOf(error);
    if (state === "55P03" || state === "40P01") throw spaceWriteContention();
    throw error;
  }
}
