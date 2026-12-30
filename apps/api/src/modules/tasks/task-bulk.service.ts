import { Injectable } from "@nestjs/common";
import { randomUUID } from "crypto";
import { ActivityEventType, Prisma, TaskStatus } from "@prisma/client";
import { PrismaService } from "../../database/prisma.service.js";
import { ProjectActivityRecorder } from "../projects/shared/project-activity.recorder.js";
import { ProjectEventsPublisher } from "../projects/shared/project-events.publisher.js";
import { ProjectsRequestContext } from "../projects/shared/projects-request-context.js";
import { SpecsRepository } from "../specs/infrastructure/specs.repository.js";
import { SpecProgressRecalculator } from "../specs/spec-progress.recalculator.js";
import { SpecInsightsService } from "../specs/spec-insights.service.js";
import { SpecCoverage, uncoveredAcKeysOf } from "../specs/domain/spec-coverage.js";
import { specWarnings, SpecWarnings } from "../specs/specs.mappers.js";
import { TasksRepository } from "./infrastructure/tasks.repository.js";
import { assertValidBulk, topoSortBulk } from "./domain/task-graph.js";
import { assertValidRefs, classifyRefs, InvalidRefsItem, normalizeRefs, RefClassification } from "./domain/task-refs.js";
import { normalizeFiles, TaskPostCommit, TasksService } from "./tasks.service.js";
import { TaskResponse } from "./tasks.mappers.js";
import { BulkCreateTasksDto, BulkTaskItemDto } from "./dto/bulk-create-tasks.dto.js";

/** Response of `POST /specs/:id/tasks/bulk` (API plan §6.4). */
export interface BulkCreateTasksResponse {
  created: TaskResponse[];
  existing: TaskResponse[];
  temp_id_map: Record<string, string>;
  coverage: SpecCoverage;
  warnings: SpecWarnings;
}

const BULK_TX_TIMEOUT_MS = 15_000;

const textOrNull = (value: string | null | undefined) => (value && value.trim() !== "" ? value : null);

/**
 * Idempotent bulk creation of up to 50 tasks of one spec (`temp_id` + `depends_on_temp_ids`).
 * Idempotency key: (spec_id, trimmed title) of a NON-cancelled task. Existing items are returned
 * in `existing` unchanged (their fields and dependencies in the payload are ignored) and their
 * temp_id maps to the existing id, so new items can depend on them. A full replay creates nothing
 * and consumes no keys. Refs of new items are validated against the spec's non-deprecated anchors
 * (422 TASK_INVALID_REFS); everything is all-or-nothing.
 *
 * New tasks never have incoming edges from older tasks, so the only possible cycles are between
 * temp_ids (checked by the topological sort).
 */
