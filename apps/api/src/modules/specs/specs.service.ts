import { Injectable } from "@nestjs/common";
import { ActivityEntityType, ActivityEventType, EpicStatus, Prisma, ProjectApp, SpecStatus, SpecType } from "@prisma/client";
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
import { domainError, notFound, ProjectsDomainError } from "../projects/shared/projects-errors.js";
import { allocateProjectKeys } from "../projects/shared/key-allocator.js";
import { isUuid } from "../projects/shared/id-or-key.js";
import { PaginatedPage, pageOf } from "../projects/shared/pagination.dto.js";
import { parseListSort, SpecSortField } from "../projects/shared/list-sort.js";
import { EpicRecalcResult, EpicStatusRecalculator } from "../epics/epic-status.recalculator.js";
import { LoggerService } from "../../common/logging/logger.service.js";
import { resolveTeamFilter } from "../projects/shared/team-filter.js";
import { SpecDetailRecord, SpecListFilter, SpecsRepository, SpecWithProject } from "./infrastructure/specs.repository.js";
import { computeCoverage, uncoveredAcKeysOf } from "./domain/spec-coverage.js";
import { parseSpecAnchors, ParsedSpecAnchors, syncAnchors } from "./domain/spec-anchor-parser.js";
import { assertSpecEditable, resolveEditEffect } from "./domain/spec-state-machine.js";
import { SpecInsightsService } from "./spec-insights.service.js";
import { SpecDetailResponse, SpecSummaryResponse, toSpecDetailResponse, toSpecSummaryResponse } from "./specs.mappers.js";
import { CreateSpecDto } from "./dto/create-spec.dto.js";
import { UpdateSpecDto } from "./dto/update-spec.dto.js";
import { SpecFilterDto } from "./dto/spec-filter.dto.js";
import { ValidateSpecDto } from "./dto/validate-spec.dto.js";
import { buildSpecValidationReport, SpecValidationError, SpecValidationReport } from "./domain/spec-validation.js";

/** Normalizes line endings so versions, anchors and diffs are stable. */
export function normalizeSpecContent(content: string): string {
  return content.replace(/\r\n?/g, "\n");
}

/** Normalized tag list (trimmed, non-empty, unique, order kept). */
function normalizeTags(tags: string[]): string[] {
  return [...new Set(tags.map((t) => t.trim()).filter(Boolean))];
}

/** D-06: create-time blockers reported by `validate` instead of thrown (existence keeps its 404). */
const REPORTED_CREATE_CODES = new Set<string>(["PROJECT_ARCHIVED", "EPIC_CANCELLED", "PROJECT_APP_ARCHIVED"]);

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && [...a].sort().join("\u0000") === [...b].sort().join("\u0000");

/**
 * BR-03: explicit interactive-transaction limits for spec create/update. 15s leaves headroom for
 * lock waits on busy epics (lockEpics/lockSpec) while the batched anchor work stays far below it;
 * maxWait bounds waiting for a pooled connection. Aligned with BULK_TX_TIMEOUT_MS (tasks bulk).
 */
export const SPEC_TX_TIMEOUT_MS = 15_000;
export const SPEC_TX_MAX_WAIT_MS = 5_000;

/** BR-05: facts collected for the single write log line (never title or content). */
interface SpecWriteStats {
  /** null on create until the row exists. */
  specId: string | null;
  /** Anchors parsed by this write; 0 when no content was parsed (update without content change, or early failure). */
  anchorCount: number;
  /** UTF-8 bytes of the incoming content; 0 when the write carries no content. */
  contentBytes: number;
}

/** Result of appending a version (used by edits, reverts and reopen-from-cancelled). */
export interface AppendedVersion {
  version: number;
  parsed: ParsedSpecAnchors;
}

/** Post-commit work collected inside a transaction. */
export interface SpecPostCommit {
  batches: Array<RecordedActivityBatch | null>;
  epics: EpicRecalcResult[];
}

/**
 * Specs: CRUD and content versioning (design §4.4, §7.1). Status transitions live in
 * SpecTransitionsService; reads of anchors/coverage/context in SpecInsightsService.
 */
