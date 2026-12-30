import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { apiError, validationFailed } from "../../common/http/api-error.js";
import { ActivityEntityType, ActivityEventType, ModuleAction, Prisma } from "@prisma/client";
import { CommentsRepository } from "./infrastructure/comments.repository.js";
import { ActivityEventsService } from "../activity-events/activity-events.service.js";
import { EventsService } from "../events/events.service.js";
import { CreateCommentDto } from "./dto/create-comment.dto.js";
import { UpdateCommentDto } from "./dto/update-comment.dto.js";
import { CommentFilterDto } from "./dto/comment-filter.dto.js";
import { PrismaService } from "../../database/prisma.service.js";
import { isTeamDeleted } from "../../access/identity/open-team.js";
import { COMMENTABLE_ENTITY_TYPES } from "../activity-events/domain/activity-entity-types.js";
import { isProjectTarget, ProjectAccessService } from "../projects/shared/project-access.service.js";
import { ProjectsRequestContext } from "../projects/shared/projects-request-context.js";
import { ProjectsDomainError } from "../projects/shared/projects-errors.js";
import { StorageService } from "../storage/storage.service.js";
import { LoggerService } from "../../common/logging/logger.service.js";

/** Comment as stored, with the optional resolver relation loaded by the repository. */
type CommentRecord = {
  resolved_by?: string | null;
  resolver?: { id: string; name: string } | null;
  [key: string]: any;
};

/**
 * API shape: `resolved_by` is `{ id, name } | null` (D-16), the raw resolver relation is not exposed.
 */
export function toCommentResponse<T extends CommentRecord>(comment: T | null) {
  if (!comment) return comment;
  const { resolver, ...rest } = comment;
  return {
    ...rest,
    resolved_at: comment.resolved_at ?? null,
    resolved_by: resolver ? { id: resolver.id, name: resolver.name } : null,
  };
}

/**
 * 400 VALIDATION_FAILED for a new comment or a comment list on a type that is not commentable (ALY-62
 * AC-12: `document` left with the legacy documentation module). Same shape as the global ValidationPipe;
 * the caller's value is never echoed, only the allowed types.
 */
function notCommentable(): BadRequestException {
  return validationFailed([
    {
      field: "entity_type",
      constraints: ["isIn"],
      messages: [`entity_type must be one of the following values: ${COMMENTABLE_ENTITY_TYPES.join(", ")}`],
    },
  ]);
}

/** 404 COMMENT_NOT_FOUND (standard `{ code, message, details }` shape). */
function commentNotFound(id: string): NotFoundException {
  return new NotFoundException({ code: "COMMENT_NOT_FOUND", message: `comment ${id} not found`, details: { id } });
}

interface ExtractedMention {
  type: string;
  id: string;
  display: string;
}

@Injectable()
export class CommentsService {
  constructor(
    private readonly repository: CommentsRepository,
    private readonly activityEventsService: ActivityEventsService,
    private readonly eventsService: EventsService,
    private readonly prisma: PrismaService,
    private readonly access: ProjectAccessService,
    private readonly storage: StorageService,
  ) {}

  /**
   * List comments for an entity with pagination
   */
  async listComments(filter: CommentFilterDto, ctx: ProjectsRequestContext) {
    const tenantId = ctx.tenantId;
    if (!isProjectTarget(filter.entity_type)) throw notCommentable();
    // ALY-15 BR-03 / AC-05: reading a project target's comments needs read access to its project. Flag off: no
    // membership check, but a target that is gone or closed is still its 404 (ALY-361 BR-02, D-08).
    const project = await this.access.resolveTargetProject(ctx, filter.entity_type, filter.entity_id);
    await this.access.assertCanRead(ctx, project, { entity: filter.entity_type, idOrKey: filter.entity_id });
    const comments = await this.repository.findByEntity(
      filter.entity_type,
      filter.entity_id,
      tenantId,
      {
        limit: filter.limit ?? 30,
        offset: filter.offset ?? 0,
        status: filter.status ?? "all",
      },
    );
    return comments.map((comment) => toCommentResponse(comment));
  }

