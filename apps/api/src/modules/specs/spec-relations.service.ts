import { Injectable } from "@nestjs/common";
import { ActivityEventType } from "@prisma/client";
import { PrismaService } from "../../database/prisma.service.js";
import { ProjectAccessService, ProjectsDbClient } from "../projects/shared/project-access.service.js";
import { ProjectActivityRecorder, RecordedActivityBatch } from "../projects/shared/project-activity.recorder.js";
import { ProjectEventsPublisher } from "../projects/shared/project-events.publisher.js";
import { ProjectsRequestContext } from "../projects/shared/projects-request-context.js";
import { domainError, notFound } from "../projects/shared/projects-errors.js";
import { SpecsRepository, SpecWithProject } from "./infrastructure/specs.repository.js";
import { wouldCreateCycle } from "./domain/dependency-graph.js";
import { SpecsService } from "./specs.service.js";
import { toTeamLabel } from "../projects/projects.mappers.js";
import { SpecDependenciesResponse, toSpecRef } from "./specs.mappers.js";

/** `GET|POST /specs/:id/reviewers` and `DELETE /specs/:id/reviewers/:userId` item. */
export interface SpecReviewerResponse {
  user: { id: string; name: string; email: string };
  added_by: string;
  created_at: Date;
  has_approved_current: boolean;
}

const byKey = <T extends { key: string }>(list: T[]) => list.sort((a, b) => a.key.localeCompare(b.key, "en", { numeric: true }));

/**
 * Reviewers and spec→spec dependencies. Both are links (not entities): POST is idempotent and
 * DELETE removes the link (idempotent too) and returns the updated list. Dependencies stay inside
 * one project (DV-10) and never form cycles. Read-only specs (done/cancelled) still accept link
 * changes; archived projects do not.
 */
