import { Injectable } from "@nestjs/common";
import { ActivityEntityType, ActivityEventType, Epic, EpicStatus, Prisma, SpecStatus } from "@prisma/client";
import { PrismaService } from "../../database/prisma.service.js";
import { EpicsRepository, epicProjectSelect } from "./infrastructure/epics.repository.js";
import { allowedEpicActions, computeEpicProgress, deriveEpicStatus, EpicAction } from "./domain/epic-status.js";
import { EpicResponse, toEpicResponse } from "./epics.mappers.js";
import { TeamLabel } from "../projects/projects.mappers.js";
import { CreateEpicDto } from "./dto/create-epic.dto.js";
import { UpdateEpicDto } from "./dto/update-epic.dto.js";
import { EpicFilterDto } from "./dto/epic-filter.dto.js";
import { EpicReasonDto } from "./dto/epic-reason.dto.js";
import { ProjectAccessService } from "../projects/shared/project-access.service.js";
import {
  ProjectActivityChange,
  ProjectActivityRecorder,
  RecordedActivityBatch,
} from "../projects/shared/project-activity.recorder.js";
import { ProjectEventsPublisher } from "../projects/shared/project-events.publisher.js";
import { ProjectsRequestContext } from "../projects/shared/projects-request-context.js";
import { invalidTransition, notFound } from "../projects/shared/projects-errors.js";
import { allocateProjectKeys } from "../projects/shared/key-allocator.js";
import { Paginated, pageOf } from "../projects/shared/pagination.dto.js";

type EpicProject = Prisma.ProjectGetPayload<{ select: typeof epicProjectSelect }>;
type EpicWithProject = Epic & { project: EpicProject };

export interface EpicSpecSummary {
  id: string;
  key: string;
  title: string;
  status: SpecStatus;
  type: string;
  priority: string;
  owner: { id: string; name: string };
}

export interface EpicDetailResponse extends EpicResponse {
  specs: EpicSpecSummary[];
}

export interface EpicCancelResponse {
  epic: EpicResponse;
  warnings: { open_specs: { key: string; title: string; status: SpecStatus }[] };
}

