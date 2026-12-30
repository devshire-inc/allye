import { Injectable } from "@nestjs/common";
import { ActivityEventType, Prisma, SpecStatus } from "@prisma/client";
import { PrismaService } from "../../database/prisma.service.js";
import { ProjectAccessService } from "../projects/shared/project-access.service.js";
import { ProjectActivityChange, ProjectActivityRecorder } from "../projects/shared/project-activity.recorder.js";
import { ProjectEventsPublisher } from "../projects/shared/project-events.publisher.js";
import { ProjectsRequestContext } from "../projects/shared/projects-request-context.js";
import { domainError } from "../projects/shared/projects-errors.js";
import { isUniqueViolation } from "../projects/shared/prisma-errors.js";
import { EpicStatusRecalculator } from "../epics/epic-status.recalculator.js";
import { SpecsRepository, SpecWithProject } from "./infrastructure/specs.repository.js";
import { parseSpecAnchors } from "./domain/spec-anchor-parser.js";
import { assertSpecTransition, SpecAction, SpecTransitionOutcome } from "./domain/spec-state-machine.js";
import { SpecPostCommit, SpecsService } from "./specs.service.js";
import { SpecApprovalResponse, SpecTransitionResponse, toApprovalResponse } from "./specs.mappers.js";
import { ApproveSpecDto, SpecReasonDto } from "./dto/spec-transition.dto.js";

/** What an action does inside the transaction once the spec is locked and re-read. */
interface ActionPlan {
  outcome: SpecTransitionOutcome;
  data: Prisma.SpecUncheckedUpdateInput;
  changes: ProjectActivityChange[];
  approval?: SpecApprovalResponse;
  approvalChange?: { action: "approved" | "approval_removed"; version: number; self_approval: boolean };
  /** A version created by the action itself (reopen of a cancelled spec that had approvals). */
  version?: number;
}

const now = () => new Date();

/**
 * Manual spec transitions (design §7.1, D-14): submit, back-to-draft, approve, remove-approval,
 * cancel, reopen. Any team member with projects:update may run any of them; the only caller-bound
 * rule is that remove-approval removes the caller's own approval. Every transition locks
 * epic → spec, records activity with `source` and recalculates the epic in the same transaction;
 * SSE goes out after commit. Coverage is only a warning (D-29).
 */