  /**
   * Create a new comment
   */
  async createComment(
    dto: CreateCommentDto,
    ctx: ProjectsRequestContext,
  ) {
    const { tenantId, userId } = ctx;
    const mentions = this.extractMentions(dto.content);
    const data = (teamId: string): Prisma.CommentCreateInput => ({
      entity_type: dto.entity_type,
      entity_id: dto.entity_id,
      content: dto.content,
      mentions:
        mentions.length > 0
          ? (mentions as unknown as Prisma.InputJsonValue)
          : Prisma.JsonNull,
      tenant: { connect: { id: tenantId } },
      team: { connect: { id: teamId } },
      author: { connect: { id: userId } },
    });

    const entityType = dto.entity_type;
    // Only project targets take new comments (ALY-62 AC-12: `document` left with the legacy module).
    if (!isProjectTarget(entityType)) throw notCommentable();
    // ALY-15 BR-06 / AC-08: the comment belongs to the target's project team, resolved
    // in the insert transaction. A missing target → its 404. projects:insert plus membership
    // (or manage); a non-member → the target's 404.
    const { teamId, comment } = await this.prisma.$transaction(async (tx) => {
      const project = await this.access.resolveTargetProject(ctx, entityType, dto.entity_id, tx);
      await this.access.assertCanWrite(ctx, project, { entity: entityType, idOrKey: dto.entity_id }, ModuleAction.insert);
      return { teamId: project.team_id, comment: await this.repository.create(data(project.team_id), tx) };
    });

    // Record activity event
    this.activityEventsService
      .recordChanges({
        tenantId,
        teamId,
        entityType: dto.entity_type,
        entityId: dto.entity_id,
        userId,
        changes: [
          {
            event_type: ActivityEventType.comment_added,
            metadata: { comment_id: comment.id },
          },
        ],
      })
      .catch(() => {});

    // Fire-and-forget SSE emit
    this.eventsService
      .emitEvent(tenantId, teamId, "comment.created", {
        comment_id: comment.id,
        entity_type: dto.entity_type,
        entity_id: dto.entity_id,
        user_id: userId,
      })
      .catch(() => {});

    return toCommentResponse(comment);
  }

  /**
   * Update an existing comment (only the author can update)
   */
  async updateComment(
    id: string,
    dto: UpdateCommentDto,
    ctx: ProjectsRequestContext,
  ) {
    const { tenantId, userId } = ctx;
    const existing = await this.repository.findById(id, tenantId);

    if (!existing) {
      throw commentNotFound(id);
    }
    const teamId = await this.authorizeExisting(ctx, existing, ModuleAction.update);

    if (existing.created_by !== userId) {
      throw apiError("COMMENT_NOT_AUTHOR", "You can only edit your own comments", { id, action: "edit" });
    }

    const mentions = this.extractMentions(dto.content);

    const comment = await this.repository.update(id, {
      content: dto.content,
      edited_at: new Date(),
      mentions: mentions.length > 0 ? mentions : Prisma.JsonNull,
    });

    // Record activity event
    this.activityEventsService
      .recordChanges({
        tenantId,
        teamId,
        entityType: existing.entity_type,
        entityId: existing.entity_id,
        userId,
        changes: [
          {
            event_type: ActivityEventType.comment_updated,
            metadata: { comment_id: id },
          },
        ],
      })
      .catch(() => {});

    // Fire-and-forget SSE emit
    this.eventsService
      .emitEvent(tenantId, teamId, "comment.updated", {
        comment_id: id,
        entity_type: existing.entity_type,
        entity_id: existing.entity_id,
        user_id: userId,
      })
      .catch(() => {});

    return toCommentResponse(comment);
  }

  /**
   * Resolve a comment (D-16). Idempotent: an already resolved comment is returned unchanged
   * (resolved_by is kept). Any user allowed to update comments can resolve; there is no thread
   * model, so every comment can be resolved.
   */
  async resolveComment(id: string, ctx: ProjectsRequestContext) {
    return this.setResolution(id, ctx, true);
  }

  /**
   * Clear the resolution of a comment. Idempotent.
   */
  async unresolveComment(id: string, ctx: ProjectsRequestContext) {
    return this.setResolution(id, ctx, false);
  }

  private async setResolution(id: string, ctx: ProjectsRequestContext, resolved: boolean) {
    const { tenantId, userId } = ctx;
    const existing = await this.repository.findById(id, tenantId);

    if (!existing) {
      throw commentNotFound(id);
    }
    const teamId = await this.authorizeExisting(ctx, existing, ModuleAction.update);

    const alreadyInState = resolved ? existing.resolved_at != null : existing.resolved_at == null;
    if (alreadyInState) {
      return toCommentResponse(existing);
    }

    const comment = await this.repository.setResolution(id, tenantId, resolved ? userId : null);

    // Fire-and-forget SSE emit (comment.updated also covers resolve/unresolve)
    this.eventsService
      .emitEvent(tenantId, teamId, "comment.updated", {
        comment_id: id,
        entity_type: existing.entity_type,
        entity_id: existing.entity_id,
        user_id: userId,
        action: resolved ? "resolved" : "unresolved",
        resolved_at: comment?.resolved_at ?? null,
        resolved_by: comment?.resolved_by ?? null,
      })
      .catch(() => {});

    return toCommentResponse(comment);
  }