@Injectable()
export class SpecRelationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: SpecsRepository,
    private readonly access: ProjectAccessService,
    private readonly activity: ProjectActivityRecorder,
    private readonly events: ProjectEventsPublisher,
    private readonly specs: SpecsService,
  ) {}

  // ==================== Reviewers ====================

  async listReviewers(ctx: ProjectsRequestContext, idOrKey: string): Promise<SpecReviewerResponse[]> {
    const spec = await this.loadForRead(ctx, idOrKey);
    return this.reviewersOf(this.prisma, spec);
  }

  async addReviewers(ctx: ProjectsRequestContext, idOrKey: string, userIds: string[]): Promise<SpecReviewerResponse[]> {
    const spec = await this.loadForWrite(ctx, idOrKey);
    const ids = [...new Set(userIds.map((id) => id.toLowerCase()))];
    await this.specs.assertTeamMembers(spec.project.team_id, ids);

    let batch: RecordedActivityBatch | null = null;
    const added = await this.prisma.$transaction(async (tx) => {
      const existing = new Set((await this.repository.listReviewers(tx, spec.id)).map((r) => r.user_id));
      const fresh = ids.filter((id) => !existing.has(id));
      await this.repository.addReviewers(tx, spec.id, fresh, ctx.userId);
      batch = await this.activity.recordInTx(
        tx,
        this.specs.activityBase(ctx, spec.project.team_id, spec.id),
        fresh.map((id) => ({ event_type: ActivityEventType.reviewer_added, field: "reviewers", new_value: id, metadata: { user_id: id } })),
      );
      return fresh;
    });
    if (added.length) this.publishUpdated(ctx, spec, "reviewers", batch);
    return this.reviewersOf(this.prisma, spec);
  }

  async removeReviewer(ctx: ProjectsRequestContext, idOrKey: string, userId: string): Promise<SpecReviewerResponse[]> {
    const spec = await this.loadForWrite(ctx, idOrKey);
    const id = userId.toLowerCase();
    let batch: RecordedActivityBatch | null = null;
    const removed = await this.prisma.$transaction(async (tx) => {
      const count = await this.repository.removeReviewer(tx, spec.id, id);
      if (count > 0) {
        batch = await this.activity.recordInTx(tx, this.specs.activityBase(ctx, spec.project.team_id, spec.id), [
          { event_type: ActivityEventType.reviewer_removed, field: "reviewers", old_value: id, metadata: { user_id: id } },
        ]);
      }
      return count;
    });
    if (removed) this.publishUpdated(ctx, spec, "reviewers", batch);
    return this.reviewersOf(this.prisma, spec);
  }

  // ==================== Dependencies ====================

  async listDependencies(ctx: ProjectsRequestContext, idOrKey: string): Promise<SpecDependenciesResponse> {
    const spec = await this.loadForRead(ctx, idOrKey);
    return this.dependenciesOf(this.prisma, spec);
  }

  async addDependency(ctx: ProjectsRequestContext, idOrKey: string, dependsOnIdOrKey: string): Promise<SpecDependenciesResponse> {
    const spec = await this.loadForWrite(ctx, idOrKey);
    const target = await this.specs.loadOrFail(ctx, dependsOnIdOrKey);
    // BR-03: an unreadable target is reported like a missing one (no cross-team existence oracle).
    await this.access.assertCanRead(ctx, target.project, { entity: "spec", idOrKey: dependsOnIdOrKey });
    if (target.project_id !== spec.project_id) {
      throw domainError(
        "DEPENDENCY_CROSS_PROJECT",
        `spec ${spec.key} cannot depend on ${target.key}: dependencies must stay in the same project`,
        { spec_key: spec.key, depends_on_key: target.key },
      );
    }

    let batch: RecordedActivityBatch | null = null;
    const added = await this.prisma.$transaction(async (tx) => {
      await this.repository.lockProjectGraph(tx, spec.project_id);
      const edges = await this.repository.projectSpecEdges(tx, spec.project_id);
      if (edges.some((e) => e.from === spec.id && e.to === target.id)) return 0;
      const cycle = wouldCreateCycle(edges, spec.id, target.id);
      if (cycle) {
        const keys = await this.repository.specKeysByIds(tx, cycle);
        const path = cycle.map((id) => keys.get(id) ?? id);
        throw domainError("DEPENDENCY_CYCLE", `dependency would create a cycle: ${path.join(" → ")}`, { path });
      }
      const count = await this.repository.addDependency(tx, spec.id, target.id);
      batch = await this.activity.recordInTx(tx, this.specs.activityBase(ctx, spec.project.team_id, spec.id), [
        {
          event_type: ActivityEventType.dependency_added,
          field: "depends_on",
          new_value: target.key,
          metadata: { depends_on_spec_id: target.id, depends_on_key: target.key },
        },
      ]);
      return count;
    });
    if (added) this.publishUpdated(ctx, spec, "dependencies", batch);
    return this.dependenciesOf(this.prisma, spec);
  }

  async removeDependency(ctx: ProjectsRequestContext, idOrKey: string, dependsOnIdOrKey: string): Promise<SpecDependenciesResponse> {
    const spec = await this.loadForWrite(ctx, idOrKey);
    const target = await this.repository.findByIdOrKey(this.prisma, ctx.tenantId, dependsOnIdOrKey);
    if (!target) throw notFound("spec", dependsOnIdOrKey);
    await this.access.assertCanRead(ctx, target.project, { entity: "spec", idOrKey: dependsOnIdOrKey });

    let batch: RecordedActivityBatch | null = null;
    const removed = await this.prisma.$transaction(async (tx) => {
      const count = await this.repository.removeDependency(tx, spec.id, target.id);
      if (count > 0) {
        batch = await this.activity.recordInTx(tx, this.specs.activityBase(ctx, spec.project.team_id, spec.id), [
          {
            event_type: ActivityEventType.dependency_removed,
            field: "depends_on",
            old_value: target.key,
            metadata: { depends_on_spec_id: target.id, depends_on_key: target.key },
          },
        ]);
      }
      return count;
    });
    if (removed) this.publishUpdated(ctx, spec, "dependencies", batch);
    return this.dependenciesOf(this.prisma, spec);
  }

  // ==================== Helpers ====================

  /** BR-03 / D-18: membership in the spec's project team (or manage), else SPEC_NOT_FOUND. */
  private async loadForRead(ctx: ProjectsRequestContext, idOrKey: string): Promise<SpecWithProject> {
    const spec = await this.specs.loadOrFail(ctx, idOrKey);
    await this.access.assertCanRead(ctx, spec.project, { entity: "spec", idOrKey });
    return spec;
  }

  private async loadForWrite(ctx: ProjectsRequestContext, idOrKey: string): Promise<SpecWithProject> {
    const spec = await this.specs.loadOrFail(ctx, idOrKey);
    await this.access.assertCanWrite(ctx, spec.project, { entity: "spec", idOrKey });
    this.access.assertNotArchived(spec.project);
    return spec;
  }

  private async reviewersOf(client: ProjectsDbClient, spec: SpecWithProject): Promise<SpecReviewerResponse[]> {
    const [reviewers, approvals] = await Promise.all([
      this.repository.listReviewers(client, spec.id),
      this.repository.approvalsOfVersion(client, spec.id, spec.current_version),
    ]);
    const approved = new Set(approvals.map((a) => a.user_id));
    return reviewers.map((r) => ({
      user: { id: r.user.id, name: r.user.name, email: r.user.email },
      added_by: r.added_by,
      created_at: r.created_at,
      has_approved_current: approved.has(r.user_id),
    }));
  }

  /** Dependencies stay in the spec's project (DV-10), so the spec's project team labels the whole response. */
  private async dependenciesOf(client: ProjectsDbClient, spec: SpecWithProject): Promise<SpecDependenciesResponse> {
    const deps = await this.repository.listDependencies(client, spec.id);
    return {
      depends_on: byKey(deps.depends_on.map(toSpecRef)),
      consumers: byKey(deps.consumers.map(toSpecRef)),
      team: toTeamLabel(spec.project.team),
    };
  }

  private publishUpdated(
    ctx: ProjectsRequestContext,
    spec: SpecWithProject,
    field: "reviewers" | "dependencies",
    batch: RecordedActivityBatch | null,
  ): void {
    this.events.publish(ctx, spec.project.team_id, "spec.updated", {
      id: spec.id,
      key: spec.key,
      project_id: spec.project_id,
      epic_id: spec.epic_id,
      spec_id: spec.id,
      fields: [field],
    });
    this.events.publishActivity(ctx, spec.project.team_id, batch);
  }
}
