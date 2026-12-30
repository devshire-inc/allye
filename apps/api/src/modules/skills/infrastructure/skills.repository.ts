import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import {
  Prisma,
  SkillScope,
  SkillCategory,
  SkillSourceType,
  SkillRevisionStatus,
} from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";
import {
  CreateSkillDto,
  UpdateSkillDto,
  ForkSkillDto,
} from "../dto/create-skill.dto.js";
import { pendingInviteTo } from "../../users/infrastructure/users.repository.js";
import type { SkillScopeTarget } from "../skill-scope.js";
import type { SkillViewer } from "../governance-authorization.service.js";
import { rejectMarketplace } from "../marketplace-retirement.js";
import type {
  InternalSkillFilters,
  SkillPage,
} from "../dto/skill-filters.dto.js";
import {
  LifecycleTransition,
  SkillLifecycleState,
} from "../dto/lifecycle.dto.js";
import {
  calculateSkillDigest,
  SkillLifecycleRepository,
} from "./skill-lifecycle.repository.js";

export type SkillListOptions = InternalSkillFilters;
export type SkillListItem = Prisma.SkillGetPayload<{
  select: Prisma.SkillSelect;
}>;

/** Minimal immutable package metadata needed by release projections; never package bytes or manifest trees. */
const RELEASE_ARTIFACT_SELECT = {
  revision_id: true,
  package_digest: true,
  origin: true,
  license: true,
  compatibility: true,
  // Distribution gating consumes this immutable validation evidence; package
  // bytes/manifests remain excluded from regular release projections.
  validation_result: true,
} satisfies Prisma.SkillRevisionArtifactSelect;

type DraftDiscardSnapshot = {
  approved_revision_id: string | null;
  is_active: boolean;
  revisions: Array<{ id: string; status: SkillRevisionStatus }>;
  _count: {
    submissions: number;
    distributions: number;
    maintainer_audits: number;
  };
};

/**
 * Raises when `count` more skills do not fit the plan (ALY-342 BR-12). It counts on this transaction, under the plan lock,
 * so it runs after every other lock and before the first write.
 */
export type SkillRoomCheck = (tx: Prisma.TransactionClient, count: number) => Promise<void>;