  /**
   * Delete a comment (only the author can delete)
   */
  async deleteComment(id: string, ctx: ProjectsRequestContext) {
    const { tenantId, userId } = ctx;
    const existing = await this.repository.findById(id, tenantId);

    if (!existing) {
      throw commentNotFound(id);
    }
    const teamId = await this.authorizeExisting(ctx, existing, ModuleAction.delete);

    if (existing.created_by !== userId) {
      throw apiError("COMMENT_NOT_AUTHOR", "You can only delete your own comments", { id, action: "delete" });
    }

    await this.repository.delete(id, tenantId);

    // ALY-40 AC-08: remove the comment's attachments (rows and objects). A storage failure never
    // blocks the comment deletion; leftover objects are reclaimed by the orphan cleanup.
    try {
      await this.storage.deleteAttachmentsForEntity(tenantId, "comment", id);
    } catch (error) {
      LoggerService.logError("Failed to delete comment attachments", {
        error: error instanceof Error ? error : new Error(String(error)),
        data: { commentId: id },
      });
    }

    // Record activity event
    this.activityEventsService
      .recordChanges({
        tenantId,
        teamId,
        entityType: existing.entity_type,
        entityId: existing.entity_id,
        userId,
        changes: [
          {
            event_type: ActivityEventType.comment_deleted,
            metadata: { comment_id: id },
          },
        ],
      })
      .catch(() => {});

    // Fire-and-forget SSE emit
    this.eventsService
      .emitEvent(tenantId, teamId, "comment.deleted", {
        comment_id: id,
        entity_type: existing.entity_type,
        entity_id: existing.entity_id,
        user_id: userId,
      })
      .catch(() => {});
  }

  /**
   * Toggle a reaction on a comment
   * If user already reacted with this emoji, remove it; otherwise add it
   */
  async toggleReaction(
    id: string,
    emoji: string,
    ctx: ProjectsRequestContext,
  ) {
    const { tenantId, userId } = ctx;
    const existing = await this.repository.findById(id, tenantId);

    if (!existing) {
      throw commentNotFound(id);
    }
    const teamId = await this.authorizeExisting(ctx, existing, ModuleAction.insert);

    const reactions = (existing.reactions as Record<string, string[]>) || {};
    const emojiUsers = reactions[emoji] || [];
    const hasReacted = emojiUsers.includes(userId);

    let comment;
    if (hasReacted) {
      comment = await this.repository.removeReaction(id, emoji, userId, tenantId);
    } else {
      comment = await this.repository.addReaction(id, emoji, userId, tenantId);
    }

    // Fire-and-forget SSE emit
    this.eventsService
      .emitEvent(tenantId, teamId, "comment.reaction", {
        comment_id: id,
        entity_type: existing.entity_type,
        entity_id: existing.entity_id,
        emoji,
        user_id: userId,
        action: hasReacted ? "removed" : "added",
      })
      .catch(() => {});

    return toCommentResponse(comment);
  }

  /**
   * ALY-15 BR-06: the team an existing comment's events go to — the target project's team for project
   * targets (flag on or off), else (an old comment on a document) the comment's own team, which must be open.
   * A comment whose target is gone or closed → COMMENT_NOT_FOUND, flag on or off (ALY-361 BR-02, D-08).
   * Flag on (D-28): projects:<action> plus membership in the project's team (or projects:manage). A
   * non-member gets COMMENT_NOT_FOUND, identical to a missing comment (AC-16); a member without the
   * action gets 403 MISSING_PERMISSION (AC-27).
   * Flag off (BR-12): no membership check (route guard and author rules only).
   */
  private async authorizeExisting(
    ctx: ProjectsRequestContext,
    existing: { id: string; entity_type: ActivityEntityType; entity_id: string; team_id: string },
    action: ModuleAction,
  ): Promise<string> {
    const entityType = existing.entity_type;
    if (!isProjectTarget(entityType)) {
      if (await isTeamDeleted(this.prisma, existing.team_id)) throw commentNotFound(existing.id);
      return existing.team_id;
    }
    let project;
    try {
      project = await this.access.resolveTargetProject(ctx, entityType, existing.entity_id);
    } catch (error) {
      if (!(error instanceof ProjectsDomainError && error.getStatus() === 404)) throw error;
      throw commentNotFound(existing.id);
    }
    await this.access.assertCanWrite(ctx, project, { entity: "comment", idOrKey: existing.id }, action);
    return project.team_id;
  }

  /**
   * Extract mentions from markdown content
   * Format: [display](mention:type:uuid)
   * Returns: [{type, id, display}]
   */
  private extractMentions(content: string): ExtractedMention[] {
    const mentionRegex = /\[([^\]]+)\]\(mention:([^:]+):([^)]+)\)/g;
    const mentions: ExtractedMention[] = [];

    let match;
    while ((match = mentionRegex.exec(content)) !== null) {
      mentions.push({
        display: match[1],
        type: match[2],
        id: match[3],
      });
    }

    return mentions;
  }
}
