import { Injectable } from "@nestjs/common";
import { ActivityEntityType, ActivityEventType, Prisma, SpecStatus } from "@prisma/client";
import { PrismaService } from "../../database/prisma.service.js";
import { ProjectAccessService, ProjectsDbClient } from "../projects/shared/project-access.service.js";
import {
  ProjectActivityBase,
  ProjectActivityChange,
  ProjectActivityRecorder,
  RecordedActivityBatch,
} from "../projects/shared/project-activity.recorder.js";
import { ProjectEventsPublisher } from "../projects/shared/project-events.publisher.js";
import { ProjectsRequestContext } from "../projects/shared/projects-request-context.js";
import { domainError, notFound } from "../projects/shared/projects-errors.js";
import { PaginatedPage, pageOf } from "../projects/shared/pagination.dto.js";
import { parseListSort, TaskSortField } from "../projects/shared/list-sort.js";
import { SpecsService } from "../specs/specs.service.js";
import { SpecsRepository, SpecWithProject } from "../specs/infrastructure/specs.repository.js";
import { SpecProgressRecalculator, SpecRecalcResult } from "../specs/spec-progress.recalculator.js";
import { canCreateTasks } from "../specs/domain/spec-state-machine.js";
import { resolveTeamFilter } from "../projects/shared/team-filter.js";
import { TaskListFilter, TaskNextFilter, TasksRepository, TaskWithContext } from "./infrastructure/tasks.repository.js";
import { assertTaskEditable } from "./domain/task-state-machine.js";
import { assertValidRefs, classifyRefs, normalizeRefs } from "./domain/task-refs.js";
import { TaskDetailResponse, TaskResponse, toTaskDetailResponse, toTaskResponse } from "./tasks.mappers.js";
import { CreateTaskDto } from "./dto/create-task.dto.js";
import { UpdateTaskDto } from "./dto/update-task.dto.js";
import { TaskFilterDto, TaskNextFilterDto } from "./dto/task-filter.dto.js";

/** Trimmed, unique, non-empty file paths (order kept). */
export function normalizeFiles(files: readonly string[]): string[] {
  return [...new Set(files.map((f) => f.trim()).filter(Boolean))];
}

/** Empty strings clear optional text fields. */
const textOrNull = (value: string | null | undefined): string | null => {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : value;
};

const sameList = (a: readonly string[], b: readonly string[]) => a.join("\u0000") === b.join("\u0000");

/** `GET /tasks/next` result. */
export interface TaskNextResponse {
  task: TaskDetailResponse | null;
  reason?: "no_ready_tasks";
}

/** Post-commit work collected inside a task transaction. */
export interface TaskPostCommit {
  batches: Array<RecordedActivityBatch | null>;
  recalc: SpecRecalcResult;
}

/**
 * Tasks (design §4.5, §7.2): CRUD, list/next. Task keys are `<SPEC-KEY>.<n>` from the spec's atomic
 * counter. Transitions live in TaskTransitionsService, bulk creation in TaskBulkService and
 * dependency links in TaskDependenciesService. Any team member with projects:update can write
 * (D-14); a task has a single assignee (D-30).
 */