@Injectable()
export class SkillsRepository {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly lifecycle?: SkillLifecycleRepository,
  ) {}

  private buildSelect(
    includeContent: boolean = false,
    revisionWhere?: Prisma.SkillRevisionWhereInput,
  ): Prisma.SkillSelect {
    return {
      id: true,
      scope: true,
      tenant_id: true,
      team_id: true,
      author_id: true,
      name: true,
      slug: true,
      description: true,
      content: includeContent,
      version: true,
      category: true,
      source_type: true,
      source_repo: true,
      source_path: true,
      source_commit: true,
      source_url: true,
      imported_at: true,
      forked_from_id: true,
      forked_from_revision_id: true,
      install_count: true,
      fork_count: true,
      rating: true,
      rating_count: true,
      supported_agents: true,
      is_active: true,
      created_at: true,
      updated_at: true,
      approved_revision_id: true,
      author: {
        select: {
          id: true,
          name: true,
        },
      },
      team: {
        select: { id: true, name: true },
      },
      tenant: {
        select: { id: true, name: true },
      },
      revisions: {
        ...(revisionWhere ? { where: revisionWhere } : {}),
        orderBy: { revision_number: "desc" },
        take: 1,
      },
      maintainer_grants: {
        where: { revoked_at: null },
        orderBy: { created_at: "asc" },
        select: {
          id: true,
          skill_id: true,
          user_id: true,
          granted_by: true,
          created_at: true,
          revoked_at: true,
          user: { select: { id: true, name: true, email: true } },
        },
      },
      approved_revision: {
        include: { artifact: { select: RELEASE_ARTIFACT_SELECT } },
      },
      forked_from_revision: {
        select: {
          id: true,
          skill_id: true,
          version: true,
          content_digest: true,
          status: true,
          // Only to know whether the source is closed (ALY-361 BR-04); the service never answers it.
          skill: { select: { team: { select: { deleted_at: true } } } },
        },
      },
      forked_from: includeContent
        ? {
            select: {
              id: true,
              scope: true,
              tenant_id: true,
              team_id: true,
              author_id: true,
              name: true,
              author: {
                select: {
                  name: true,
                },
              },
              team: { select: { deleted_at: true } },
            },
          }
        : false,
    };
  }

  async list(
    userId: string,
    tenantId: string | null,
    teamId: string | string[] | null,
    options: SkillListOptions,
  ): Promise<SkillPage<SkillListItem>> {
    if (options.scope === SkillScope.marketplace) rejectMarketplace();
    const requestedOwnerId = options.ownerId ?? options.owner_id;
    const requestedLifecycle = options.lifecycle ?? options.status;
    const authorizedTeamIds = Array.isArray(teamId)
      ? teamId
      : teamId
        ? [teamId]
        : [];
    // ownerId and the explicit team filter both narrow the team branch (AND).
    // An unauthorized team_id leaves no team ids: no team rows, never a 403.
    const visibleTeamIds = authorizedTeamIds.filter(
      (id) =>
        (!requestedOwnerId || requestedOwnerId === id) &&
        (!options.teamId || id.toLowerCase() === options.teamId),
    );
    const teamVisibility = (id: string): Prisma.SkillWhereInput => ({
      scope: SkillScope.team,
      team_id: id,
      // Team IDs are only meaningful inside the authenticated tenant. Keep
      // that boundary in the database predicate instead of trusting an
      // upstream teamIds list to be tenant-scoped forever.
      tenant_id: tenantId,
    });
    const internalVisibility: Prisma.SkillWhereInput[] = [
      ...(!requestedOwnerId || requestedOwnerId === userId
        ? [{ scope: SkillScope.personal, author_id: userId }]
        : []),
      ...visibleTeamIds.map(teamVisibility),
      ...(tenantId && (!requestedOwnerId || requestedOwnerId === tenantId)
        ? [{ scope: SkillScope.organization, tenant_id: tenantId }]
        : []),
    ];
    // This repository is an internal-library query only. Marketplace inputs
    // are rejected at controller/service boundaries before any persistence call.
    const where: Prisma.SkillWhereInput = {
      is_active: true,
      OR: internalVisibility,
    };

    if (options.scope) {
      where.scope = options.scope;
    }

    if (options.officialOnly === false) {
      return this.listWorkspace(
        userId,
        tenantId,
        visibleTeamIds,
        requestedOwnerId,
        options,
        where,
      );
    }

    if (options.category) {
      where.category = options.category;
    }

    const runtimeFilter = options.runtime
      ? { supported_agents: { has: options.runtime } }
      : {};
    const approvedRevisionWhere: Prisma.SkillRevisionWhereInput = {
      status: SkillRevisionStatus.approved,
      ...runtimeFilter,
    };
    where.approved_revision_id = { not: null };
    where.approved_revision = { is: approvedRevisionWhere };
    if (
      requestedLifecycle &&
      requestedLifecycle !== SkillRevisionStatus.approved
    ) {
      // Official reads cannot be weakened by a draft/rejected lifecycle
      // filter. An empty ID set is an explicit, database-level no-match.
      where.id = { in: [] };
    }

    if (options.query) {
      where.AND = [
        {
          OR: [
            { name: { contains: options.query, mode: "insensitive" } },
            { description: { contains: options.query, mode: "insensitive" } },
          ],
        },
      ];
    }

    // Internal results deliberately ignore public ranking selectors. The
    // updated timestamp is only a recency tie-breaker; id makes equal
    // timestamps deterministic without downloads, ratings, or popularity.
    const orderBy: Prisma.SkillOrderByWithRelationInput[] = [
      { updated_at: "desc" },
      { id: "asc" },
    ];
    const [data, total] = await Promise.all([
      this.prisma.skill.findMany({
        where,
        select: this.buildSelect(options.includeContent),
        orderBy,
        take: options.limit,
        skip: options.offset,
      }),
      this.prisma.skill.count({ where }),
    ]);

    return {
      data,
      total: total ?? data.length,
      limit: options.limit,
      offset: options.offset,
    };
  }

  private async listWorkspace(
    userId: string,
    tenantId: string | null,
    visibleTeamIds: string[],
    requestedOwnerId: string | undefined,
    options: SkillListOptions,
    hydrationWhere: Prisma.SkillWhereInput,
  ): Promise<SkillPage<SkillListItem>> {
    const visibility: Prisma.Sql[] = [];
    if (!requestedOwnerId || requestedOwnerId === userId) {
      visibility.push(
        Prisma.sql`(s.scope::text = 'personal' AND s.author_id = ${userId})`,
      );
    }
    if (tenantId) {
      if (visibleTeamIds.length > 0) {
        visibility.push(
          Prisma.sql`(
            s.scope::text = 'team'
            AND s.tenant_id = ${tenantId}
            AND s.team_id IN (${Prisma.join(visibleTeamIds)})
          )`,
        );
      }
      if (!requestedOwnerId || requestedOwnerId === tenantId) {
        visibility.push(
          Prisma.sql`(s.scope::text = 'organization' AND s.tenant_id = ${tenantId})`,
        );
      }
    }

    const predicates: Prisma.Sql[] = [
      Prisma.sql`s.is_active = true`,
      visibility.length > 0
        ? Prisma.sql`(${Prisma.join(visibility, " OR ")})`
        : Prisma.sql`FALSE`,
    ];
    if (options.scope) {
      predicates.push(Prisma.sql`s.scope::text = ${options.scope}`);
    }
    if (options.category) {
      predicates.push(
        Prisma.sql`COALESCE(latest.category::text, s.category::text) = ${options.category}`,
      );
    }
    const requestedLifecycle = options.lifecycle ?? options.status;
    if (requestedLifecycle) {
      predicates.push(
        Prisma.sql`COALESCE(latest.status::text, 'draft') = ${requestedLifecycle}`,
      );
    }
    if (options.runtime) {
      predicates.push(
        Prisma.sql`${options.runtime} = ANY(COALESCE(latest.supported_agents, s.supported_agents))`,
      );
    }
    if (options.query) {
      const pattern = `%${options.query}%`;
      predicates.push(
        Prisma.sql`(
          COALESCE(latest.name, s.name) ILIKE ${pattern}
          OR COALESCE(CASE WHEN latest.skill_id IS NULL THEN s.description ELSE latest.description END, '') ILIKE ${pattern}
        )`,
      );
    }

    const fromLatestWorkspace = Prisma.sql`
      FROM skills s
      LEFT JOIN LATERAL (
        SELECT
          revision.skill_id,
          revision.name,
          revision.description,
          revision.category,
          revision.status,
          revision.supported_agents,
          revision.updated_at
        FROM skill_revisions revision
        WHERE revision.skill_id = s.id
        ORDER BY revision.revision_number DESC
        LIMIT 1
      ) latest ON TRUE
      WHERE ${Prisma.join(predicates, " AND ")}
    `;
    const [pageIds, countRows] = await Promise.all([
      this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT s.id
        ${fromLatestWorkspace}
        ORDER BY COALESCE(latest.updated_at, s.updated_at) DESC, s.id ASC
        LIMIT ${options.limit}
        OFFSET ${options.offset}
      `),
      this.prisma.$queryRaw<Array<{ total: bigint | number }>>(Prisma.sql`
        SELECT COUNT(*) AS total
        ${fromLatestWorkspace}
      `),
    ]);
    const ids = pageIds.map(({ id }) => id);
    const hydrated = ids.length === 0
      ? []
      : await this.prisma.skill.findMany({
          where: { ...hydrationWhere, id: { in: ids } },
          select: this.buildSelect(options.includeContent),
        });
    const hydratedById = new Map(hydrated.map((skill) => [skill.id, skill]));
    const data = ids.flatMap((id) => {
      const skill = hydratedById.get(id);
      return skill ? [skill] : [];
    });
    return {
      data,
      total: Number(countRows[0]?.total ?? 0),
      limit: options.limit,
      offset: options.offset,
    };
  }

  async get(id: string) {
    const skill = await this.prisma.skill.findUnique({
      where: { id },
      select: this.buildSelect(true),
    });
    // buildSelect is the single typed artifact projection for list and detail.
    // It excludes manifest/files/validation payloads and avoids a second detail query.
    return skill;
  }

  /** Compatibility name: maintainer grants are editor grants for this resource. */
  async listMaintainerGrants(skillId: string) {
    return this.prisma.skillMaintainerGrant.findMany({
      where: { skill_id: skillId, revoked_at: null },
      orderBy: [{ created_at: "asc" }, { id: "asc" }],
      select: {
        id: true,
        skill_id: true,
        user_id: true,
        granted_by: true,
        created_at: true,
        revoked_at: true,
        user: { select: { id: true, name: true, email: true } },
      },
    });
  }

  /**
   * Deterministically resolves the active editor grant for one resource/subject.
   * The schema's unique skill/user key prevents duplicate active grants; the
   * explicit order keeps this evaluator safe if legacy data is inconsistent.
   */
  async findActiveEditorGrant(skillId: string, userId: string) {
    return this.prisma.skillMaintainerGrant.findFirst({
      where: { skill_id: skillId, user_id: userId, revoked_at: null },
      orderBy: [{ created_at: "asc" }, { id: "asc" }],
      select: {
        id: true,
        skill_id: true,
        user_id: true,
        granted_by: true,
        created_at: true,
        revoked_at: true,
      },
    });
  }

  async hasActiveEditorGrant(
    skillId: string,
    userId: string,
  ): Promise<boolean> {
    return (await this.findActiveEditorGrant(skillId, userId)) !== null;
  }

  async listMaintainerGrantAudits(skillId: string) {
    return this.prisma.skillMaintainerGrantAudit.findMany({
      where: { skill_id: skillId },
      orderBy: { created_at: "desc" },
    });
  }


  /** Resolve container ownership from the persisted tenant/team records. */
  async isSkillContainerOwner(
    skill: {
      scope: string;
      tenant_id: string | null;
      team_id: string | null;
      author_id?: string;
    },
    actorId: string,
    actorTenantId: string | null,
    activeTeamId: string | null,
  ): Promise<boolean> {
    if (skill.scope === SkillScope.personal) return skill.author_id === actorId;
    if (!skill.tenant_id || actorTenantId !== skill.tenant_id) return false;

    if (skill.scope === SkillScope.organization) {
      const tenant = await this.prisma.tenant.findUnique({
        where: { id: skill.tenant_id },
        select: { user_id: true },
      });
      return tenant?.user_id === actorId;
    }

    if (
      skill.scope === SkillScope.team &&
      skill.team_id &&
      activeTeamId === skill.team_id
    ) {
      const membership = await this.prisma.teamMember.findUnique({
        where: {
          user_id_team_id: { user_id: actorId, team_id: skill.team_id },
        },
        select: { role: true, team: { select: { tenant_id: true } } },
      });
      return (
        membership?.team.tenant_id === skill.tenant_id &&
        membership.role === "owner"
      );
    }

    return false;
  }

  /**
   * Server-side viewer projection for INSTALL re-evaluation (D-15). Reads only
   * persisted membership: an active tenantUser row in the skill's tenant and,
   * for team skills, a teamMember row of that team inside the same tenant.
   * Personal skills need no lookup (only the author can view them).
   */
  async findInstallViewer(
    skill: { scope: string; tenant_id: string | null; team_id: string | null },
    userId: string,
  ): Promise<SkillViewer> {
    const none: SkillViewer = { userId, tenantId: null, teamIds: [] };
    if (skill.scope === SkillScope.personal || !skill.tenant_id) return none;
    if (skill.scope !== SkillScope.organization && skill.scope !== SkillScope.team) return none;

    const tenantMembership = await this.prisma.tenantUser.findFirst({
      where: { tenant_id: skill.tenant_id, user_id: userId, status: "active" },
      select: { id: true },
    });
    if (!tenantMembership) return none;
    if (skill.scope === SkillScope.organization || !skill.team_id) {
      return { userId, tenantId: skill.tenant_id, teamIds: [] };
    }

    const teamMembership = await this.prisma.teamMember.findUnique({
      where: { user_id_team_id: { user_id: userId, team_id: skill.team_id } },
      select: { team: { select: { tenant_id: true } } },
    });
    return {
      userId,
      tenantId: skill.tenant_id,
      teamIds: teamMembership?.team.tenant_id === skill.tenant_id ? [skill.team_id] : [],
    };
  }

  /** Never a person who has not accepted the invite of the organization yet (ALY-332 AC-25). */
  async isMaintainerTargetValid(
    skill: { scope: string; tenant_id: string | null; team_id: string | null },
    userId: string,
  ): Promise<boolean> {
    if (skill.scope === SkillScope.personal) return false;

    if (skill.scope === SkillScope.team) {
      if (!skill.team_id || !skill.tenant_id) return false;
      const membership = await this.prisma.teamMember.findUnique({
        where: { user_id_team_id: { user_id: userId, team_id: skill.team_id } },
        select: { team: { select: { tenant_id: true } } },
      });
      if (membership?.team.tenant_id !== skill.tenant_id) return false;
      return !(await this.prisma.tenantUser.findFirst({
        where: { user_id: userId, ...pendingInviteTo({ id: skill.tenant_id }) },
        select: { id: true },
      }));
    }

    if (skill.scope === SkillScope.organization && skill.tenant_id) {
      const membership = await this.prisma.tenantUser.findFirst({
        where: {
          tenant_id: skill.tenant_id,
          user_id: userId,
          status: "active",
          user: { status: { not: "invited" } },
        },
        select: { id: true },
      });
      return membership !== null;
    }

    return false;
  }

  async grantMaintainer(skillId: string, userId: string, actorId: string) {
    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await this.lockSkillTransition(tx, skillId);
      const activeSkill = await tx.skill.findFirst({
        where: { id: skillId, is_active: true },
        select: { id: true },
      });
      if (!activeSkill) {
        throw new ConflictException(
          "Inactive skills cannot change maintainer grants",
        );
      }
      await this.lockMaintainerTransition(tx, skillId, userId);
      const existing = await tx.skillMaintainerGrant.findUnique({
        where: { skill_id_user_id: { skill_id: skillId, user_id: userId } },
      });

      if (existing?.revoked_at === null) return existing;

      const grant = existing
        ? await tx.skillMaintainerGrant.update({
            where: { id: existing.id },
            data: { granted_by: actorId, revoked_at: null, revoked_by: null },
          })
        : await tx.skillMaintainerGrant.create({
            data: { skill_id: skillId, user_id: userId, granted_by: actorId },
          });

      await tx.skillMaintainerGrantAudit.create({
        data: {
          skill_id: skillId,
          maintainer_user_id: userId,
          actor_user_id: actorId,
          action: "grant",
        },
      });
      return grant;
    });
  }

  async revokeMaintainer(skillId: string, userId: string, actorId: string) {
    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await this.lockSkillTransition(tx, skillId);
      const activeSkill = await tx.skill.findFirst({
        where: { id: skillId, is_active: true },
        select: { id: true },
      });
      if (!activeSkill) {
        throw new ConflictException(
          "Inactive skills cannot change maintainer grants",
        );
      }
      await this.lockMaintainerTransition(tx, skillId, userId);
      const existing = await tx.skillMaintainerGrant.findUnique({
        where: { skill_id_user_id: { skill_id: skillId, user_id: userId } },
      });

      if (!existing || existing.revoked_at !== null) return existing;

      const revoked = await tx.skillMaintainerGrant.update({
        where: { id: existing.id },
        data: { revoked_at: new Date(), revoked_by: actorId },
      });
      await tx.skillMaintainerGrantAudit.create({
        data: {
          skill_id: skillId,
          maintainer_user_id: userId,
          actor_user_id: actorId,
          action: "revoke",
        },
      });
      return revoked;
    });
  }

  private async lockSkillTransition(
    tx: Prisma.TransactionClient,
    skillId: string,
  ): Promise<void> {
    await tx.$queryRaw<Array<{ locked: boolean }>>`
      SELECT true AS locked
      FROM pg_advisory_xact_lock(hashtext(${skillId}))
    `;
  }

  private async lockMaintainerTransition(
    tx: Prisma.TransactionClient,
    skillId: string,
    userId: string,
  ): Promise<void> {
    // Serialize grant/revoke transitions for one skill/subject pair. The
    // unique key prevents duplicate rows; the transaction lock also makes
    // the audit event exactly-once under concurrent callers.
    const lockKey = `${skillId}:${userId}`;
    await tx.$queryRaw<Array<{ locked: boolean }>>`
      SELECT true AS locked
      FROM pg_advisory_xact_lock(hashtext(${lockKey}))
    `;
  }

  async create(
    authorId: string,
    target: SkillScopeTarget,
    dto: CreateSkillDto,
    assertRoom?: SkillRoomCheck,
  ) {
    this.assertWritableOrigin(dto.origin_kind);
    const baseSlug = dto.slug || this.generateSlug(dto.name);
    let slug = await this.generateUniqueSlug(
      baseSlug,
      target.scope,
      target.tenantId,
      target.teamId,
      authorId,
    );
    const baseData = {
      scope: target.scope as SkillScope,
      tenant_id: target.tenantId,
      team_id: target.teamId,
      author_id: authorId,
      name: dto.name,
      description: dto.description,
      content: dto.content,
      category: dto.category as SkillCategory,
      source_type: dto.source_type
        ? (dto.source_type as SkillSourceType)
        : SkillSourceType.custom,
      source_repo: dto.source_repo,
      source_path: dto.source_path,
      source_commit: dto.source_commit,
      source_url: dto.source_url,
      imported_at: dto.source_type ? new Date() : null,
      supported_agents: dto.supported_agents ?? [],
    };

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.prisma.$transaction(async (tx) => {
          await assertRoom?.(tx, 1);
          const created = await tx.skill.create({
            data: { ...baseData, slug },
            select: this.buildSelect(true),
          });
          if (this.lifecycle && tx.skillRevision) {
            await this.lifecycle.createInitialRevision(tx, created, authorId, {
              origin_kind:
                dto.origin_kind ??
                (dto.source_type === "github" ? "github" : "manual"),
              source_repo: dto.source_repo,
              source_path: dto.source_path,
              source_branch: dto.source_branch,
              source_commit: dto.source_commit,
              source_url: dto.source_url,
              imported_at: baseData.imported_at,
              canonical_package: dto.canonical_package,
            });
          }
          return created;
        });
      } catch (error) {
        if (!this.isUniqueViolation(error) || attempt === 2) throw error;
        slug = await this.generateUniqueSlug(
          baseSlug,
          target.scope,
          target.tenantId,
          target.teamId,
          authorId,
        );
      }
    }

    throw new Error("Unable to allocate a unique skill namespace");
  }

  /** Create an import batch in one transaction; callers validate all source data first. */
  async createMany(
    authorId: string,
    target: SkillScopeTarget,
    dtos: CreateSkillDto[],
    assertRoom?: SkillRoomCheck,
  ) {
    dtos.forEach((dto) => this.assertWritableOrigin(dto.origin_kind));
    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await assertRoom?.(tx, dtos.length);
      const created: Prisma.SkillGetPayload<{
        select: ReturnType<SkillsRepository["buildSelect"]>;
      }>[] = [];
      for (const dto of dtos) {
        const baseSlug = dto.slug || this.generateSlug(dto.name);
        const slug = await this.generateUniqueSlug(
          baseSlug,
          target.scope,
          target.tenantId,
          target.teamId,
          authorId,
          tx,
        );
        const baseData = {
          scope: target.scope as SkillScope,
          tenant_id: target.tenantId,
          team_id: target.teamId,
          author_id: authorId,
          name: dto.name,
          description: dto.description,
          content: dto.content,
          category: dto.category as SkillCategory,
          source_type: dto.source_type
            ? (dto.source_type as SkillSourceType)
            : SkillSourceType.custom,
          source_repo: dto.source_repo,
          source_path: dto.source_path,
          source_commit: dto.source_commit,
          source_url: dto.source_url,
          imported_at: dto.source_type ? new Date() : null,
          supported_agents: dto.supported_agents ?? [],
        };
        const skill = await tx.skill.create({
          data: { ...baseData, slug },
          select: this.buildSelect(true),
        });
        if (this.lifecycle && tx.skillRevision) {
          await this.lifecycle.createInitialRevision(tx, skill, authorId, {
            origin_kind:
              dto.origin_kind ??
              (dto.source_type === "github" ? "github" : "manual"),
            source_repo: dto.source_repo,
            source_path: dto.source_path,
            source_branch: dto.source_branch,
            source_commit: dto.source_commit,
            source_url: dto.source_url,
            imported_at: baseData.imported_at,
            canonical_package: dto.canonical_package,
          });
        }
        created.push(skill);
      }
      return created;
    });
  }

  async update(id: string, dto: UpdateSkillDto) {
    this.assertWritableOrigin(dto.origin_kind);
    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await this.lockSkillTransition(tx, id);
      try {
        return await tx.skill.update({
          where: { id, is_active: true },
          data: {
            name: dto.name,
            description: dto.description,
            content: dto.content,
            category: dto.category as SkillCategory | undefined,
            source_type: dto.source_type
              ? (dto.source_type as SkillSourceType)
              : undefined,
            source_repo: dto.source_repo,
            source_path: dto.source_path,
            source_commit: dto.source_commit,
            source_url: dto.source_url,
            imported_at: dto.source_type ? new Date() : undefined,
            supported_agents: dto.supported_agents,
            updated_at: new Date(),
          },
          select: this.buildSelect(true),
        });
      } catch (error) {
        if (this.isRecordNotFound(error)) {
          throw new ConflictException("Skill is no longer active");
        }
        throw error;
      }
    });
  }

  async canDiscardDraft(id: string): Promise<boolean> {
    const snapshot = await this.getDraftDiscardSnapshot(this.prisma, id);
    return this.isDraftDiscardEligible(snapshot);
  }

  async discardDraft(id: string) {
    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await this.lockSkillTransition(tx, id);
      const snapshot = await this.getDraftDiscardSnapshot(tx, id);
      if (!snapshot) throw new NotFoundException("Skill not found");
      if (!this.isDraftDiscardEligible(snapshot)) {
        throw new ConflictException(
          "Skills with approved, submitted, distributed, or grant-audited history are retained",
        );
      }

      const discarded = await tx.skill.updateMany({
        where: { id, is_active: true },
        data: { is_active: false, updated_at: new Date() },
      });
      if (discarded.count !== 1) {
        throw new ConflictException(
          "Draft discard conflicted with another lifecycle operation",
        );
      }
      return { id, is_active: false };
    });
  }

  async trashLibraryItem(
    id: string,
    actorId: string,
    audit: {
      tenantId: string | null;
      scope: "personal" | "team" | "organization";
      ownerId?: string;
      teamId?: string;
      channel?: "api" | "app" | "mcp" | "plugin";
      correlationId?: string;
      requestId?: string;
    },
    timestamp: Date = new Date(),
  ): Promise<{ id: string; is_active: false }> {
    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await this.lockSkillTransition(tx, id);
      const trashed = await tx.skill.updateMany({
        where: { id, is_active: true },
        data: { is_active: false, updated_at: timestamp },
      });
      if (trashed.count !== 1) {
        throw new ConflictException("Skill is no longer active");
      }
      await tx.auditLog.create({
        data: {
          action: "SKILL_TRASH",
          entity: "skill",
          entity_id: id,
          resource: `skills/${id}/trash`,
          old_values: JSON.stringify({ is_active: true }),
          new_values: JSON.stringify({ is_active: false }),
          metadata: JSON.stringify({
            skill_id: id,
            actor_id: actorId,
            action: "trash",
            timestamp: timestamp.toISOString(),
            scope: audit.scope,
            result: "success",
            channel: audit.channel ?? "api",
            correlationId: audit.correlationId ?? `api:skill:${id}`,
            requestId:
              audit.requestId ??
              audit.correlationId ??
              `api:skill:${id}`,
            ...(audit.ownerId ? { ownerId: audit.ownerId } : {}),
            ...(audit.teamId ? { teamId: audit.teamId } : {}),
          }),
          user_id: actorId,
          tenant_id: audit.tenantId,
        },
      });
      return { id, is_active: false } as const;
    });
  }

  async fork(
    sourceId: string,
    authorId: string,
    target: SkillScopeTarget,
    dto: ForkSkillDto,
    assertRoom?: SkillRoomCheck,
  ) {
    const sourceWhere = {
      id: sourceId,
      is_active: true,
      scope: { not: SkillScope.marketplace },
      approved_revision_id: dto.source_release_id,
      approved_revision: {
        is: {
          id: dto.source_release_id,
          status: SkillRevisionStatus.approved,
        },
      },
    } satisfies Prisma.SkillWhereInput;
    const source = await this.prisma.skill.findFirst({
      where: sourceWhere,
      include: {
        approved_revision: {
          include: { artifact: { include: { files: true } } },
        },
      },
    });

    if (!source?.approved_revision) {
      throw new ConflictException(
        "Source release must be the current approved release",
      );
    }
    if (target.scope !== SkillScope.personal) {
      throw new BadRequestException("Only personal forks are supported");
    }

    const sourceRevision = source.approved_revision;
    this.assertSourceReleaseDigest(
      sourceRevision.content,
      sourceRevision.content_digest,
    );
    const name = dto.name || `Copy of ${sourceRevision.name}`;
    const slug = dto.slug || this.generateSlug(name);
    const resolvedTenantId = target.tenantId;
    const resolvedTeamId = target.teamId;
    const targetWhere = {
      scope: target.scope as SkillScope,
      slug,
      tenant_id: resolvedTenantId,
      team_id: resolvedTeamId,
      // Personal namespaces belong to the authenticated author. A personal
      // skill owned by another user must not block this user's fork.
      ...(target.scope === SkillScope.personal ? { author_id: authorId } : {}),
    };

    // Forks are snapshots, not namespace allocators. A collision is surfaced
    // so the caller must choose an explicit, unambiguous key for the target.
    const existing = await this.prisma.skill.findFirst({ where: targetWhere });
    if (existing) {
      throw new ConflictException(
        "A skill with this namespace key already exists in the target scope; choose an explicit slug",
      );
    }

    try {
      return await this.prisma.$transaction(
        async (tx: Prisma.TransactionClient) => {
          // Nobody can change the release or its approval until the copy is stored (ALY-342 D-11). The revision
          // comes first, the order an approval writes in.
          await tx.$queryRaw`SELECT id FROM skill_revisions WHERE id = ${dto.source_release_id} FOR SHARE`;
          await tx.$queryRaw`SELECT id FROM skills WHERE id = ${sourceId} FOR SHARE`;
          // Read again under the locks, so the snapshot cannot point at a different release.
          const currentSource = await tx.skill.findFirst({
            where: sourceWhere,
            include: {
              approved_revision: {
                include: { artifact: { include: { files: true } } },
              },
            },
          });
          if (!currentSource?.approved_revision) {
            throw new ConflictException(
              "Source release must be the current approved release",
            );
          }
          this.assertSourceReleaseDigest(
            currentSource.approved_revision.content,
            currentSource.approved_revision.content_digest,
          );
          if (!this.lifecycle || !tx.skillRevision) {
            throw new BadRequestException("Skill lifecycle is not available");
          }
          const currentRevision = currentSource.approved_revision;
          await assertRoom?.(tx, 1);

          const forkedSkill = await tx.skill.create({
            data: {
              scope: SkillScope.personal,
              tenant_id: null,
              team_id: null,
              author_id: authorId,
              name,
              slug,
              description: currentRevision.description,
              content: currentRevision.content,
              version: currentRevision.version,
              category: dto.category
                ? (dto.category as SkillCategory)
                : currentRevision.category,
              source_type: currentSource.source_type,
              source_repo: currentRevision.source_repo,
              source_path: currentRevision.source_path,
              source_commit: currentRevision.source_commit,
              source_url: currentRevision.source_url,
              imported_at: currentRevision.imported_at,
              supported_agents: currentRevision.supported_agents,
              forked_from_id: sourceId,
              forked_from_revision_id: currentRevision.id,
            },
            select: this.buildSelect(true),
          });

          // A fork starts a new lifecycle. Only a draft is created; approval and
          // publication remain explicit lifecycle operations on the new skill.
          {
            await this.lifecycle.createInitialRevision(
              tx,
              forkedSkill,
              authorId,
              {
                origin_kind: currentRevision.origin_kind,
                source_repo: currentRevision.source_repo,
                source_path: currentRevision.source_path,
                source_branch: currentRevision.source_branch,
                source_commit: currentRevision.source_commit,
                source_url: currentRevision.source_url,
                imported_at: currentRevision.imported_at,
                content_digest: currentRevision.content_digest,
                canonical_package: currentRevision.artifact
                  ? {
                      contractVersion: "1.0",
                      files: currentRevision.artifact.files.map((file) => ({
                        path: file.path,
                        bytes: new Uint8Array(file.content),
                        kind: file.kind as "file" | "symlink" | "binary",
                      })),
                      license: currentRevision.artifact.license ?? undefined,
                      origin:
                        (currentRevision.artifact.origin as Record<
                          string,
                          unknown
                        > | null) ?? undefined,
                      compatibility:
                        (currentRevision.artifact.compatibility as Record<
                          string,
                          unknown
                        > | null) ?? undefined,
                    }
                  : undefined,
              },
            );
          }

          // Deliberately do not update fork_count or any source public counters.
          return forkedSkill;
        },
        // the plan lock needs a fresh count after its wait, which SERIALIZABLE does not give
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
      );
    } catch (error) {
      if (this.isUniqueViolation(error)) {
        throw new ConflictException(
          "A skill with this namespace key already exists in the target scope; choose an explicit slug",
        );
      }
      if (this.isTransactionConflict(error)) {
        throw new ConflictException(
          "Fork could not be completed because the source changed concurrently; retry the request safely",
        );
      }
      throw error;
    }
  }

  private assertSourceReleaseDigest(
    content: string,
    contentDigest: string,
  ): void {
    // Pre-artifact source revisions may be legacy Markdown with a body digest;
    // createInitialRevision canonically snapshots them. Canonical roots never
    // receive that compatibility exception.
    if (
      content.startsWith("---\n") &&
      calculateSkillDigest(content) !== contentDigest
    ) {
      throw new ConflictException(
        "Source release content digest does not match its content",
      );
    }
  }

  /**
   * Archive/revoke is persisted without changing the immutable approved release.
   * The conditional update is the concurrency guard; the audit insert shares the
   * same transaction so no inactive skill can exist without its transition record.
   */
  async transitionLifecycle(
    skillId: string,
    actorId: string,
    state: SkillLifecycleState.ARCHIVED | SkillLifecycleState.REVOKED,
    reason: string,
    tenantId: string | null,
    timestamp: Date = new Date(),
  ): Promise<LifecycleTransition> {
    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const updated = await tx.skill.updateMany({
        where: {
          id: skillId,
          is_active: true,
          approved_revision_id: { not: null },
          approved_revision: { is: { status: SkillRevisionStatus.approved } },
        },
        data: { is_active: false, updated_at: timestamp },
      });
      if (updated.count !== 1) {
        throw new ConflictException(
          "Only published skills can be archived or revoked",
        );
      }

      await tx.auditLog.create({
        data: {
          action:
            state === SkillLifecycleState.ARCHIVED
              ? "SKILL_ARCHIVED"
              : "SKILL_REVOKED",
          entity: "skill",
          entity_id: skillId,
          resource: `skills/${skillId}/lifecycle`,
          old_values: JSON.stringify({ state: SkillLifecycleState.PUBLISHED }),
          new_values: JSON.stringify({ state }),
          metadata: JSON.stringify({
            skill_id: skillId,
            actor_id: actorId,
            resource: `skills/${skillId}`,
            previous_state: SkillLifecycleState.PUBLISHED,
            state,
            reason,
            timestamp: timestamp.toISOString(),
          }),
          user_id: actorId,
          tenant_id: tenantId,
        },
      });

      return {
        skill_id: skillId,
        previous_state:
          SkillLifecycleState.PUBLISHED as SkillLifecycleState.PUBLISHED,
        state,
        actor_id: actorId,
        resource: `skills/${skillId}`,
        reason,
        timestamp,
      };
    });
  }

  async getLifecycleTransition(
    skillId: string,
  ): Promise<LifecycleTransition | null> {
    const event = await this.prisma.auditLog.findFirst({
      where: {
        entity: "skill",
        entity_id: skillId,
        action: { in: ["SKILL_ARCHIVED", "SKILL_REVOKED"] },
      },
      orderBy: { created_at: "desc" },
    });
    if (!event) return null;
    try {
      const metadata = JSON.parse(
        event.metadata,
      ) as Partial<LifecycleTransition>;
      if (
        (metadata.state !== SkillLifecycleState.ARCHIVED &&
          metadata.state !== SkillLifecycleState.REVOKED) ||
        metadata.previous_state !== SkillLifecycleState.PUBLISHED ||
        typeof metadata.actor_id !== "string" ||
        typeof metadata.reason !== "string" ||
        typeof metadata.resource !== "string"
      ) {
        return null;
      }
      return {
        skill_id: skillId,
        previous_state: SkillLifecycleState.PUBLISHED,
        state: metadata.state,
        actor_id: metadata.actor_id,
        resource: metadata.resource,
        reason: metadata.reason,
        timestamp: event.created_at,
      };
    } catch {
      return null;
    }
  }

  async findCandidates(
    slug: string,
    userId: string,
    tenantId: string | null,
    teamIds: string[],
  ) {
    const visibility: Prisma.SkillWhereInput[] = [
      { scope: SkillScope.personal, author_id: userId },
      ...(tenantId
        ? [{ scope: SkillScope.organization, tenant_id: tenantId }]
        : []),
      ...(teamIds.length && tenantId
        ? [
            {
              scope: SkillScope.team,
              tenant_id: tenantId,
              team_id: { in: teamIds },
            },
          ]
        : []),
    ];

    return this.prisma.skill.findMany({
      where: {
        slug,
        is_active: true,
        approved_revision_id: { not: null },
        approved_revision: { is: { status: SkillRevisionStatus.approved } },
        OR: visibility,
      },
      select: this.buildSelect(true),
    });
  }

  /** Candidates for precedence resolution, including a revoked higher scope. */
  async findLifecycleCandidates(
    slug: string,
    userId: string,
    tenantId: string | null,
    teamIds: string[],
  ) {
    const visibility: Prisma.SkillWhereInput[] = [
      { scope: SkillScope.personal, author_id: userId },
      ...(tenantId
        ? [{ scope: SkillScope.organization, tenant_id: tenantId }]
        : []),
      ...(teamIds.length && tenantId
        ? [
            {
              scope: SkillScope.team,
              tenant_id: tenantId,
              team_id: { in: teamIds },
            },
          ]
        : []),
    ];
    return this.prisma.skill.findMany({
      where: {
        slug,
        approved_revision_id: { not: null },
        approved_revision: {
          is: {
            status: {
              in: [
                SkillRevisionStatus.approved,
                SkillRevisionStatus.deprecated,
                SkillRevisionStatus.revoked,
              ],
            },
          },
        },
        OR: visibility,
      },
      select: this.buildSelect(true),
    });
  }

  async rateSkill(skillId: string, userId: string, rating: number) {
    await this.prisma.skillRating.upsert({
      where: {
        skill_id_user_id: {
          skill_id: skillId,
          user_id: userId,
        },
      },
      create: {
        skill_id: skillId,
        user_id: userId,
        rating,
      },
      update: {
        rating,
        updated_at: new Date(),
      },
    });

    const stats = await this.prisma.skillRating.aggregate({
      where: { skill_id: skillId },
      _avg: { rating: true },
      _count: { rating: true },
    });

    return this.prisma.skill.update({
      where: { id: skillId },
      data: {
        rating: stats._avg.rating,
        rating_count: stats._count.rating,
      },
    });
  }

  async getUserRating(skillId: string, userId: string) {
    return this.prisma.skillRating.findUnique({
      where: {
        skill_id_user_id: {
          skill_id: skillId,
          user_id: userId,
        },
      },
    });
  }

  private getDraftDiscardSnapshot(
    client: Pick<Prisma.TransactionClient, "skill"> | PrismaService,
    id: string,
  ): Promise<DraftDiscardSnapshot | null> {
    return client.skill.findUnique({
      where: { id },
      select: {
        is_active: true,
        approved_revision_id: true,
        revisions: {
          orderBy: { revision_number: "asc" },
          select: { id: true, status: true },
        },
        _count: {
          select: {
            submissions: true,
            distributions: true,
            maintainer_audits: true,
          },
        },
      },
    });
  }

  private isDraftDiscardEligible(
    snapshot: DraftDiscardSnapshot | null,
  ): boolean {
    return Boolean(
      snapshot &&
        snapshot.is_active &&
        snapshot.approved_revision_id === null &&
        snapshot.revisions.length > 0 &&
        snapshot.revisions.every(
          (revision) => revision.status === SkillRevisionStatus.draft,
        ) &&
        snapshot._count.submissions === 0 &&
        snapshot._count.distributions === 0 &&
        snapshot._count.maintainer_audits === 0,
    );
  }

  private generateSlug(name: string): string {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 100);
  }

  private async generateUniqueSlug(
    baseSlug: string,
    scope: SkillScopeTarget["scope"],
    tenantId: string | null,
    teamId: string | null,
    authorId: string,
    client: Pick<Prisma.TransactionClient, "skill"> | PrismaService = this
      .prisma,
  ): Promise<string> {
    const ownerFilter = scope === "personal" ? { author_id: authorId } : {};
    const existing = await client.skill.findFirst({
      where: {
        ...ownerFilter,
        scope: scope as SkillScope,
        slug: baseSlug,
        tenant_id: tenantId,
        team_id: teamId,
      },
    });

    if (!existing) {
      return baseSlug;
    }

    const similarSkills = await client.skill.findMany({
      where: {
        ...ownerFilter,
        scope: scope as SkillScope,
        slug: { startsWith: baseSlug },
        tenant_id: tenantId,
        team_id: teamId,
      },
      select: { slug: true },
    });

    const existingSlugs = new Set(similarSkills.map((s) => s.slug));

    let counter = 2;
    let newSlug = `${baseSlug}-${counter}`;
    while (existingSlugs.has(newSlug)) {
      counter++;
      newSlug = `${baseSlug}-${counter}`;
    }

    return newSlug;
  }

  private assertWritableOrigin(origin: string | undefined): void {
    if (origin === "legacy_marketplace") {
      throw new ConflictException("Legacy marketplace provenance is read-only");
    }
  }

  private isUniqueViolation(error: unknown): boolean {
    return (error as { code?: string })?.code === "P2002";
  }

  private isRecordNotFound(error: unknown): boolean {
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "P2025"
    );
  }

  private isTransactionConflict(error: unknown): boolean {
    return (error as { code?: string })?.code === "P2034";
  }
}
