import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { OPEN_PROJECT } from "../../access/identity/open-team.js";
import { PLAN_FEATURES, type PlanFeatureName } from "./plan-limits.constants.js";

/** PrismaService, or the caller's transaction: a locked count must run on the connection that holds the lock. */
export type PlanDb = Prisma.TransactionClient;

export interface PlanLimitRow {
  limit_value: number | null;
  is_enabled: boolean;
  is_per_member: boolean;
}

/** The longest wait for the plan lock when the caller set none; shorter than the 5 s of a Prisma transaction. */
const DEFAULT_LOCK_TIMEOUT = "3s";

const LIMIT_COLUMNS = { limit_value: true, is_enabled: true, is_per_member: true } as const;

/** WHERE over s = kb_spaces: the space can still be opened by somebody (the space rules of kb/policy/readable-space-ids.ts). */
const openSpace = (tenantId: string) => Prisma.sql`
  s.tenant_id = ${tenantId} AND s.deleted_at IS NULL
  AND (s.kind = 'company'
       OR (s.kind = 'personal' AND s.orphaned_at IS NULL)
       OR (s.kind = 'project' AND s.project_id IN (${liveProjects(tenantId)})))`;

/** Projects that can still be opened: they, and their knowledge base space, close with the team (ALY-361 BR-02). */
const liveProjects = (tenantId: string) => Prisma.sql`
  SELECT p.id FROM projects p JOIN teams t ON t.id = p.team_id AND t.tenant_id = p.tenant_id
   WHERE p.tenant_id = ${tenantId} AND p.deleted_at IS NULL AND t.deleted_at IS NULL`;

/** Teams whose memories and skills somebody can open. Those of a deleted team are closed for everyone (ALY-361 BR-08). */
const openTeams = (tenantId: string) => Prisma.sql`
  SELECT t.id FROM teams t
   WHERE t.tenant_id = ${tenantId} AND t.deleted_at IS NULL`;

const activePeople = (tenantId: string) =>
  Prisma.sql`SELECT u.user_id FROM tenant_users u WHERE u.tenant_id = ${tenantId} AND u.status = 'active'`;

/**
 * The one place that counts what a plan limits (ALY-342 D-06): refusals and the usage answer read the same numbers.
 * Only what somebody can still reach counts (BR-14), and every project file that stays stored. Queries only; every query is scoped to one organization.
 */
@Injectable()
export class PlanUsageRepository {
  findLimit(db: PlanDb, tenantId: string, feature: PlanFeatureName): Promise<PlanLimitRow | null> {
    return db.planFeature.findFirst({
      where: { feature_name: feature, plan: { tenants: { some: { id: tenantId } } } },
      select: LIMIT_COLUMNS,
    });
  }

  findLimits(db: PlanDb, tenantId: string): Promise<Array<PlanLimitRow & { feature_name: string }>> {
    return db.planFeature.findMany({
      where: { plan: { tenants: { some: { id: tenantId } } } },
      select: { feature_name: true, ...LIMIT_COLUMNS },
    });
  }

  /**
   * How many people a paying organization may have (ALY-380 BR-02, BR-03): its paid seats, or the lower number that was asked for and has
   * no answer yet. `null` when its stored statement does not say that it pays: the limit of the plan applies.
   */
  async findSeats(db: PlanDb, tenantId: string): Promise<number | null> {
    const row = await db.organizationEntitlement.findUnique({
      where: { tenant_id: tenantId },
      select: { plan: true, seats: true, pending_seats: true },
    });
    if (row?.plan !== "team" || row.seats === null) return null;
    return Math.min(row.seats, row.pending_seats ?? row.seats);
  }