@Injectable()
export class SpecsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: SpecsRepository,
    private readonly access: ProjectAccessService,
    private readonly activity: ProjectActivityRecorder,
    private readonly events: ProjectEventsPublisher,
    private readonly epicRecalculator: EpicStatusRecalculator,
    private readonly insights: SpecInsightsService,
  ) {}

  // ==================== Reads ====================

  async list(ctx: ProjectsRequestContext, query: SpecFilterDto): Promise<PaginatedPage<SpecSummaryResponse>> {
    const page = pageOf(query);
    const filter: SpecListFilter = {
      include_done: query.include_done ?? true,
      include_cancelled: query.include_cancelled ?? false,
      statuses: query.status,
      types: query.type,
      owner_id: query.owner_id === "me" ? ctx.userId : query.owner_id?.toLowerCase(),
      app_id: query.app_id,
      q: query.q || undefined,
      stale_days: query.stale_days,
      sort: parseListSort<SpecSortField>(query.sort),
    };
    if (query.project_id) {
      const project = await this.access.loadProjectOrFail(null, ctx.tenantId, query.project_id);
      await this.access.assertCanRead(ctx, project, { entity: "project", idOrKey: query.project_id });
      filter.project_id = project.id;
    }
    if (query.epic_id) {
      if (query.epic_id.toLowerCase() === "none") filter.epic_id = null;
      else {
        const epic = await this.repository.findEpic(this.prisma, ctx.tenantId, query.epic_id);
        if (!epic) throw notFound("epic", query.epic_id);
        await this.access.assertCanReadProjectId(ctx, epic.project_id, { entity: "epic", idOrKey: query.epic_id });
        filter.epic_id = epic.id;
      }
    }
    // BR-04: without a project (or epic) filter, only the caller's teams, managers included.
    // ALY-154: an explicit team_id narrows (AND with any
    // addressed filter); the X-Team-Id header never does.
    const narrowed = resolveTeamFilter(ctx, query.team_id);
    if (narrowed === "empty") return { items: [], total: 0, limit: page.limit, offset: page.offset };
    if (narrowed) filter.team_ids = narrowed;
    else if (!filter.project_id && !filter.epic_id) filter.team_ids = ctx.teamIds;

    // ALY-180: stale = in_progress, spec untouched and no task update (in the where) and no activity event
    // since the cutoff. The candidates are narrowed in the database, the event check is one bounded query and
    // the full lastActivity timestamp is computed only for the page, not for every candidate.
    let onlyIds: string[] | undefined;
    if (filter.stale_days !== undefined) {
      const cutoff = new Date(Date.now() - filter.stale_days * 86_400_000);
      const candidates = await this.repository.staleCandidateIds(ctx.tenantId, filter);
      const recentlyActive = await this.repository.specIdsWithEventsSince(ctx.tenantId, candidates, cutoff);
      onlyIds = candidates.filter((id) => !recentlyActive.has(id));
    }

    const { items, total } = await this.repository.list(ctx.tenantId, filter, page, onlyIds, query.include_total ?? true);
    const ids = items.map((s) => s.id);
    const lastActivity =
      filter.stale_days !== undefined ? await this.repository.lastActivity(ctx.tenantId, ids) : new Map<string, Date>();
    const [approvals, stats, cardStats] = await Promise.all([
      this.repository.approvalsOnCurrent(this.prisma, items),
      this.repository.taskStats(this.prisma, ctx.tenantId, ids),
      this.repository.cardStats(this.prisma, ctx.tenantId, ids),
    ]);
    return {
      items: items.map((spec) => {
        const last = lastActivity.get(spec.id);
        return toSpecSummaryResponse(spec, {
          approvalsOnCurrent: approvals.get(spec.id) ?? 0,
          taskStats: stats.get(spec.id),
          cardStats: cardStats.get(spec.id),
          lastActivityAt:
            filter.stale_days !== undefined ? (last && last > spec.updated_at ? last : spec.updated_at) : undefined,
        });
      }),
      total,
      limit: page.limit,
      offset: page.offset,
    };
  }

  /**
   * ALY-180 BR-03: the spec and its project are read once (with the detail relations); `assertCanRead` runs on
   * that same project row before any stats are loaded. A non-member, a missing or a soft-deleted spec or
   * project gets the identical 404 as before (same live-row predicate as `loadOrFail`).
   */
  async get(ctx: ProjectsRequestContext, idOrKey: string): Promise<SpecDetailResponse> {
    const record = await this.repository.findDetailByIdOrKey(this.prisma, ctx.tenantId, idOrKey);
    if (!record) throw notFound("spec", idOrKey);
    await this.access.assertCanRead(ctx, record.project, { entity: "spec", idOrKey });
    return this.buildDetail(this.prisma, ctx, record);
  }

  /** SpecDetail with task stats and `warnings.uncovered_acs` (D-29). */
  async detail(ctx: ProjectsRequestContext, specId: string, client: ProjectsDbClient | null = null): Promise<SpecDetailResponse> {
    const db = client ?? this.prisma;
    const record = await this.repository.findDetail(db, ctx.tenantId, specId);
    if (!record) throw notFound("spec", specId);
    return this.buildDetail(db, ctx, record);
  }

  private async buildDetail(db: ProjectsDbClient, ctx: ProjectsRequestContext, record: SpecDetailRecord): Promise<SpecDetailResponse> {
    const { taskStats, anchors, tasks, comments } = await this.repository.detailCoverageInputs(db, ctx.tenantId, record.id);
    const cardStats = await this.repository.cardStats(db, ctx.tenantId, [record.id], new Map([[record.id, record.content]]), {
      anchors: anchors.map((a) => ({ spec_id: record.id, anchor: a.anchor })),
      tasks: tasks.map((t) => ({ spec_id: record.id, status: t.status, refs: t.refs })),
      comments,
    });
    return toSpecDetailResponse(record, {
      taskStats,
      cardStats: cardStats.get(record.id),
      uncoveredAcs: uncoveredAcKeysOf(computeCoverage(anchors, tasks)),
    });
  }

  async loadOrFail(ctx: ProjectsRequestContext, idOrKey: string, client: ProjectsDbClient | null = null): Promise<SpecWithProject> {
    const spec = await this.repository.findByIdOrKey(client ?? this.prisma, ctx.tenantId, idOrKey);
    if (!spec) throw notFound("spec", idOrKey);
    return spec;
  }

  // ==================== Validate ====================

  /**
   * D-02: read-only validation of a draft with create's checks before its transaction (NFR-01).
   * Missing project/epic/app keep create's 404; archived/cancelled blockers become create-scope
   * report errors (D-06). Never writes, never requires create rights (BR-01, BR-07).
   */
  async validate(ctx: ProjectsRequestContext, dto: ValidateSpecDto): Promise<SpecValidationReport> {
    const createErrors: SpecValidationError[] = [];
    const reportOrThrow = (error: unknown): void => {
      if (!(error instanceof ProjectsDomainError) || !REPORTED_CREATE_CODES.has(error.code)) throw error;
      createErrors.push({
        code: error.code as SpecValidationError["code"],
        scope: "create",
        message: (error.getResponse() as { message: string }).message,
        ...(error.details ?? {}),
      });
    };

    const project = await this.access.loadProjectOrFail(null, ctx.tenantId, dto.project_id);
    await this.access.assertCanRead(ctx, project, { entity: "project", idOrKey: dto.project_id });
    try {
      this.access.assertNotArchived(project);
    } catch (error) {
      reportOrThrow(error);
    }
    if (dto.epic_id) {
      try {
        await this.resolveTargetEpic(ctx, project.id, dto.epic_id);
      } catch (error) {
        reportOrThrow(error);
      }
    }
    const appIds = [...new Set((dto.app_ids ?? []).map((id) => id.toLowerCase()))];
    const apps = await this.resolveApps(project.id, appIds);
    try {
      this.assertAppsNotArchived(apps);
    } catch (error) {
      reportOrThrow(error);
    }

    return buildSpecValidationReport({
      content: normalizeSpecContent(dto.content ?? ""),
      tasks: dto.tasks,
      createErrors,
    });
  }

  /** Runs a spec write transaction with BR-03 limits and emits one BR-05 line on success and failure. */
  private async timedTransaction<T>(stats: SpecWriteStats, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    const started = performance.now();
    let outcome: "success" | "failure" = "failure";
    try {
      const result = await this.prisma.$transaction(fn, { timeout: SPEC_TX_TIMEOUT_MS, maxWait: SPEC_TX_MAX_WAIT_MS });
      outcome = "success";
      return result;
    } finally {
      LoggerService.logInfo("spec.write", {
        service: "SpecsService",
        data: {
          specId: stats.specId,
          anchorCount: stats.anchorCount,
          contentBytes: stats.contentBytes,
          durationMs: Math.round(performance.now() - started),
          outcome,
        },
      });
    }
  }

  // ==================== Create ====================

  async create(ctx: ProjectsRequestContext, dto: CreateSpecDto): Promise<SpecDetailResponse> {
    const project = await this.access.loadProjectOrFail(null, ctx.tenantId, dto.project_id);
    await this.access.assertCanCreateIn(ctx, project, { entity: "project", idOrKey: dto.project_id });

    const epic = dto.epic_id ? await this.resolveTargetEpic(ctx, project.id, dto.epic_id) : null;
    const ownerId = (dto.owner_id ?? ctx.userId).toLowerCase();
    const reviewerIds = [...new Set((dto.reviewer_ids ?? []).map((id) => id.toLowerCase()))];
    await this.assertTeamMembers(project.team_id, [ownerId, ...reviewerIds]);
    const appIds = [...new Set((dto.app_ids ?? []).map((id) => id.toLowerCase()))];
    const apps = await this.resolveApps(project.id, appIds);
    this.assertAppsNotArchived(apps);

    const content = normalizeSpecContent(dto.content ?? "");
    const parsed = this.parseOrFail(content);
    const title = dto.title.trim();

    const post: SpecPostCommit = { batches: [], epics: [] };
    const stats: SpecWriteStats = { specId: null, anchorCount: parsed.anchors.length, contentBytes: Buffer.byteLength(content, "utf8") };
    const spec = await this.timedTransaction(stats, async (tx) => {
      // Lock order: project (key counter) → epic → spec.
      const [key] = await allocateProjectKeys(tx, project.id, 1);
      if (epic) await this.repository.lockEpics(tx, [epic.id]);
      const created = await this.repository.create(tx, {
        tenant_id: ctx.tenantId,
        project_id: project.id,
        epic_id: epic?.id ?? null,
        key,
        title,
        type: dto.type ?? SpecType.functional,
        priority: dto.priority ?? undefined,
        owner_id: ownerId,
        content,
        current_version: 1,
        tags: normalizeTags(dto.tags ?? []),
        created_by: ctx.userId,
      });
      stats.specId = created.id;
      await this.repository.createVersion(tx, {
        spec_id: created.id,
        version: 1,
        title,
        content,
        change_note: null,
        created_by: ctx.userId,
      });
      await this.repository.applyAnchorSync(tx, created.id, syncAnchors([], parsed.anchors, 1));
      await this.repository.linkApps(tx, created.id, appIds);
      await this.repository.addReviewers(tx, created.id, reviewerIds, ctx.userId);
      post.batches.push(
        await this.activity.recordInTx(tx, this.activityBase(ctx, project.team_id, created.id), [
          { event_type: ActivityEventType.created, metadata: { key, version: 1, epic_key: epic?.key ?? null } },
        ]),
      );
      if (epic) post.epics.push(await this.epicRecalculator.recalc(tx, epic.id, ctx));
      return created;
    });

    this.events.publish(ctx, project.team_id, "spec.created", {
      id: spec.id,
      key: spec.key,
      project_id: project.id,
      epic_id: spec.epic_id,
      spec_id: spec.id,
    });
    this.publishPostCommit(ctx, project.team_id, post);
    return this.detail(ctx, spec.id);
  }

  // ==================== Update ====================

  async update(ctx: ProjectsRequestContext, idOrKey: string, dto: UpdateSpecDto): Promise<SpecDetailResponse> {
    const loaded = await this.loadOrFail(ctx, idOrKey);
    await this.access.assertCanWrite(ctx, loaded.project, { entity: "spec", idOrKey });
    this.access.assertNotArchived(loaded.project);
    assertSpecEditable(loaded);

    // Validations that do not depend on the locked row.
    const targetEpic =
      dto.epic_id === undefined
        ? undefined
        : dto.epic_id === null
          ? null
          : await this.resolveTargetEpic(ctx, loaded.project_id, dto.epic_id, loaded.epic_id);
    const ownerId = dto.owner_id?.toLowerCase();
    if (ownerId && ownerId !== loaded.owner_id) await this.assertTeamMembers(loaded.project.team_id, [ownerId]);
    const requestedAppIds = dto.app_ids ? [...new Set(dto.app_ids.map((id) => id.toLowerCase()))] : undefined;
    const requestedApps = requestedAppIds ? await this.resolveApps(loaded.project_id, requestedAppIds) : undefined;
    const content = dto.content === undefined ? undefined : normalizeSpecContent(dto.content);

    const post: SpecPostCommit = { batches: [], epics: [] };
    const stats: SpecWriteStats = {
      specId: loaded.id,
      anchorCount: 0,
      contentBytes: content === undefined ? 0 : Buffer.byteLength(content, "utf8"),
    };
    const outcome = await this.timedTransaction(stats, async (tx) => {
      // Lock order: epics (current and target, by id) → spec.
      await this.repository.lockEpics(tx, [loaded.epic_id, targetEpic?.id]);
      await this.repository.lockSpec(tx, loaded.id);
      const current = await this.loadOrFail(ctx, loaded.id, tx);
      assertSpecEditable(current);
      if (dto.base_version !== undefined && dto.base_version !== current.current_version) {
        throw this.versionConflict(current);
      }

      const data: Prisma.SpecUncheckedUpdateInput = {};
      const changes: ProjectActivityChange[] = [];
      const fields: string[] = [];

      // --- versioned fields (title, content)
      const nextTitle = dto.title?.trim() ?? current.title;
      const nextContent = content ?? current.content;
      const contentOrTitleChanged = nextTitle !== current.title || nextContent !== current.content;
      const changeNote = dto.change_note?.trim() || null;
      const effect = resolveEditEffect(current, { contentOrTitleChanged, hasChangeNote: changeNote !== null });
      let version: number | undefined;
      if (effect.createsVersion) {
        const appended = await this.appendVersion(tx, ctx, current, { title: nextTitle, content: nextContent, changeNote });
        version = appended.version;
        stats.anchorCount = appended.parsed.anchors.length;
        Object.assign(data, { title: nextTitle, content: nextContent, current_version: version });
        changes.push({
          event_type: ActivityEventType.version_created,
          field: "version",
          old_value: String(current.current_version),
          new_value: String(version),
          metadata: { version, change_note: changeNote, highlight: effect.highlight, title_changed: nextTitle !== current.title },
        });
        if (nextTitle !== current.title) {
          changes.push({ event_type: ActivityEventType.title_changed, field: "title", old_value: current.title, new_value: nextTitle });
        }
        if (effect.nextStatus !== current.status) {
          data.status = effect.nextStatus;
          data.approved_at = null;
          changes.push({
            event_type: ActivityEventType.status_changed,
            field: "status",
            old_value: current.status,
            new_value: effect.nextStatus,
            metadata: { action: "edit", automatic: true, reason: "approvals_invalidated", version },
          });
        }
      }

      // --- non-versioned fields
      if (dto.priority !== undefined && dto.priority !== current.priority) {
        data.priority = dto.priority;
        fields.push("priority");
        changes.push({ event_type: ActivityEventType.priority_changed, field: "priority", old_value: current.priority, new_value: dto.priority });
      }
      if (dto.type !== undefined && dto.type !== current.type) {
        data.type = dto.type;
        fields.push("type");
        changes.push({ event_type: ActivityEventType.type_changed, field: "type", old_value: current.type, new_value: dto.type });
      }
      if (dto.tags !== undefined) {
        const tags = normalizeTags(dto.tags);
        if (tags.join("\u0000") !== current.tags.join("\u0000")) {
          data.tags = tags;
          fields.push("tags");
          changes.push({ event_type: ActivityEventType.tags_changed, field: "tags", old_value: current.tags.join(", "), new_value: tags.join(", ") });
        }
      }
      if (ownerId && ownerId !== current.owner_id) {
        data.owner_id = ownerId;
        fields.push("owner_id");
        changes.push({ event_type: ActivityEventType.assignment_changed, field: "owner_id", old_value: current.owner_id, new_value: ownerId });
      }
      let epicMoved = false;
      if (targetEpic !== undefined && (targetEpic?.id ?? null) !== current.epic_id) {
        epicMoved = true;
        data.epic_id = targetEpic?.id ?? null;
        fields.push("epic_id");
        const keys = await this.epicKeys(tx, ctx, [current.epic_id]);
        changes.push({
          event_type: ActivityEventType.epic_changed,
          field: "epic_id",
          old_value: current.epic_id ? keys.get(current.epic_id) ?? current.epic_id : null,
          new_value: targetEpic?.key ?? null,
        });
      }
      if (requestedAppIds && requestedApps) {
        const linked = await this.repository.linkedAppIds(tx, current.id);
        if (!sameSet(linked, requestedAppIds)) {
          const added = requestedApps.filter((app) => !linked.includes(app.id));
          this.assertAppsNotArchived(added); // existing links to archived apps are kept (D-32)
          const removed = linked.filter((id) => !requestedAppIds.includes(id));
          await this.repository.linkApps(tx, current.id, added.map((a) => a.id));
          await this.repository.unlinkApps(tx, current.id, removed);
          fields.push("app_ids");
          for (const app of added) {
            changes.push({ event_type: ActivityEventType.app_linked, field: "apps", new_value: app.name, metadata: { app_id: app.id } });
          }
          for (const id of removed) {
            changes.push({ event_type: ActivityEventType.app_unlinked, field: "apps", old_value: id, metadata: { app_id: id } });
          }
        }
      }

      if (Object.keys(data).length > 0) await this.repository.update(tx, current.id, data);
      post.batches.push(await this.activity.recordInTx(tx, this.activityBase(ctx, current.project.team_id, current.id), changes));

      const statusChanged = data.status !== undefined && data.status !== current.status;
      if (statusChanged || epicMoved) {
        for (const epicId of new Set([current.epic_id, targetEpic?.id ?? null])) {
          if (epicId && (epicMoved || epicId === current.epic_id)) post.epics.push(await this.epicRecalculator.recalc(tx, epicId, ctx));
        }
      }
      return {
        current,
        version,
        highlight: effect.highlight,
        status: statusChanged ? { from: current.status, to: data.status as SpecStatus } : undefined,
        fields,
        epicId: epicMoved ? targetEpic?.id ?? null : current.epic_id,
      };
    });

    const { current } = outcome;
    const teamId = current.project.team_id;
    const base = { id: current.id, key: current.key, project_id: current.project_id, epic_id: outcome.epicId, spec_id: current.id };
    if (outcome.version !== undefined) {
      this.events.publish(ctx, teamId, "spec.version_created", { ...base, version: outcome.version, highlight: outcome.highlight });
    }
    if (outcome.status) {
      this.events.publish(ctx, teamId, "spec.status_changed", { ...base, ...outcome.status, action: "edit", automatic: true });
    }
    if (outcome.fields.length) this.events.publish(ctx, teamId, "spec.updated", { ...base, fields: outcome.fields });
    this.publishPostCommit(ctx, teamId, post);
    return this.detail(ctx, current.id);
  }

  // ==================== Shared helpers (also used by transitions/versions) ====================

  /**
   * Creates version `current_version + 1` with its anchor index (anchors removed from the text are
   * deprecated, never deleted). The caller holds the spec lock and updates the spec row.
   */
  async appendVersion(
    tx: Prisma.TransactionClient,
    ctx: ProjectsRequestContext,
    spec: { id: string; current_version: number },
    next: { title: string; content: string; changeNote: string | null },
  ): Promise<AppendedVersion> {
    const parsed = this.parseOrFail(next.content);
    const version = spec.current_version + 1;
    await this.repository.createVersion(tx, {
      spec_id: spec.id,
      version,
      title: next.title,
      content: next.content,
      change_note: next.changeNote,
      created_by: ctx.userId,
    });
    const existing = await this.repository.listAnchors(tx, spec.id, true);
    await this.repository.applyAnchorSync(tx, spec.id, syncAnchors(existing, parsed.anchors, version));
    return { version, parsed };
  }

  /** Parses anchors; duplicated anchors in one version → 422 SPEC_DUPLICATE_ANCHOR (DV-11). */
  parseOrFail(content: string): ParsedSpecAnchors {
    const parsed = parseSpecAnchors(content);
    if (parsed.duplicates.length) {
      throw domainError(
        "SPEC_DUPLICATE_ANCHOR",
        `duplicate anchors in spec content: ${parsed.duplicates.join(", ")}; each anchor must appear once`,
        { anchors: parsed.duplicates },
      );
    }
    return parsed;
  }

  activityBase(ctx: ProjectsRequestContext, teamId: string, specId: string): ProjectActivityBase {
    return {
      tenantId: ctx.tenantId,
      teamId,
      userId: ctx.userId,
      entityType: ActivityEntityType.spec,
      entityId: specId,
      source: ctx.source,
    };
  }

  /** Emits `epic.status_changed` for recalculated epics and `activity-event.created` for batches. */
  publishPostCommit(ctx: ProjectsRequestContext, teamId: string, post: SpecPostCommit): void {
    for (const epic of post.epics) {
      if (!epic.changed) continue;
      this.events.publish(ctx, epic.teamId ?? teamId, "epic.status_changed", {
        id: epic.epicId,
        key: epic.key,
        project_id: epic.projectId ?? "",
        epic_id: epic.epicId,
        from: epic.from,
        to: epic.to,
        automatic: true,
      });
      if (epic.batch) this.events.publishActivity(ctx, epic.teamId ?? teamId, epic.batch);
    }
    for (const batch of post.batches) this.events.publishActivity(ctx, teamId, batch);
  }

  versionConflict(spec: { key: string; current_version: number }) {
    return domainError(
      "SPEC_VERSION_CONFLICT",
      `spec ${spec.key} is at version ${spec.current_version}; reload it and retry`,
      { current_version: spec.current_version },
    );
  }

  /** Epic of the same project; a cancelled epic cannot receive specs (re-sending the current one is fine). */
  private async resolveTargetEpic(ctx: ProjectsRequestContext, projectId: string, idOrKey: string, currentEpicId?: string | null) {
    const epic = await this.repository.findEpic(this.prisma, ctx.tenantId, idOrKey);
    if (!epic || epic.project_id !== projectId) throw notFound("epic", idOrKey);
    if (epic.status === EpicStatus.cancelled && epic.id !== currentEpicId) {
      throw domainError("EPIC_CANCELLED", `epic ${epic.key} is cancelled; reopen it before adding specs`, { key: epic.key });
    }
    return epic;
  }

  private async epicKeys(client: ProjectsDbClient, ctx: ProjectsRequestContext, ids: Array<string | null>) {
    const map = new Map<string, string>();
    for (const id of ids) {
      if (!id) continue;
      const epic = await this.repository.findEpic(client, ctx.tenantId, id);
      if (epic) map.set(id, epic.key);
    }
    return map;
  }

  /** 422 USER_NOT_TEAM_MEMBER unless every user belongs to the project's team. */
  async assertTeamMembers(teamId: string, userIds: string[]): Promise<void> {
    const ids = [...new Set(userIds.map((id) => id.toLowerCase()))];
    const members = await this.repository.teamMemberIds(this.prisma, teamId, ids);
    const missing = ids.filter((id) => !members.has(id));
    if (missing.length) {
      throw domainError(
        "USER_NOT_TEAM_MEMBER",
        `user${missing.length > 1 ? "s" : ""} ${missing.join(", ")} not a member of the project's team`,
        { user_ids: missing },
      );
    }
  }

  private async resolveApps(projectId: string, appIds: string[]): Promise<ProjectApp[]> {
    const invalid = appIds.filter((id) => !isUuid(id));
    if (invalid.length) throw notFound("project_app", invalid[0]);
    const apps = await this.repository.appsOfProject(this.prisma, projectId, appIds);
    const found = new Set(apps.map((a) => a.id));
    const missing = appIds.filter((id) => !found.has(id));
    if (missing.length) throw notFound("project_app", missing[0]);
    return apps;
  }

  /** D-32: archived apps cannot be ADDED to a spec. */
  private assertAppsNotArchived(apps: ProjectApp[]): void {
    const archived = apps.filter((a) => a.archived_at !== null);
    if (archived.length) {
      throw domainError(
        "PROJECT_APP_ARCHIVED",
        `app${archived.length > 1 ? "s" : ""} ${archived.map((a) => a.name).join(", ")} ${archived.length > 1 ? "are" : "is"} archived; unarchive before linking`,
        { app_ids: archived.map((a) => a.id), names: archived.map((a) => a.name) },
      );
    }
  }
}