@Injectable()
export class TasksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: TasksRepository,
    private readonly specsRepository: SpecsRepository,
    private readonly access: ProjectAccessService,
    private readonly activity: ProjectActivityRecorder,
    private readonly events: ProjectEventsPublisher,
    private readonly specs: SpecsService,
    private readonly progress: SpecProgressRecalculator,
  ) {}

  // ==================== Reads ====================

  async list(ctx: ProjectsRequestContext, query: TaskFilterDto): Promise<PaginatedPage<TaskResponse>> {
    const page = pageOf(query);
    const filter: TaskListFilter = {
      include_done: query.include_done ?? true,
      include_cancelled: query.include_cancelled ?? false,
      statuses: query.status,
      blocked: query.blocked,
      priorities: query.priority,
      sort: parseListSort<TaskSortField>(query.sort),
    };
    if (query.project_id) filter.project_id = (await this.resolveProject(ctx, query.project_id)).id;
    if (query.spec_id) filter.spec_id = (await this.resolveSpec(ctx, query.spec_id)).id;
    if (query.epic_id) filter.epic_id = (await this.resolveEpic(ctx, query.epic_id)).id;
    // BR-04: without a project, spec or epic filter, only the caller's teams (managers included).
    // ALY-154: an explicit team_id narrows (AND with any addressed filter); the header never does.
    const narrowed = resolveTeamFilter(ctx, query.team_id);
    if (narrowed === "empty") return { items: [], total: 0, limit: page.limit, offset: page.offset };
    if (narrowed) filter.team_ids = narrowed;
    else if (!filter.project_id && !filter.spec_id && !filter.epic_id) filter.team_ids = ctx.teamIds;
    if (query.mine) filter.assignee_id = ctx.userId;
    else if (query.assignee_id) filter.assignee_id = query.assignee_id === "me" ? ctx.userId : query.assignee_id.toLowerCase();

    const { items, total } = await this.repository.list(ctx.tenantId, filter, page, query.include_total ?? true);
    return { items: items.map(toTaskResponse), total, limit: page.limit, offset: page.offset };
  }

  async get(ctx: ProjectsRequestContext, idOrKey: string): Promise<TaskDetailResponse> {
    const task = await this.loadForRead(ctx, idOrKey);
    return this.detail(ctx, task.id);
  }

  /** Next ready task: todo, spec approved|in_progress, not blocked; assigned to the filter user or unassigned. */
  async next(ctx: ProjectsRequestContext, query: TaskNextFilterDto): Promise<TaskNextResponse> {
    const projectId = query.project_id ? (await this.resolveProject(ctx, query.project_id)).id : undefined;
    const specId = query.spec_id ? (await this.resolveSpec(ctx, query.spec_id)).id : undefined;
    const assigneeId = query.assignee_id === "me" ? ctx.userId : query.assignee_id?.toLowerCase();
    const filter: TaskNextFilter = { project_id: projectId, spec_id: specId, assignee_id: assigneeId };
    const narrowed = resolveTeamFilter(ctx, query.team_id);
    if (narrowed === "empty") return { task: null, reason: "no_ready_tasks" };
    if (narrowed) filter.team_ids = narrowed;
    else if (!projectId && !specId) filter.team_ids = ctx.teamIds;
    const found = await this.repository.findNext(ctx.tenantId, filter);
    if (!found) return { task: null, reason: "no_ready_tasks" };
    return { task: await this.detail(ctx, found.id) };
  }

  /** TaskDetail (with `refs_detail` from the spec's anchors). */
  async detail(ctx: ProjectsRequestContext, taskId: string, client: ProjectsDbClient | null = null): Promise<TaskDetailResponse> {
    const db = client ?? this.prisma;
    const record = await this.repository.findDetail(db, ctx.tenantId, taskId);
    if (!record) throw notFound("task", taskId);
    const anchors = await this.repository.specAnchors(db, record.spec_id);
    return toTaskDetailResponse(record, anchors);
  }

  /** Tasks (list shape) in the order of `ids`. */
  async summaries(ctx: ProjectsRequestContext, ids: string[]): Promise<TaskResponse[]> {
    const records = await this.repository.findDetails(this.prisma, ctx.tenantId, ids);
    const byId = new Map(records.map((r) => [r.id, r]));
    return ids.flatMap((id) => (byId.has(id) ? [toTaskResponse(byId.get(id)!)] : []));
  }

  async loadOrFail(ctx: ProjectsRequestContext, idOrKey: string, client: ProjectsDbClient | null = null): Promise<TaskWithContext> {
    const task = await this.repository.findByIdOrKey(client ?? this.prisma, ctx.tenantId, idOrKey);
    if (!task) throw notFound("task", idOrKey);
    return task;
  }

  /** BR-03 / D-18: the task, readable by the caller (otherwise TASK_NOT_FOUND with the caller's key). */
  async loadForRead(ctx: ProjectsRequestContext, idOrKey: string): Promise<TaskWithContext> {
    const task = await this.loadOrFail(ctx, idOrKey);
    await this.access.assertCanRead(ctx, task.project, { entity: "task", idOrKey });
    return task;
  }

  /** D-03: projects:update plus membership in the project's team (or manage); archived projects are read-only. */
  async loadForWrite(ctx: ProjectsRequestContext, idOrKey: string): Promise<TaskWithContext> {
    const task = await this.loadOrFail(ctx, idOrKey);
    await this.access.assertCanWrite(ctx, task.project, { entity: "task", idOrKey });
    this.access.assertNotArchived(task.project);
    return task;
  }

  // ==================== Create ====================

  async create(ctx: ProjectsRequestContext, dto: CreateTaskDto): Promise<TaskDetailResponse> {
    const spec = await this.loadSpecForCreate(ctx, dto.spec_id);
    const assigneeId = dto.assignee_id ? dto.assignee_id.toLowerCase() : this.defaultAssigneeId(ctx, spec.project.team_id, dto.assignee_id);
    if (dto.assignee_id) await this.assertTeamMembersOf(spec.project.team_id, [assigneeId!]);
    const dependencies = await this.resolveDependencyTargets(ctx, spec.project_id, dto.depends_on_task_ids ?? [], null);
    const refs = normalizeRefs(dto.refs ?? []);

    const post: TaskPostCommit = { batches: [], recalc: {} };
    const task = await this.prisma.$transaction(async (tx) => {
      // Lock order: epic → spec (the key counter lives on the spec row).
      await this.specsRepository.lockSpecChain(tx, spec.id);
      const current = await this.loadSpecForCreateInTx(ctx, spec.id, tx);
      assertValidRefs(current.key, classifyRefs(refs, await this.repository.specAnchors(tx, current.id)));

      const [key] = await this.repository.allocateTaskKeys(tx, current.id, 1);
      const created = await this.repository.create(tx, {
        tenant_id: ctx.tenantId,
        project_id: current.project_id,
        spec_id: current.id,
        key,
        title: dto.title.trim(),
        priority: dto.priority ?? undefined,
        assignee_id: assigneeId,
        refs,
        files: normalizeFiles(dto.files ?? []),
        verify: textOrNull(dto.verify),
        notes: textOrNull(dto.notes),
        position: dto.position ?? (await this.repository.nextPosition(tx, current.id)),
        created_by: ctx.userId,
      });
      await this.repository.addDependencies(
        tx,
        dependencies.map((d) => ({ task_id: created.id, depends_on_task_id: d.id })),
      );
      post.batches.push(
        await this.activity.recordInTx(tx, this.activityBase(ctx, current.project.team_id, created.id), [
          {
            event_type: ActivityEventType.created,
            metadata: { key, spec_key: current.key, depends_on: dependencies.map((d) => d.key) },
          },
        ]),
      );
      post.recalc = await this.progress.recalcFromTasks(tx, current.id, ctx, { task_key: key, action: "create" });
      return created;
    });

    this.events.publish(ctx, spec.project.team_id, "task.created", {
      id: task.id,
      key: task.key,
      project_id: task.project_id,
      epic_id: spec.epic_id,
      spec_id: spec.id,
    });
    this.publishPostCommit(ctx, spec.project.team_id, post);
    return this.detail(ctx, task.id);
  }

  // ==================== Update ====================

  async update(ctx: ProjectsRequestContext, idOrKey: string, dto: UpdateTaskDto): Promise<TaskDetailResponse> {
    const loaded = await this.loadForWrite(ctx, idOrKey);
    const sent = (Object.keys(dto) as Array<keyof UpdateTaskDto>).filter((k) => dto[k] !== undefined);
    assertTaskEditable(loaded, sent);
    if (sent.length === 0) return this.detail(ctx, loaded.id);
    const assigneeId = dto.assignee_id === undefined ? undefined : dto.assignee_id ? dto.assignee_id.toLowerCase() : null;
    if (assigneeId && assigneeId !== loaded.assignee_id) await this.assertTeamMembersOf(loaded.project.team_id, [assigneeId]);

    let batch: RecordedActivityBatch | null = null;
    const fields = await this.prisma.$transaction(async (tx) => {
      // Lock order: epic → spec → task (refs are validated against the locked spec's anchors).
      await this.specsRepository.lockSpecChain(tx, loaded.spec_id);
      await this.repository.lockTask(tx, loaded.id);
      const current = await this.loadOrFail(ctx, loaded.id, tx);
      assertTaskEditable(current, sent);

      const data: Prisma.TaskUncheckedUpdateInput = {};
      const changes: ProjectActivityChange[] = [];
      const fields: string[] = [];
      const track = (field: string, change?: ProjectActivityChange) => {
        fields.push(field);
        if (change) changes.push(change);
      };

      if (dto.title !== undefined && dto.title.trim() !== current.title) {
        data.title = dto.title.trim();
        track("title", { event_type: ActivityEventType.title_changed, field: "title", old_value: current.title, new_value: data.title });
      }
      if (dto.refs !== undefined) {
        const refs = normalizeRefs(dto.refs);
        if (!sameList(refs, current.refs)) {
          assertValidRefs(current.spec.key, classifyRefs(refs, await this.repository.specAnchors(tx, current.spec_id)));
          data.refs = refs;
          track("refs", {
            event_type: ActivityEventType.refs_changed,
            field: "refs",
            old_value: current.refs.join(", "),
            new_value: refs.join(", "),
          });
        }
      }
      if (dto.files !== undefined) {
        const files = normalizeFiles(dto.files);
        if (!sameList(files, current.files)) {
          data.files = files;
          track("files", {
            event_type: ActivityEventType.files_changed,
            field: "files",
            old_value: current.files.join(", "),
            new_value: files.join(", "),
          });
        }
      }
      for (const field of ["verify", "notes"] as const) {
        if (dto[field] === undefined) continue;
        const value = textOrNull(dto[field]);
        if (value === current[field]) continue;
        data[field] = value;
        track(field, { event_type: ActivityEventType.description_changed, field, old_value: current[field], new_value: value });
      }
      if (dto.priority !== undefined && dto.priority !== current.priority) {
        data.priority = dto.priority;
        track("priority", {
          event_type: ActivityEventType.priority_changed,
          field: "priority",
          old_value: current.priority,
          new_value: dto.priority,
        });
      }
      if (assigneeId !== undefined && assigneeId !== current.assignee_id) {
        data.assignee_id = assigneeId;
        track("assignee_id", {
          event_type: ActivityEventType.assignment_changed,
          field: "assignee_id",
          old_value: current.assignee_id,
          new_value: assigneeId,
        });
      }
      if (dto.position !== undefined && dto.position !== current.position) {
        data.position = dto.position;
        track("position");
      }
      if (dto.branch_name !== undefined) {
        const value = textOrNull(dto.branch_name);
        if (value !== current.branch_name) {
          data.branch_name = value;
          track("branch_name", {
            event_type: value ? ActivityEventType.branch_linked : ActivityEventType.branch_unlinked,
            field: "branch_name",
            old_value: current.branch_name,
            new_value: value,
          });
        }
      }
      if (dto.pr_url !== undefined) {
        const value = textOrNull(dto.pr_url);
        if (value !== current.pr_url) {
          data.pr_url = value;
          track("pr_url", {
            event_type: value ? ActivityEventType.pr_linked : ActivityEventType.pr_unlinked,
            field: "pr_url",
            old_value: current.pr_url,
            new_value: value,
          });
        }
      }

      if (Object.keys(data).length > 0) await this.repository.update(tx, current.id, data);
      batch = await this.activity.recordInTx(tx, this.activityBase(ctx, current.project.team_id, current.id), changes);
      return fields;
    });

    if (fields.length) {
      this.events.publish(ctx, loaded.project.team_id, "task.updated", {
        id: loaded.id,
        key: loaded.key,
        project_id: loaded.project_id,
        epic_id: loaded.spec.epic_id,
        spec_id: loaded.spec_id,
        fields,
      });
    }
    this.events.publishActivity(ctx, loaded.project.team_id, batch);
    return this.detail(ctx, loaded.id);
  }

  // ==================== Shared helpers (bulk, transitions, dependencies) ====================

  /** Spec for task creation: projects:insert plus membership in its team (or manage), project not archived, spec accepts tasks. */
  async loadSpecForCreate(ctx: ProjectsRequestContext, specIdOrKey: string): Promise<SpecWithProject> {
    const spec = await this.specs.loadOrFail(ctx, specIdOrKey);
    await this.access.assertCanCreateIn(ctx, spec.project, { entity: "spec", idOrKey: specIdOrKey });
    this.assertSpecAcceptsTasks(spec);
    return spec;
  }

  /** Re-reads the (already locked) spec inside a transaction and checks it still accepts tasks. */
  async loadSpecForCreateInTx(ctx: ProjectsRequestContext, specId: string, tx: Prisma.TransactionClient): Promise<SpecWithProject> {
    const spec = await this.specs.loadOrFail(ctx, specId, tx);
    this.assertSpecAcceptsTasks(spec);
    return spec;
  }

  /**
   * ALY-184: an MCP-delegated create that OMITS the assignee (undefined, not null) assigns the caller, only when
   * the caller belongs to the project's team (ctx.teamIds, no extra query); otherwise the task stays unassigned
   * and nothing fails. Explicit null and explicit ids are never defaulted; non-MCP sources keep today's behaviour.
   */
  defaultAssigneeId(ctx: ProjectsRequestContext, projectTeamId: string, supplied: string | null | undefined): string | null {
    if (supplied !== undefined || ctx.source !== "mcp" || !ctx.userId) return null;
    return ctx.teamIds.includes(projectTeamId) ? ctx.userId.toLowerCase() : null;
  }

  /** 422 USER_NOT_TEAM_MEMBER unless every user belongs to the team (assignees, D-30). */
  assertTeamMembersOf(teamId: string, userIds: string[]): Promise<void> {
    return this.specs.assertTeamMembers(teamId, userIds);
  }

  /** 409 SPEC_NOT_ACCEPTING_TASKS unless the spec is draft, in_review, approved or in_progress. */
  assertSpecAcceptsTasks(spec: { key: string; status: SpecStatus }): void {
    if (canCreateTasks(spec.status)) return;
    throw domainError(
      "SPEC_NOT_ACCEPTING_TASKS",
      `spec ${spec.key} is ${spec.status}: tasks can only be created while it is draft, in_review, approved or in_progress (reopen it first)`,
      { status: spec.status, allowed_actions: ["reopen"] },
    );
  }

  /**
   * Dependency targets by UUID or key: they must exist in the tenant (404 TASK_NOT_FOUND) and
   * belong to the same project (422 DEPENDENCY_CROSS_PROJECT).
   */
  async resolveDependencyTargets(
    ctx: ProjectsRequestContext,
    projectId: string,
    idsOrKeys: readonly string[],
    /** Key of the dependent task, or null for a task being created. */
    dependentKey: string | null,
  ): Promise<Array<{ id: string; key: string; title: string; status: TaskWithContext["status"] }>> {
    const unique = [...new Set(idsOrKeys.map((v) => v.trim()).filter(Boolean))];
    if (unique.length === 0) return [];
    const found = await this.repository.findManyByIdsOrKeys(this.prisma, ctx.tenantId, unique);
    const byRef = new Map<string, (typeof found)[number]>();
    for (const task of found) {
      byRef.set(task.id.toLowerCase(), task);
      byRef.set(task.key.toUpperCase(), task);
    }
    // One ordered pass (BR-03): a ref in a project the caller cannot read fails exactly like a
    // missing ref at the same position, so the key named in TASK_NOT_FOUND never reveals another team's
    // task. Flag off: the read check is a no-op and missing refs fail first, as before.
    const resolved: (typeof found)[number][] = [];
    for (const ref of unique) {
      const task = byRef.get(ref.toLowerCase()) ?? byRef.get(ref.toUpperCase());
      if (!task) throw notFound("task", ref);
      if (task.project_id !== projectId) {
        await this.access.assertCanReadProjectId(ctx, task.project_id, { entity: "task", idOrKey: ref });
      }
      resolved.push(task);
    }
    const foreign = resolved.find((t) => t.project_id !== projectId);
    if (foreign) {
      throw domainError(
        "DEPENDENCY_CROSS_PROJECT",
        `${dependentKey ? `task ${dependentKey}` : "a new task"} cannot depend on ${foreign.key}: dependencies must stay in the same project`,
        { task_key: dependentKey, depends_on_key: foreign.key },
      );
    }
    return [...new Map(resolved.map((t) => [t.id, t])).values()];
  }

  activityBase(ctx: ProjectsRequestContext, teamId: string, taskId: string): ProjectActivityBase {
    return {
      tenantId: ctx.tenantId,
      teamId,
      userId: ctx.userId,
      entityType: ActivityEntityType.task,
      entityId: taskId,
      source: ctx.source,
    };
  }

  /** Emits `activity-event.created` for the task batches and the spec/epic recalculation events. */
  publishPostCommit(ctx: ProjectsRequestContext, teamId: string, post: TaskPostCommit): void {
    for (const batch of post.batches) this.events.publishActivity(ctx, teamId, batch);
    this.progress.publish(ctx, post.recalc);
  }

  /** List filters (BR-03): an unreadable project, spec or epic behaves exactly like a missing one. */
  private async resolveProject(ctx: ProjectsRequestContext, idOrKey: string) {
    const project = await this.access.loadProjectOrFail(null, ctx.tenantId, idOrKey);
    await this.access.assertCanRead(ctx, project, { entity: "project", idOrKey });
    return project;
  }

  private async resolveSpec(ctx: ProjectsRequestContext, idOrKey: string) {
    const spec = await this.repository.findSpec(this.prisma, ctx.tenantId, idOrKey);
    if (!spec) throw notFound("spec", idOrKey);
    await this.access.assertCanReadProjectId(ctx, spec.project_id, { entity: "spec", idOrKey });
    return spec;
  }

  private async resolveEpic(ctx: ProjectsRequestContext, idOrKey: string) {
    const epic = await this.repository.findEpic(this.prisma, ctx.tenantId, idOrKey);
    if (!epic) throw notFound("epic", idOrKey);
    await this.access.assertCanReadProjectId(ctx, epic.project_id, { entity: "epic", idOrKey });
    return epic;
  }
}
