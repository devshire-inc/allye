import { Injectable } from "@nestjs/common";
import { ActivityEntityType, ActivityEventType, Prisma, Project, ProjectStatus } from "@prisma/client";
import { PrismaService } from "../../database/prisma.service.js";
import { validationFailed } from "../../common/http/api-error.js";
import { answerPlanBusy, PlanLimitsService } from "../../common/plan-limits/plan-limits.service.js";
import { PLAN_FEATURES } from "../../common/plan-limits/plan-limits.constants.js";
import { ProjectsRepository, EMPTY_PROJECT_STATS, ProjectListFilter } from "./infrastructure/projects.repository.js";
import { ensureProjectSpace, markProjectSpaceReindex } from "../kb/spaces/kb-space-provisioning.js";
import { ProjectAccessService } from "./shared/project-access.service.js";
import { ProjectActivityChange, ProjectActivityRecorder, RecordedActivityBatch } from "./shared/project-activity.recorder.js";
import { ProjectEventsPublisher } from "./shared/project-events.publisher.js";
import { ProjectsRequestContext } from "./shared/projects-request-context.js";
import { domainError, notFound } from "./shared/projects-errors.js";
import { teamSelectionRequired } from "../../access/permissions/team-selection-required.js";
import { isUniqueViolation } from "./shared/prisma-errors.js";
import { PROJECT_KEY_REGEX } from "./shared/id-or-key.js";
import { Paginated, pageOf } from "./shared/pagination.dto.js";
import { CreateProjectDto } from "./dto/create-project.dto.js";
import { UpdateProjectDto } from "./dto/update-project.dto.js";
import { ProjectFilterDto } from "./dto/project-filter.dto.js";
import {
  ProjectResponse,
  ProjectSummaryResponse,
  toProjectResponse,
  toProjectSummaryResponse,
} from "./projects.mappers.js";

