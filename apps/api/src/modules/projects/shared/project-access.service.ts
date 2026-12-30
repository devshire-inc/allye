import { Injectable } from "@nestjs/common";
import { ClientModule, ModuleAction, Prisma, Project, ProjectStatus } from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";
import { OPEN_PROJECT } from "../../../access/identity/open-team.js";
import { PermissionsService } from "../../../access/permissions/permissions.service.js";
import { ProjectsRequestContext } from "./projects-request-context.js";
import { domainError, notFound, ProjectsEntityName } from "./projects-errors.js";
import { parseIdOrKey } from "./id-or-key.js";
import { apiError } from "../../../common/http/api-error.js";

/** Prisma client or interactive-transaction client. */
export type ProjectsDbClient = PrismaService | Prisma.TransactionClient;

/** Entity and id/key the caller asked for: a denied non-member gets exactly its "not found" error. */
export type NotFoundTarget = { entity: ProjectsEntityName; idOrKey: string };

/** Comment/activity targets that live inside a project (ALY-15 BR-06). */
export const PROJECT_TARGET_TYPES = ["project", "epic", "spec", "task"] as const;
export type ProjectTargetType = (typeof PROJECT_TARGET_TYPES)[number];

export function isProjectTarget(entityType: string): entityType is ProjectTargetType {
  return (PROJECT_TARGET_TYPES as readonly string[]).includes(entityType);
}

/**
 * Single authorization helper of the Projects module (D-14).
 * There are no owner/author/assignee rules: any member of the project's team with the
 * projects action can act; projects:manage overrides the team rule (D-03). The active team
 * (X-Team-Id) is never consulted.
 */
