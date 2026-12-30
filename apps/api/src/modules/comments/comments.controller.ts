import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  Request,
  HttpStatus,
  HttpCode,
  UseGuards,
} from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { CommentsService } from "./comments.service.js";
import { CreateCommentDto } from "./dto/create-comment.dto.js";
import { UpdateCommentDto } from "./dto/update-comment.dto.js";
import { CommentFilterDto } from "./dto/comment-filter.dto.js";
import { ToggleReactionDto } from "./dto/toggle-reaction.dto.js";
import { buildProjectsContext } from "../projects/shared/projects-request-context.js";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import { TenantSecurityGuard } from "../../access/permissions/guards/tenant-security.guard.js";
import { PermissionsGuard } from "../../access/permissions/guards/permissions.guard.js";
import { TeamScopeGuard } from "../../access/permissions/guards/team-scope.guard.js";
import { RequirePermissions } from "../../access/permissions/decorators/permissions.decorator.js";
import { SecureByTenantId } from "../../access/permissions/decorators/security.decorator.js";
import {
  ClientModule,
  ModuleAction,
} from "../../access/permissions/access-groups/dto/create-access-group-permission.dto.js";

/**
 * Comments serve the Projects module (epics, specs, tasks) and documents: projects:<action>.
 * On project targets the service also requires membership in the project's team (ALY-15 BR-06, D-28).
 */
const RequireCommentPermission = (action: ModuleAction) =>
  RequirePermissions({ module: ClientModule.PROJECTS, action });

@Controller("comments")
@ApiTags("comments")
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
export class CommentsController {
  constructor(private readonly commentsService: CommentsService) {}

  /**
   * List comments for an entity
   */
  @Get()
  @RequireCommentPermission(ModuleAction.SELECT)
  @SecureByTenantId()
  async list(@Query() filter: CommentFilterDto, @Request() req: any) {
    const comments = await this.commentsService.listComments(
      filter,
      buildProjectsContext(req),
    );

    return {
      statusCode: HttpStatus.OK,
      message: "Comments retrieved successfully",
      data: comments,
      pagination: {
        limit: filter.limit || 30,
        offset: filter.offset || 0,
      },
    };
  }

  /**
   * Create a new comment
   */
  @Post()
  @RequireCommentPermission(ModuleAction.INSERT)
  @SecureByTenantId()
  async create(@Body() dto: CreateCommentDto, @Request() req: any) {
    const comment = await this.commentsService.createComment(
      dto,
      buildProjectsContext(req),
    );

    return {
      statusCode: HttpStatus.CREATED,
      message: "Comment created successfully",
      data: comment,
    };
  }

  /**
   * Update a comment
   */
  @Patch(":id")
  @RequireCommentPermission(ModuleAction.UPDATE)
  @SecureByTenantId()
  async update(
    @Param("id") id: string,
    @Body() dto: UpdateCommentDto,
    @Request() req: any,
  ) {
    const comment = await this.commentsService.updateComment(
      id,
      dto,
      buildProjectsContext(req),
    );

    return {
      statusCode: HttpStatus.OK,
      message: "Comment updated successfully",
      data: comment,
    };
  }

  /**
   * Resolve a comment (D-16; same permission as PATCH)
   */
  @Post(":id/resolve")
  @HttpCode(HttpStatus.OK)
  @RequireCommentPermission(ModuleAction.UPDATE)
  @SecureByTenantId()
  async resolve(@Param("id") id: string, @Request() req: any) {
    const comment = await this.commentsService.resolveComment(
      id,
      buildProjectsContext(req),
    );

    return {
      statusCode: HttpStatus.OK,
      message: "Comment resolved successfully",
      data: comment,
    };
  }

  /**
   * Unresolve a comment (D-16; same permission as PATCH)
   */
  @Post(":id/unresolve")
  @HttpCode(HttpStatus.OK)
  @RequireCommentPermission(ModuleAction.UPDATE)
  @SecureByTenantId()
  async unresolve(@Param("id") id: string, @Request() req: any) {
    const comment = await this.commentsService.unresolveComment(
      id,
      buildProjectsContext(req),
    );

    return {
      statusCode: HttpStatus.OK,
      message: "Comment unresolved successfully",
      data: comment,
    };
  }

  /**
   * Delete a comment (only the author; projects:delete, D-33)
   */
  @Delete(":id")
  @RequireCommentPermission(ModuleAction.DELETE)
  @SecureByTenantId()
  async delete(@Param("id") id: string, @Request() req: any) {
    await this.commentsService.deleteComment(
      id,
      buildProjectsContext(req),
    );

    return {
      statusCode: HttpStatus.OK,
      message: "Comment deleted successfully",
    };
  }

  /**
   * Toggle a reaction on a comment
   */
  @Post(":id/reactions")
  @RequireCommentPermission(ModuleAction.INSERT)
  @SecureByTenantId()
  async toggleReaction(
    @Param("id") id: string,
    @Body() dto: ToggleReactionDto,
    @Request() req: any,
  ) {
    const comment = await this.commentsService.toggleReaction(
      id,
      dto.emoji,
      buildProjectsContext(req),
    );

    return {
      statusCode: HttpStatus.OK,
      message: "Reaction toggled successfully",
      data: comment,
    };
  }
}