  /** Until the transaction ends, no other creation counts the same limit of the same organization (or person). */
  async lock(tx: PlanDb, tenantId: string, feature: PlanFeatureName, userId?: string): Promise<void> {
    const [setting] = await tx.$queryRaw<Array<{ isolation: string }>>(Prisma.sql`
      SELECT current_setting('transaction_isolation') AS isolation,
             CASE WHEN current_setting('lock_timeout') = '0' THEN set_config('lock_timeout', ${DEFAULT_LOCK_TIMEOUT}, true) END`);
    // a stricter transaction would count what it saw before the wait, and two creations could take the last place
    if (setting?.isolation !== "read committed") throw new Error("The plan lock needs a READ COMMITTED transaction");
    const key = ["plan-limit", tenantId, feature, ...(userId ? [userId] : [])].join(":");
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}::text, 0))`);
  }

  /** Active and invited people (BR-09). */
  countPeople(db: PlanDb, tenantId: string): Promise<number> {
    return db.tenantUser.count({ where: { tenant_id: tenantId, status: { in: ["active", "invited"] } } });
  }

  /** What is used now; bytes for `storage_mb`. `userId` is the person whose tokens are counted. */
  count(db: PlanDb, feature: PlanFeatureName, tenantId: string, userId?: string): Promise<number> {
    switch (feature) {
      case PLAN_FEATURES.MAX_TEAMS:
        return db.team.count({ where: { tenant_id: tenantId, deleted_at: null } });
      case PLAN_FEATURES.MAX_MEMBERS:
        return this.countPeople(db, tenantId);
      case PLAN_FEATURES.MAX_PROJECTS:
        // not those of a deleted team: nobody can open or archive them (ALY-361 BR-08)
        return db.project.count({ where: { tenant_id: tenantId, status: "active", ...OPEN_PROJECT } });
      case PLAN_FEATURES.MAX_PATS:
        // Prisma drops an undefined filter: without this check the tokens of everybody would be counted.
        if (!userId) throw new Error("The access token limit is per person: userId is required");
        return db.authPat.count({
          where: { tenant_id: tenantId, user_id: userId, OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }] },
        });
      case PLAN_FEATURES.STORAGE_MB:
        return this.sumFileBytes(db, tenantId);
      case PLAN_FEATURES.MAX_MEMORIES:
        return this.countMemories(db, tenantId);
      case PLAN_FEATURES.MAX_SKILLS:
        return this.countSkills(db, tenantId);
      case PLAN_FEATURES.MAX_KB_PAGES:
        return this.countPages(db, tenantId);
    }
  }

  /** Current memories (BR-04): not replaced and not archived. */
  private countMemories(db: PlanDb, tenantId: string): Promise<number> {
    return readNumber(db, Prisma.sql`
      SELECT count(*)::float8 AS n FROM memories m
       WHERE m.tenant_id = ${tenantId} AND m.archived_at IS NULL AND m.invalidated_at IS NULL
         AND ((m.scope = 'team' AND m.team_id IN (${openTeams(tenantId)}))
              OR (m.scope = 'personal' AND m.user_id IN (${activePeople(tenantId)})))`);
  }

  /** Personal skills name no organization: they count wherever their author is active (BR-06). */
  private countSkills(db: PlanDb, tenantId: string): Promise<number> {
    return readNumber(db, Prisma.sql`
      SELECT count(*)::float8 AS n FROM skills k
       WHERE k.is_active
         AND ((k.scope = 'organization' AND k.tenant_id = ${tenantId})
              OR (k.scope = 'team' AND k.tenant_id = ${tenantId} AND k.team_id IN (${openTeams(tenantId)}))
              OR (k.scope = 'personal' AND k.author_id IN (${activePeople(tenantId)})))`);
  }

  private countPages(db: PlanDb, tenantId: string): Promise<number> {
    return readNumber(db, Prisma.sql`
      SELECT count(*)::float8 AS n FROM kb_pages g
       WHERE g.tenant_id = ${tenantId} AND g.deleted_at IS NULL
         AND g.space_id IN (SELECT s.id FROM kb_spaces s WHERE ${openSpace(tenantId)})`);
  }

  /**
   * Project files plus knowledge base files (BR-08). A project file counts once per distinct path (copies share the
   * object) while its project, epic, spec, task or comment is not deleted. A deleted team changes nothing here: its
   * project files stay stored, so they keep counting (ALY-361 D-06). Knowledge base files count from the upload request on, also in the trash.
   */
  private sumFileBytes(db: PlanDb, tenantId: string): Promise<number> {
    return readNumber(db, Prisma.sql`
      WITH live AS MATERIALIZED (SELECT p.id FROM projects p WHERE p.tenant_id = ${tenantId} AND p.deleted_at IS NULL),
      files AS (
        SELECT DISTINCT ON (a.storage_path) a.size_bytes
          FROM attachments a
          LEFT JOIN comments c ON a.entity_type = 'comment' AND c.id = a.entity_id AND c.tenant_id = a.tenant_id
         CROSS JOIN LATERAL (
           SELECT CASE WHEN a.entity_type = 'comment' THEN c.entity_type::text ELSE a.entity_type END AS kind,
                  CASE WHEN a.entity_type = 'comment' THEN c.entity_id ELSE a.entity_id END AS id) target
         WHERE a.tenant_id = ${tenantId}
           AND CASE target.kind
                 WHEN 'project' THEN target.id
                 WHEN 'epic' THEN (SELECT e.project_id FROM epics e WHERE e.id = target.id AND e.tenant_id = a.tenant_id)
                 WHEN 'spec' THEN (SELECT s.project_id FROM specs s WHERE s.id = target.id AND s.tenant_id = a.tenant_id AND s.deleted_at IS NULL)
                 WHEN 'task' THEN (SELECT k.project_id FROM tasks k WHERE k.id = target.id AND k.tenant_id = a.tenant_id)
               END IN (SELECT id FROM live)
         ORDER BY a.storage_path, a.created_at DESC, a.id DESC
      )
      SELECT ((SELECT COALESCE(SUM(f.size_bytes), 0) FROM files f)
            + (SELECT COALESCE(SUM(a.size_bytes), 0)
                 FROM kb_attachments a JOIN kb_pages g ON g.id = a.page_id AND g.tenant_id = a.tenant_id
                WHERE a.tenant_id = ${tenantId}
                  AND g.space_id IN (SELECT s.id FROM kb_spaces s WHERE ${openSpace(tenantId)})))::float8 AS n`);
  }
}

async function readNumber(db: PlanDb, query: Prisma.Sql): Promise<number> {
  const rows = await db.$queryRaw<Array<{ n: number }>>(query);
  return rows[0].n;
}