@Injectable()
export class ProjectsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: ProjectsRepository,
    private readonly access: ProjectAccessService,
    private readonly activity: ProjectActivityRecorder,
    private readonly events: ProjectEventsPublisher,
    private readonly planLimits: PlanLimitsService,
  ) {}

  async list(ctx: ProjectsRequestContext, filter: ProjectFilterDto): Promise<Paginated<ProjectSummaryResponse>> {
    const page = pageOf(filter);
    const listFilter: ProjectListFilter = { team_id: filter.team_id, status: filter.status, q: filter.q || undefined };
    // BR-04 / AC-07: only the caller's teams, managers included; another team's team_id → empty.
    if (filter.team_id && !ctx.teamIds.includes(filter.team_id)) {
      return { items: [], total: 0, limit: page.limit, offset: page.offset };
    }
    listFilter.team_ids = ctx.teamIds;
    const { items, total } = await this.repository.list(ctx.tenantId, listFilter, page);
    const stats = await this.repository.statsFor(ctx.tenantId, items.map((p) => p.id));
    return {
      items: items.map((p) => toProjectSummaryResponse(p, stats.get(p.id))),
      total,
      limit: page.limit,
      offset: page.offset,
    };
  }

  async get(ctx: ProjectsRequestContext, idOrKey: string): Promise<ProjectResponse> {
    const project = await this.access.loadProjectOrFail(null, ctx.tenantId, idOrKey);
    await this.access.assertCanRead(ctx, project, { entity: "project", idOrKey });
    return this.detail(ctx, project.id);
  }

  async create(ctx: ProjectsRequestContext, dto: CreateProjectDto): Promise<ProjectResponse> {
    const key = dto.key.trim().toUpperCase();
    if (!PROJECT_KEY_REGEX.test(key)) {
      throw validationFailed([
        {
          field: "key",
          constraints: ["matches"],
          messages: [`invalid project key ${key}: use 2-10 uppercase letters or digits, starting with a letter (e.g. ALY)`],
        },
      ]);
    }
    const teamId = await this.resolveTeam(ctx, dto.team_id);
    await this.access.assertCanCreate(ctx, teamId);

    const name = dto.name.trim();
    if (await this.repository.findByKey(ctx.tenantId, key)) throw this.keyTaken(key);
    if (await this.repository.findByName(ctx.tenantId, teamId, name)) throw this.nameTaken(name);

    let batch: RecordedActivityBatch | null = null;
    let created: Project;
    try {
      created = await answerPlanBusy(() => this.prisma.$transaction(async (tx) => {
        // Epic/spec keys with this prefix may already exist in the tenant (legacy work-item keys kept
        // by the Work Items migration, possibly inside another project): start the counter above them.
        const highest = await this.repository.maxEntityKeyNumber(tx, ctx.tenantId, key);
        await this.assertProjectRoom(tx, ctx.tenantId);
        const project = await this.repository.create(tx, {
          tenant_id: ctx.tenantId,
          team_id: teamId,
          name,
          key,
          description: dto.description ?? null,
          created_by: ctx.userId,
          ...(highest > 0 ? { next_key_number: highest + 1 } : {}),
        });
        // ALY-42 AC-01: a project always has its knowledge base space, created in the same transaction.
        if (!(await ensureProjectSpace(tx, { tenantId: ctx.tenantId, projectId: project.id }))) {
          // No domain error code fits (they are all client-facing 4xx/409/422); a plain Error is a 500 and rolls back.
          throw new Error("kb space provisioning failed");
        }
        batch = await this.activity.recordInTx(tx, this.activityBase(ctx, project), [
          { event_type: ActivityEventType.created, metadata: { key } },
        ]);
        return project;
      }));
    } catch (error) {
      if (isUniqueViolation(error, "key")) throw this.keyTaken(key);
      if (isUniqueViolation(error, "name")) throw this.nameTaken(name);
      throw error;
    }

    this.events.publish(ctx, teamId, "project.created", { id: created.id, key, project_id: created.id });
    this.events.publishActivity(ctx, teamId, batch);
    return this.detail(ctx, created.id);
  }

  async update(ctx: ProjectsRequestContext, idOrKey: string, dto: UpdateProjectDto): Promise<ProjectResponse> {
    const project = await this.access.loadProjectOrFail(null, ctx.tenantId, idOrKey);
    await this.access.assertCanWrite(ctx, project, { entity: "project", idOrKey });
    this.access.assertNotArchived(project);

    const data: { name?: string; description?: string | null } = {};
    const changes: ProjectActivityChange[] = [];
    if (dto.name !== undefined && dto.name.trim() !== project.name) {
      const name = dto.name.trim();
      if (await this.repository.findByName(ctx.tenantId, project.team_id, name, project.id)) {
        throw this.nameTaken(name);
      }
      data.name = name;
      changes.push({ event_type: ActivityEventType.title_changed, field: "name", old_value: project.name, new_value: name });
    }
    if (dto.description !== undefined && (dto.description ?? null) !== project.description) {
      data.description = dto.description ?? null;
      changes.push({ event_type: ActivityEventType.description_changed, field: "description" });
    }
    if (changes.length === 0) return this.detail(ctx, project.id);

    let batch: RecordedActivityBatch | null = null;
    try {
      await this.prisma.$transaction(async (tx) => {
        await this.repository.update(tx, project.id, data);
        // ALY-42 AC-56: a rename reindexes every page of the project's space (key is immutable).
        if (data.name !== undefined) {
          await markProjectSpaceReindex(tx, { tenantId: ctx.tenantId, projectId: project.id });
        }
        batch = await this.activity.recordInTx(tx, this.activityBase(ctx, project), changes);
      });
    } catch (error) {
      if (isUniqueViolation(error, "name")) throw this.nameTaken(data.name ?? project.name);
      throw error;
    }

    this.events.publish(ctx, project.team_id, "project.updated", {
      id: project.id,
      key: project.key,
      project_id: project.id,
      fields: Object.keys(data),
    });
    this.events.publishActivity(ctx, project.team_id, batch);
    return this.detail(ctx, project.id);
  }

  archive(ctx: ProjectsRequestContext, idOrKey: string): Promise<ProjectResponse> {
    return this.setStatus(ctx, idOrKey, ProjectStatus.archived);
  }

  unarchive(ctx: ProjectsRequestContext, idOrKey: string): Promise<ProjectResponse> {
    return this.setStatus(ctx, idOrKey, ProjectStatus.active);
  }

  /** Idempotent: already in the requested status → returned unchanged, no event. */
  private async setStatus(ctx: ProjectsRequestContext, idOrKey: string, to: ProjectStatus): Promise<ProjectResponse> {
    const project = await this.access.loadProjectOrFail(null, ctx.tenantId, idOrKey);
    await this.access.assertCanWrite(ctx, project, { entity: "project", idOrKey });
    if (project.status === to) return this.detail(ctx, project.id);

    const action = to === ProjectStatus.archived ? "archive" : "unarchive";
    let batch: RecordedActivityBatch | null = null;
    const write = async (tx: Prisma.TransactionClient) => {
      // ALY-342 BR-03: unarchiving takes a place again; archiving stays allowed over the limit (BR-02).
      if (to === ProjectStatus.active) await this.assertProjectRoom(tx, ctx.tenantId);
      await this.repository.update(tx, project.id, { status: to });
      batch = await this.activity.recordInTx(tx, this.activityBase(ctx, project), [
        {
          event_type: ActivityEventType.status_changed,
          field: "status",
          old_value: project.status,
          new_value: to,
          metadata: { action },
        },
      ]);
    };
    await answerPlanBusy(() => this.prisma.$transaction(write));

    this.events.publish(ctx, project.team_id, to === ProjectStatus.archived ? "project.archived" : "project.unarchived", {
      id: project.id,
      key: project.key,
      project_id: project.id,
      from: project.status,
      to,
      action,
    });
    this.events.publishActivity(ctx, project.team_id, batch);
    return this.detail(ctx, project.id);
  }

  /** Plan limit (ALY-342 BR-12), under the plan lock of the transaction that writes. */
  private assertProjectRoom(tx: Prisma.TransactionClient, tenantId: string): Promise<void> {
    return this.planLimits.assertRoom(tx, { tenantId, feature: PLAN_FEATURES.MAX_PROJECTS });
  }

  private async detail(ctx: ProjectsRequestContext, projectId: string): Promise<ProjectResponse> {
    const project = await this.repository.findDetail(ctx.tenantId, projectId);
    if (!project) throw notFound("project", projectId);
    const stats = await this.repository.statsFor(ctx.tenantId, [project.id]);
    return toProjectResponse(project, stats.get(project.id) ?? EMPTY_PROJECT_STATS);
  }

  /** `team_id` from the body, else the active team; a multi-team caller without one gets 422. */
  private async resolveTeam(ctx: ProjectsRequestContext, requestedTeamId?: string): Promise<string> {
    const teamId = requestedTeamId ?? ctx.teamId ?? (ctx.teamIds.length === 1 ? ctx.teamIds[0] : null);
    if (!teamId) {
      const teams = ctx.teamIds.length ? await this.repository.findTeams(ctx.tenantId, ctx.teamIds) : [];
      const body = teamSelectionRequired(teams, "team_id_or_header");
      throw domainError("TEAM_SELECTION_REQUIRED", body.message, { teams: body.teams, how_to_fix: body.how_to_fix });
    }
    const team = await this.repository.findTeam(ctx.tenantId, teamId);
    if (!team) {
      throw domainError("TEAM_SELECTION_REQUIRED", `team ${teamId} does not exist in this organization`, {
        team_id: teamId,
      });
    }
    return team.id;
  }

  private activityBase(ctx: ProjectsRequestContext, project: Pick<Project, "id" | "team_id">) {
    return {
      tenantId: ctx.tenantId,
      teamId: project.team_id,
      userId: ctx.userId,
      entityType: ActivityEntityType.project,
      entityId: project.id,
      source: ctx.source,
    };
  }

  private keyTaken(key: string) {
    return domainError("PROJECT_KEY_TAKEN", `project key ${key} is already in use`, { key });
  }

  private nameTaken(name: string) {
    return domainError("PROJECT_NAME_TAKEN", `a project named "${name}" already exists in this team`, { name });
  }
}