@Injectable()
export class ProjectAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly permissions: PermissionsService,
  ) {}

  /** Loads an open project (not deleted, in a team that is not deleted) by UUID or key, or throws PROJECT_NOT_FOUND. */
  async loadProjectOrFail(
    client: ProjectsDbClient | null,
    tenantId: string,
    projectIdOrKey: string,
  ): Promise<Project> {
    const db = client ?? this.prisma;
    const project = await db.project.findFirst({
      where: { tenant_id: tenantId, ...OPEN_PROJECT, ...parseIdOrKey(projectIdOrKey) },
    });
    if (!project) throw notFound("project", projectIdOrKey);
    return project;
  }

  /**
   * BR-06: project of a comment/activity target (project, epic, spec or task id) in the caller's
   * tenant, through live rows of open projects only. A missing target throws the target's own 404.
   */
  async resolveTargetProject(
    ctx: Pick<ProjectsRequestContext, "tenantId">,
    entityType: ProjectTargetType,
    entityId: string,
    client?: ProjectsDbClient | null,
  ): Promise<Project> {
    const db = client ?? this.prisma;
    const tenant_id = ctx.tenantId;
    const liveProject = { project: { ...OPEN_PROJECT, tenant_id } };
    const select = { project: true } as const;
    let project: Project | null;
    switch (entityType) {
      case "project":
        project = await db.project.findFirst({ where: { id: entityId, tenant_id, ...OPEN_PROJECT } });
        break;
      case "epic":
        project = (await db.epic.findFirst({ where: { id: entityId, tenant_id, ...liveProject }, select }))?.project ?? null;
        break;
      case "spec":
        project =
          (await db.spec.findFirst({ where: { id: entityId, tenant_id, deleted_at: null, ...liveProject }, select }))
            ?.project ?? null;
        break;
      case "task":
        project = (await db.task.findFirst({ where: { id: entityId, tenant_id, ...liveProject }, select }))?.project ?? null;
        break;
    }
    if (!project) throw notFound(entityType, entityId);
    return project;
  }

  /**
   * BR-03 / D-18: reads need membership in the project's team or projects:manage; otherwise the
   * entity 404, identical to a missing key. RBAC select is enforced by the guard.
   */
  async assertCanRead(
    ctx: ProjectsRequestContext,
    project: Pick<Project, "team_id">,
    notFoundAs: NotFoundTarget,
  ): Promise<void> {
    if (ctx.teamIds.includes(project.team_id)) return;
    if (await this.permissions.hasPermission(ctx.userId, ctx.tenantId, ClientModule.projects, ModuleAction.manage)) return;
    throw notFound(notFoundAs.entity, notFoundAs.idOrKey);
  }

  /**
   * Non-throwing batch twin of assertCanRead for specs (ALY-145 D-06): the ids among `specs` the caller can read
   * now. A spec is readable when it belongs to the caller's tenant, neither it nor its project nor the team is deleted, and its
   * project's team is in `ctx.teamIds` or the caller has projects:manage. Select and manage are answered by one permission query per call whatever the rows (so an empty and
   * a non-empty batch record the same calls); it never queries per row.
   *
   * RBAC first (ALY-145 H1): the spec routes sit behind PermissionsGuard + @RequireRead(PROJECTS), which needs the
   * exact `projects:select` grant (manage does not imply it). A caller without it reads nothing, whatever the
   * team. Both are always asked together, so every outcome records the same calls. TenantSecurityGuard and
   * TeamScopeGuard are request-level only.
   */
  async readableSpecIds(
    ctx: Pick<ProjectsRequestContext, "tenantId" | "userId" | "teamIds">,
    specs: ReadonlyArray<{
      id: string;
      tenant_id: string;
      deleted_at: Date | null;
      project: { team_id: string; deleted_at: Date | null; team: { deleted_at: Date | null } };
    }>,
  ): Promise<Set<string>> {
    // one permission query whatever the rows: select and manage together
    const granted = await this.permissions.grantedActions(
      ctx.userId,
      ctx.tenantId,
      ClientModule.projects,
      [ModuleAction.select, ModuleAction.manage],
    );
    const canSelect = granted.has(ModuleAction.select);
    const canManage = granted.has(ModuleAction.manage);
    const teamIds = Array.isArray(ctx.teamIds) ? ctx.teamIds : [];
    const readable = new Set<string>();
    for (const spec of specs) {
      if (!canSelect) break;
      // same live-row rules as SpecsRepository.findByIdOrKey: tenant, spec not deleted, open project
      if (spec.tenant_id !== ctx.tenantId || spec.deleted_at !== null || spec.project.deleted_at !== null) continue;
      // exactly null: a row that did not read the team is closed, never open
      if (spec.project.team?.deleted_at !== null) continue;
      if (teamIds.includes(spec.project.team_id) || canManage) readable.add(spec.id);
    }
    return readable;
  }

  /**
   * assertCanRead for an entity resolved by a tenant-wide lookup that only carries its `project_id`
   * (list filters, dependency targets): an unreadable target is reported exactly like a missing one.
   */
  async assertCanReadProjectId(ctx: ProjectsRequestContext, projectId: string, notFoundAs: NotFoundTarget): Promise<void> {
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, tenant_id: ctx.tenantId, ...OPEN_PROJECT },
      select: { team_id: true },
    });
    if (!project) throw notFound(notFoundAs.entity, notFoundAs.idOrKey);
    await this.assertCanRead(ctx, project, notFoundAs);
  }

  /**
   * BR-01 / D-03 / D-24: projects:<action> plus membership in the project's team (ctx.teamIds), or
   * projects:manage. Non-member → entity 404; member without the action → 403 MISSING_PERMISSION.
   */
  async assertCanWrite(
    ctx: ProjectsRequestContext,
    project: Pick<Project, "team_id">,
    notFoundAs: NotFoundTarget,
    action: ModuleAction = ModuleAction.update,
  ): Promise<void> {
    await this.permissions.assertTeamMembershipAccess(
      ctx.userId,
      ctx.tenantId,
      ClientModule.projects,
      action,
      project.team_id,
      ctx.teamIds,
      () => notFound(notFoundAs.entity, notFoundAs.idOrKey),
    );
  }

  /**
   * BR-02: projects:insert plus membership in the target team, or projects:manage.
   * Non-member → `notFoundAs` 404 when creating inside an existing entity, otherwise 403 TEAM_NOT_MEMBER.
   */
  async assertCanCreate(ctx: ProjectsRequestContext, teamId: string, notFoundAs?: NotFoundTarget): Promise<void> {
    await this.permissions.assertTeamMembershipAccess(
      ctx.userId,
      ctx.tenantId,
      ClientModule.projects,
      ModuleAction.insert,
      teamId,
      ctx.teamIds,
      () =>
        notFoundAs
          ? notFound(notFoundAs.entity, notFoundAs.idOrKey)
          : apiError("TEAM_NOT_MEMBER", "You are not a member of the target team.", {
              team_id: teamId,
              required: `${ClientModule.projects}:manage`,
            }),
    );
  }

  /**
   * Creation inside an existing project (epic, spec, task): authorization plus the archived check.
   * Authorization first, so a non-member never learns that the project exists or is archived (D-24).
   */
  async assertCanCreateIn(
    ctx: ProjectsRequestContext,
    project: Pick<Project, "team_id" | "key" | "status">,
    notFoundAs: NotFoundTarget,
  ): Promise<void> {
    await this.assertCanCreate(ctx, project.team_id, notFoundAs);
    this.assertNotArchived(project);
  }

  /** Archived projects are read-only until unarchived (409 PROJECT_ARCHIVED). */
  assertNotArchived(project: Pick<Project, "key" | "status">): void {
    if (project.status === ProjectStatus.archived) {
      throw domainError("PROJECT_ARCHIVED", `project ${project.key} is archived; unarchive it first`, {
        key: project.key,
      });
    }
  }
}