@Injectable()
export class TaskBulkService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: TasksRepository,
    private readonly specsRepository: SpecsRepository,
    private readonly activity: ProjectActivityRecorder,
    private readonly events: ProjectEventsPublisher,
    private readonly progress: SpecProgressRecalculator,
    private readonly insights: SpecInsightsService,
    private readonly tasks: TasksService,
  ) {}

  async bulkCreate(ctx: ProjectsRequestContext, specIdOrKey: string, dto: BulkCreateTasksDto): Promise<BulkCreateTasksResponse> {
    const items = dto.tasks.map((item) => ({ ...item, title: item.title.trim(), temp_id: item.temp_id.trim() }));
    const spec = await this.tasks.loadSpecForCreate(ctx, specIdOrKey);
    assertValidBulk(items);
    topoSortBulk(items);

    const assignees = [...new Set(items.flatMap((i) => (i.assignee_id ? [i.assignee_id.toLowerCase()] : [])))];
    if (assignees.length) await this.tasks.assertTeamMembersOf(spec.project.team_id, assignees);
    const external = await this.tasks.resolveDependencyTargets(
      ctx,
      spec.project_id,
      items.flatMap((i) => i.depends_on_task_ids ?? []),
      null,
    );
    const externalByRef = new Map<string, string>();
    for (const t of external) {
      externalByRef.set(t.id.toLowerCase(), t.id);
      externalByRef.set(t.key.toUpperCase(), t.id);
    }
    const externalId = (ref: string) => externalByRef.get(ref.trim().toLowerCase()) ?? externalByRef.get(ref.trim().toUpperCase())!;

    const post: TaskPostCommit = { batches: [], recalc: {} };
    const outcome = await this.prisma.$transaction(
      async (tx) => {
        // Lock order: epic → spec (the key counter also serializes concurrent bulks of the spec).
        await this.specsRepository.lockSpecChain(tx, spec.id);
        const current = await this.tasks.loadSpecForCreateInTx(ctx, spec.id, tx);

        const matches = await this.repository.findBySpecAndTitles(tx, ctx.tenantId, current.id, items.map((i) => i.title));
        const existingByTitle = new Map<string, string>();
        for (const m of matches) {
          if (m.status !== TaskStatus.cancelled && !existingByTitle.has(m.title)) existingByTitle.set(m.title, m.id);
        }
        const fresh = items.filter((i) => !existingByTitle.has(i.title));
        this.assertRefs(current.key, fresh, items, await this.repository.specAnchors(tx, current.id));

        const tempIdMap: Record<string, string> = {};
        for (const item of items) tempIdMap[item.temp_id] = existingByTitle.get(item.title) ?? randomUUID();
        if (fresh.length === 0) return { tempIdMap, createdIds: [] as string[], existingIds: items.map((i) => tempIdMap[i.temp_id]) };

        const keys = await this.repository.allocateTaskKeys(tx, current.id, fresh.length);
        const basePosition = await this.repository.nextPosition(tx, current.id);
        const rows: Prisma.TaskCreateManyInput[] = fresh.map((item, i) => this.toRow(ctx, current, current.project.team_id, item, keys[i], basePosition + i, tempIdMap));
        await this.repository.createMany(tx, rows);
        await this.repository.addDependencies(
          tx,
          fresh.flatMap((item) => {
            const targets = [
              ...(item.depends_on_temp_ids ?? []).map((t) => tempIdMap[t]),
              ...(item.depends_on_task_ids ?? []).map(externalId),
            ];
            return [...new Set(targets)].map((dep) => ({ task_id: tempIdMap[item.temp_id], depends_on_task_id: dep }));
          }),
        );
        for (const row of rows) {
          post.batches.push(
            await this.activity.recordInTx(tx, this.tasks.activityBase(ctx, current.project.team_id, row.id!), [
              { event_type: ActivityEventType.created, metadata: { key: row.key, spec_key: current.key, bulk: true } },
            ]),
          );
        }
        post.recalc = await this.progress.recalcFromTasks(tx, current.id, ctx, { action: "bulk-create" });
        const createdIds = rows.map((r) => r.id!);
        const existingIds = [...new Set(items.filter((i) => existingByTitle.has(i.title)).map((i) => tempIdMap[i.temp_id]))];
        return { tempIdMap, createdIds, existingIds };
      },
      { timeout: BULK_TX_TIMEOUT_MS },
    );

    if (outcome.createdIds.length) {
      const keys = await this.repository.taskKeysByIds(this.prisma, outcome.createdIds);
      this.events.publish(ctx, spec.project.team_id, "task.bulk_created", {
        id: spec.id,
        key: spec.key,
        project_id: spec.project_id,
        epic_id: spec.epic_id,
        spec_id: spec.id,
        count: outcome.createdIds.length,
        task_ids: outcome.createdIds,
        task_keys: outcome.createdIds.map((id) => keys.get(id) ?? id),
      });
    }
    this.tasks.publishPostCommit(ctx, spec.project.team_id, post);

    const [created, existing, coverage] = await Promise.all([
      this.tasks.summaries(ctx, outcome.createdIds),
      this.tasks.summaries(ctx, outcome.existingIds),
      this.insights.coverage(ctx, spec.id),
    ]);
    return {
      created,
      existing,
      temp_id_map: outcome.tempIdMap,
      coverage,
      warnings: specWarnings(spec.status, uncoveredAcKeysOf(coverage)),
    };
  }

  /** All-or-nothing ref validation of the new items (details carry the per-item problems). */
  private assertRefs(
    specKey: string,
    fresh: BulkTaskItemDto[],
    items: BulkTaskItemDto[],
    anchors: Array<{ anchor: string; deprecated: boolean }>,
  ): void {
    const total: RefClassification = { valid: [], unknown: [], deprecated: [] };
    const problems: InvalidRefsItem[] = [];
    for (const item of fresh) {
      const c = classifyRefs(item.refs ?? [], anchors);
      total.valid.push(...c.valid);
      total.unknown.push(...c.unknown);
      total.deprecated.push(...c.deprecated);
      if (c.unknown.length || c.deprecated.length) {
        problems.push({ index: items.indexOf(item), temp_id: item.temp_id, unknown: c.unknown, deprecated: c.deprecated });
      }
    }
    const unique = (list: string[]) => [...new Set(list)];
    assertValidRefs(
      specKey,
      { valid: unique(total.valid), unknown: unique(total.unknown), deprecated: unique(total.deprecated) },
      problems,
    );
  }

  private toRow(
    ctx: ProjectsRequestContext,
    spec: { id: string; project_id: string },
    teamId: string,
    item: BulkTaskItemDto,
    key: string,
    defaultPosition: number,
    tempIdMap: Record<string, string>,
  ): Prisma.TaskCreateManyInput {
    return {
      id: tempIdMap[item.temp_id],
      tenant_id: ctx.tenantId,
      project_id: spec.project_id,
      spec_id: spec.id,
      key,
      title: item.title,
      priority: item.priority ?? undefined,
      assignee_id: item.assignee_id ? item.assignee_id.toLowerCase() : this.tasks.defaultAssigneeId(ctx, teamId, item.assignee_id),
      refs: normalizeRefs(item.refs ?? []),
      files: normalizeFiles(item.files ?? []),
      verify: textOrNull(item.verify),
      notes: textOrNull(item.notes),
      position: item.position ?? defaultPosition,
      created_by: ctx.userId,
    };
  }
}