@Injectable()
export class SpecTransitionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: SpecsRepository,
    private readonly access: ProjectAccessService,
    private readonly activity: ProjectActivityRecorder,
    private readonly events: ProjectEventsPublisher,
    private readonly epicRecalculator: EpicStatusRecalculator,
    private readonly specs: SpecsService,
  ) {}

  submit(ctx: ProjectsRequestContext, idOrKey: string): Promise<SpecTransitionResponse> {
    return this.run(ctx, idOrKey, "submit", async (_tx, spec) => {
      const outcome = assertSpecTransition(spec, "submit", {
        content: spec.content,
        openItems: parseSpecAnchors(spec.content).openItems,
      });
      return {
        outcome,
        data: { status: outcome.to, submitted_at: now() },
        changes: [
          { event_type: ActivityEventType.submitted_for_review, metadata: { version: spec.current_version } },
          this.statusChange(spec.status, outcome.to, "submit"),
        ],
      };
    });
  }

  backToDraft(ctx: ProjectsRequestContext, idOrKey: string, dto: SpecReasonDto = {}): Promise<SpecTransitionResponse> {
    return this.run(ctx, idOrKey, "back-to-draft", async (_tx, spec) => {
      const outcome = assertSpecTransition(spec, "back-to-draft");
      return {
        outcome,
        data: { status: outcome.to },
        changes: [this.statusChange(spec.status, outcome.to, "back-to-draft", { reason: dto.reason })],
      };
    });
  }

  /** D-13: any member with projects:update, the owner included (self_approval recorded with source). */
  approve(ctx: ProjectsRequestContext, idOrKey: string, dto: ApproveSpecDto = {}): Promise<SpecTransitionResponse> {
    return this.run(ctx, idOrKey, "approve", async (tx, spec) => {
      const count = await this.repository.countApprovals(tx, spec.id, spec.current_version);
      const outcome = assertSpecTransition(spec, "approve", { approvalsOnCurrentAfter: count + 1 });
      if (dto.version !== undefined && dto.version !== spec.current_version) throw this.specs.versionConflict(spec);
      if (await this.repository.findApproval(tx, spec.id, spec.current_version, ctx.userId)) throw this.alreadyApproved(spec);

      let created;
      try {
        created = await this.repository.addApproval(tx, {
          spec_id: spec.id,
          version: spec.current_version,
          user_id: ctx.userId,
          comment: dto.comment ?? null,
          source: ctx.source,
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw this.alreadyApproved(spec);
        throw error;
      }
      const approval = toApprovalResponse(created, spec);
      const changes: ProjectActivityChange[] = [
        {
          event_type: ActivityEventType.approval_added,
          metadata: {
            version: spec.current_version,
            self_approval: approval.self_approval,
            ...(dto.comment ? { comment: dto.comment } : {}),
          },
        },
      ];
      if (outcome.changed) changes.push(this.statusChange(spec.status, outcome.to, "approve", { automatic: true }));
      return {
        outcome,
        data: outcome.changed ? { status: outcome.to, approved_at: now() } : {},
        changes,
        approval,
        approvalChange: { action: "approved", version: spec.current_version, self_approval: approval.self_approval },
      };
    });
  }

  /** Removes the CALLER's approval on the current version (409 SPEC_APPROVAL_NOT_FOUND otherwise). */
  removeApproval(ctx: ProjectsRequestContext, idOrKey: string): Promise<SpecTransitionResponse> {
    return this.run(ctx, idOrKey, "remove-approval", async (tx, spec) => {
      const own = await this.repository.findApproval(tx, spec.id, spec.current_version, ctx.userId);
      const count = await this.repository.countApprovals(tx, spec.id, spec.current_version);
      const outcome = assertSpecTransition(spec, "remove-approval", { remainingOnCurrent: count - (own ? 1 : 0) });
      if (!own) {
        throw domainError(
          "SPEC_APPROVAL_NOT_FOUND",
          `you have no approval on version ${spec.current_version} of spec ${spec.key}`,
          { version: spec.current_version },
        );
      }
      await this.repository.deleteApproval(tx, own.id);
      const selfApproval = own.user_id === spec.owner_id;
      const changes: ProjectActivityChange[] = [
        { event_type: ActivityEventType.approval_removed, metadata: { version: spec.current_version, self_approval: selfApproval } },
      ];
      if (outcome.changed) changes.push(this.statusChange(spec.status, outcome.to, "remove-approval", { automatic: true }));
      return {
        outcome,
        data: outcome.changed ? { status: outcome.to, approved_at: null } : {},
        changes,
        approvalChange: { action: "approval_removed", version: spec.current_version, self_approval: selfApproval },
      };
    });
  }

  /** Any status except done/cancelled. Tasks are not touched. */
  cancel(ctx: ProjectsRequestContext, idOrKey: string, dto: SpecReasonDto = {}): Promise<SpecTransitionResponse> {
    return this.run(ctx, idOrKey, "cancel", async (_tx, spec) => {
      const outcome = assertSpecTransition(spec, "cancel");
      return {
        outcome,
        data: { status: outcome.to, cancelled_at: now() },
        changes: [this.statusChange(spec.status, outcome.to, "cancel", { reason: dto.reason })],
      };
    });
  }

  /**
   * done → in_progress (clears done_at); cancelled → draft (D-18: back to the start of the flow;
   * clears cancelled/submitted/approved timestamps). When the current version of a cancelled spec
   * has approvals, a new identical version is created so those approvals no longer count.
   */
  reopen(ctx: ProjectsRequestContext, idOrKey: string, dto: SpecReasonDto = {}): Promise<SpecTransitionResponse> {
    return this.run(ctx, idOrKey, "reopen", async (tx, spec) => {
      const outcome = assertSpecTransition(spec, "reopen");
      if (spec.status === SpecStatus.done) {
        return {
          outcome,
          data: { status: outcome.to, done_at: null },
          changes: [this.statusChange(spec.status, outcome.to, "reopen", { reason: dto.reason })],
        };
      }
      const data: Prisma.SpecUncheckedUpdateInput = {
        status: outcome.to,
        cancelled_at: null,
        submitted_at: null,
        approved_at: null,
      };
      const changes: ProjectActivityChange[] = [this.statusChange(spec.status, outcome.to, "reopen", { reason: dto.reason })];
      let version: number | undefined;
      if ((await this.repository.countApprovals(tx, spec.id, spec.current_version)) > 0) {
        const appended = await this.specs.appendVersion(tx, ctx, spec, {
          title: spec.title,
          content: spec.content,
          changeNote: `Reopened from cancelled; approvals of v${spec.current_version} no longer count`,
        });
        version = appended.version;
        data.current_version = version;
        changes.unshift({
          event_type: ActivityEventType.version_created,
          field: "version",
          old_value: String(spec.current_version),
          new_value: String(version),
          metadata: { version, change_note: `Reopened from cancelled`, highlight: false, automatic: true },
        });
      }
      return { outcome, data, changes, version };
    });
  }

  private async run(
    ctx: ProjectsRequestContext,
    idOrKey: string,
    action: SpecAction,
    plan: (tx: Prisma.TransactionClient, spec: SpecWithProject) => Promise<ActionPlan>,
  ): Promise<SpecTransitionResponse> {
    const loaded = await this.specs.loadOrFail(ctx, idOrKey);
    await this.access.assertCanWrite(ctx, loaded.project, { entity: "spec", idOrKey });
    this.access.assertNotArchived(loaded.project);

    const post: SpecPostCommit = { batches: [], epics: [] };
    const result = await this.prisma.$transaction(async (tx) => {
      await this.repository.lockSpecChain(tx, loaded.id);
      const spec = await this.specs.loadOrFail(ctx, loaded.id, tx);
      const planned = await plan(tx, spec);
      if (Object.keys(planned.data).length > 0) await this.repository.update(tx, spec.id, planned.data);
      post.batches.push(
        await this.activity.recordInTx(tx, this.specs.activityBase(ctx, spec.project.team_id, spec.id), planned.changes),
      );
      if (planned.outcome.changed && spec.epic_id) {
        post.epics.push(await this.epicRecalculator.recalc(tx, spec.epic_id, ctx));
      }
      return { spec, planned };
    });

    const { spec, planned } = result;
    const teamId = spec.project.team_id;
    const base = { id: spec.id, key: spec.key, project_id: spec.project_id, epic_id: spec.epic_id, spec_id: spec.id };
    if (planned.version !== undefined) {
      this.events.publish(ctx, teamId, "spec.version_created", { ...base, version: planned.version, highlight: false });
    }
    if (planned.approvalChange) {
      this.events.publish(ctx, teamId, "spec.approval_changed", { ...base, ...planned.approvalChange });
    }
    if (planned.outcome.changed) {
      this.events.publish(ctx, teamId, "spec.status_changed", {
        ...base,
        from: spec.status,
        to: planned.outcome.to,
        action,
        automatic: action === "approve" || action === "remove-approval",
      });
    }
    this.specs.publishPostCommit(ctx, teamId, post);

    const detail = await this.specs.detail(ctx, spec.id);
    return {
      spec: detail,
      transition: { action, from: spec.status, to: planned.outcome.to },
      previous_status: spec.status,
      warnings: detail.warnings,
      ...(planned.approval ? { approval: planned.approval } : {}),
    };
  }

  private statusChange(
    from: SpecStatus,
    to: SpecStatus,
    action: SpecAction,
    extra: { reason?: string; automatic?: boolean } = {},
  ): ProjectActivityChange {
    return {
      event_type: ActivityEventType.status_changed,
      field: "status",
      old_value: from,
      new_value: to,
      metadata: {
        action,
        ...(extra.automatic ? { automatic: true } : {}),
        ...(extra.reason ? { reason: extra.reason } : {}),
      },
    };
  }

  private alreadyApproved(spec: { key: string; current_version: number }) {
    return domainError(
      "SPEC_ALREADY_APPROVED",
      `you already approved version ${spec.current_version} of spec ${spec.key}`,
      { version: spec.current_version },
    );
  }
}