/** Epics: light containers whose status is calculated from their specs (design §7.3). */
@Injectable()
export class EpicsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: EpicsRepository,
    private readonly access: ProjectAccessService,
    private readonly activity: ProjectActivityRecorder,
    private readonly events: ProjectEventsPublisher,
  ) {}

  async list(ctx: ProjectsRequestContext, filter: EpicFilterDto): Promise<Paginated<EpicResponse>> {
    const project = await this.access.loadProjectOrFail(null, ctx.tenantId, filter.project_id);
    await this.access.assertCanRead(ctx, project, { entity: "project", idOrKey: filter.project_id });
    const page = pageOf(filter);
    const { items, total } = await this.repository.list(ctx.tenantId, project.id, filter.status, page);
    const statuses = await this.repository.specStatusesByEpic(this.prisma, ctx.tenantId, items.map((e) => e.id));
    return {
      items: items.map((epic) => toEpicResponse(epic, computeEpicProgress(statuses.get(epic.id) ?? []), epic.project.team)),
      total,
      limit: page.limit,
      offset: page.offset,
    };
  }

  async get(ctx: ProjectsRequestContext, idOrKey: string): Promise<EpicDetailResponse> {
    const epic = await this.loadOrFail(ctx, idOrKey);
    await this.access.assertCanRead(ctx, epic.project, { entity: "epic", idOrKey });
    const specs = await this.repository.specsOfEpic(ctx.tenantId, epic.id);
    return {
      ...toEpicResponse(epic, computeEpicProgress(specs.map((s) => s.status)), epic.project.team),
      specs,
    };
  }

  async create(ctx: ProjectsRequestContext, dto: CreateEpicDto): Promise<EpicResponse> {
    const project = await this.access.loadProjectOrFail(null, ctx.tenantId, dto.project_id);
    await this.access.assertCanCreateIn(ctx, project, { entity: "project", idOrKey: dto.project_id });

    let batch: RecordedActivityBatch | null = null;
    const epic = await this.prisma.$transaction(async (tx) => {
      const [key] = await allocateProjectKeys(tx, project.id, 1);
      const created = await this.repository.create(tx, {
        tenant_id: ctx.tenantId,
        project_id: project.id,
        key,
        title: dto.title.trim(),
        description: dto.description ?? null,
        position: dto.position ?? 0,
        created_by: ctx.userId,
      });
      batch = await this.activity.recordInTx(tx, this.activityBase(ctx, project.team_id, created.id), [
        { event_type: ActivityEventType.created, metadata: { key } },
      ]);
      return created;
    });

    this.events.publish(ctx, project.team_id, "epic.created", { id: epic.id, key: epic.key, project_id: project.id });
    this.events.publishActivity(ctx, project.team_id, batch);
    return toEpicResponse(epic, computeEpicProgress([]), epic.project.team);
  }

  async update(ctx: ProjectsRequestContext, idOrKey: string, dto: UpdateEpicDto): Promise<EpicResponse> {
    const epic = await this.loadOrFail(ctx, idOrKey);
    await this.access.assertCanWrite(ctx, epic.project, { entity: "epic", idOrKey });
    this.access.assertNotArchived(epic.project);

    const data: Prisma.EpicUncheckedUpdateInput = {};
    const changes: ProjectActivityChange[] = [];
    if (dto.title !== undefined && dto.title.trim() !== epic.title) {
      data.title = dto.title.trim();
      changes.push({ event_type: ActivityEventType.title_changed, field: "title", old_value: epic.title, new_value: data.title });
    }
    if (dto.description !== undefined && (dto.description ?? null) !== epic.description) {
      data.description = dto.description ?? null;
      changes.push({ event_type: ActivityEventType.description_changed, field: "description" });
    }
    if (dto.position !== undefined && dto.position !== epic.position) data.position = dto.position;
    if (Object.keys(data).length === 0) return this.withProgress(ctx, epic, epic.project.team);

    let batch: RecordedActivityBatch | null = null;
    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await this.repository.update(tx, epic.id, data);
      batch = await this.activity.recordInTx(tx, this.activityBase(ctx, epic.project.team_id, epic.id), changes);
      return result;
    });

    this.events.publish(ctx, epic.project.team_id, "epic.updated", {
      id: epic.id,
      key: epic.key,
      project_id: epic.project_id,
      fields: Object.keys(data),
    });
    this.events.publishActivity(ctx, epic.project.team_id, batch);
    return this.withProgress(ctx, updated, epic.project.team);
  }

  /** planned|in_progress → cancelled. Specs are NOT cancelled; open ones come back as a warning. */
  async cancel(ctx: ProjectsRequestContext, idOrKey: string, dto: EpicReasonDto): Promise<EpicCancelResponse> {
    const epic = await this.loadOrFail(ctx, idOrKey);
    await this.access.assertCanWrite(ctx, epic.project, { entity: "epic", idOrKey });
    this.access.assertNotArchived(epic.project);

    const result = await this.prisma.$transaction(async (tx) => {
      await this.repository.lock(tx, epic.id);
      const current = await this.lockedOrFail(tx, ctx, epic);
      this.assertAction(current, "cancel");
      const updated = await this.repository.update(tx, epic.id, {
        status: EpicStatus.cancelled,
        cancelled_at: new Date(),
      });
      const batch = await this.activity.recordInTx(tx, this.activityBase(ctx, epic.project.team_id, epic.id), [
        this.statusChange(current.status, EpicStatus.cancelled, "cancel", dto.reason),
      ]);
      const openSpecs = await this.repository.openSpecsOfEpic(tx, ctx.tenantId, epic.id);
      return { from: current.status, updated, batch, openSpecs };
    });

    this.publishStatusChanged(ctx, epic, result.from, EpicStatus.cancelled, "cancel");
    this.events.publishActivity(ctx, epic.project.team_id, result.batch);
    return {
      epic: await this.withProgress(ctx, result.updated, epic.project.team),
      warnings: { open_specs: result.openSpecs },
    };
  }

  /** D-18: only from cancelled; the status goes back to the value calculated from the specs. */
  async reopen(ctx: ProjectsRequestContext, idOrKey: string, dto: EpicReasonDto): Promise<EpicResponse> {
    const epic = await this.loadOrFail(ctx, idOrKey);
    await this.access.assertCanWrite(ctx, epic.project, { entity: "epic", idOrKey });
    this.access.assertNotArchived(epic.project);

    const result = await this.prisma.$transaction(async (tx) => {
      await this.repository.lock(tx, epic.id);
      const current = await this.lockedOrFail(tx, ctx, epic);
      this.assertAction(current, "reopen");
      const statuses = (await this.repository.specStatusesByEpic(tx, ctx.tenantId, [epic.id])).get(epic.id) ?? [];
      const to = deriveEpicStatus(statuses);
      const updated = await this.repository.update(tx, epic.id, { status: to, cancelled_at: null });
      const batch = await this.activity.recordInTx(tx, this.activityBase(ctx, epic.project.team_id, epic.id), [
        this.statusChange(current.status, to, "reopen", dto.reason),
      ]);
      return { from: current.status, to, updated, batch, statuses };
    });

    this.publishStatusChanged(ctx, epic, result.from, result.to, "reopen");
    this.events.publishActivity(ctx, epic.project.team_id, result.batch);
    return toEpicResponse(result.updated, computeEpicProgress(result.statuses), epic.project.team);
  }

  private async loadOrFail(ctx: ProjectsRequestContext, idOrKey: string): Promise<EpicWithProject> {
    const epic = await this.repository.findByIdOrKey(ctx.tenantId, idOrKey);
    if (!epic) throw notFound("epic", idOrKey);
    return epic;
  }

  private async lockedOrFail(tx: Prisma.TransactionClient, ctx: ProjectsRequestContext, epic: Epic): Promise<Epic> {
    const current = await this.repository.findById(tx, ctx.tenantId, epic.id);
    if (!current) throw notFound("epic", epic.key);
    return current;
  }

  private assertAction(epic: Epic, action: EpicAction): void {
    const allowed = allowedEpicActions(epic.status);
    if (!allowed.includes(action)) throw invalidTransition("epic", epic.key, epic.status, action, allowed);
  }

  private async withProgress(ctx: ProjectsRequestContext, epic: Epic, team: TeamLabel): Promise<EpicResponse> {
    const statuses = await this.repository.specStatusesByEpic(this.prisma, ctx.tenantId, [epic.id]);
    return toEpicResponse(epic, computeEpicProgress(statuses.get(epic.id) ?? []), team);
  }

  private statusChange(from: EpicStatus, to: EpicStatus, action: EpicAction, reason?: string): ProjectActivityChange {
    return {
      event_type: ActivityEventType.status_changed,
      field: "status",
      old_value: from,
      new_value: to,
      metadata: { action, ...(reason ? { reason } : {}) },
    };
  }

  private publishStatusChanged(
    ctx: ProjectsRequestContext,
    epic: EpicWithProject,
    from: EpicStatus,
    to: EpicStatus,
    action: EpicAction,
  ): void {
    this.events.publish(ctx, epic.project.team_id, "epic.status_changed", {
      id: epic.id,
      key: epic.key,
      project_id: epic.project_id,
      epic_id: epic.id,
      from,
      to,
      action,
      automatic: false,
    });
  }

  private activityBase(ctx: ProjectsRequestContext, teamId: string, epicId: string) {
    return {
      tenantId: ctx.tenantId,
      teamId,
      userId: ctx.userId,
      entityType: ActivityEntityType.epic,
      entityId: epicId,
      source: ctx.source,
    };
  }
}
