import { Body, Controller, Delete, Get, Header, HttpCode, Param, Post, Request, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { SecureByTenantId } from "../../../access/permissions/decorators/security.decorator.js";
import { AuthGuard } from "../../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../../access/permissions/guards/permissions.guard.js";
import { NoPermissionRequired } from "../../../access/permissions/decorators/permissions.decorator.js";
import { TeamScopeGuard } from "../../../access/permissions/guards/team-scope.guard.js";
import { TenantSecurityGuard } from "../../../access/permissions/guards/tenant-security.guard.js";
import type { KbAttachment, KbAttachmentDeleteResult, KbSignedUrl, KbSignedUrlBatch, KbUploadUrl } from "../kb.contract.js";
import { KbPrincipalService } from "../policy/kb-principal.service.js";
import { KbAttachmentsService } from "./attachments.service.js";
import { KB_DOWNLOAD_CSP, KB_NOSNIFF } from "./attachment-delivery.js";
import { KbAttachmentDownloadService } from "./download.service.js";
import { SignBatchDto } from "./dto/sign-batch.dto.js";
import { UploadUrlDto } from "./dto/upload-url.dto.js";

/**
 * `uploadUrl`, `completeUpload`, `attachmentUrl`, `signAttachments` and `deleteAttachment` rows of `KB_ROUTES` (not delegated to the MCP). Same guard stack
 * as the other kb controllers and no `Require*` decorators (D-18): the policy lives in the service in
 * the order of D-04. The `@Throttle` limits are a coarse per-IP net; the per-user bounds are the
 * in-flight slots and the upload rate of the service (the shared per-user `KbRateLimiter`, ALY-42.14).
 */
@Controller("kb")
@ApiTags("kb")
@ApiBearerAuth()
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard, TeamScopeGuard)
@NoPermissionRequired("enforced in KbPolicy via KbPrincipalService: space rules and the documentation_items action table; personal space is module-free")
export class KbAttachmentsController {
  constructor(
    private readonly principals: KbPrincipalService,
    private readonly attachments: KbAttachmentsService,
    private readonly downloads: KbAttachmentDownloadService,
  ) {}

  @Post("pages/:page/attachments/upload-url")
  @HttpCode(200)
  @SecureByTenantId()
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @ApiOperation({ summary: "Reserve an attachment and get a single-use staging upload URL (quota checked under the tenant lock)" })
  @ApiResponse({ status: 200, description: "attachment_id, upload_url, single-use token and expiry" })
  @ApiResponse({ status: 403, description: "KB_FORBIDDEN: the caller can read the page but not write" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: unknown, unreadable or trashed page" })
  @ApiResponse({ status: 422, description: "KB_INVALID_CONTENT (type, input) or KB_LIMIT_EXCEEDED (size, page, tenant or personal storage)" })
  @ApiResponse({ status: 429, description: "KB_LIMIT_EXCEEDED: upload rate, calls in flight or lock contention" })
  async uploadUrl(@Request() req: any, @Param("page") page: string, @Body() body: UploadUrlDto): Promise<KbUploadUrl> {
    return this.attachments.requestUpload(
      { tenantId: req?.user?.tenantId, userId: req?.user?.userId },
      () => this.principals.fromRequest(req),
      page,
      // Explicit pick: nothing else of the body (tenant_id included) reaches the service.
      { filename: body.filename, mime_type: body.mime_type, size_bytes: body.size_bytes },
    );
  }

  @Post("attachments/:attachment/complete")
  @HttpCode(200)
  @SecureByTenantId()
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @ApiOperation({ summary: "Verify the staged object and make the attachment ready (idempotent once ready)" })
  @ApiResponse({ status: 200, description: "The ready attachment" })
  @ApiResponse({ status: 403, description: "KB_FORBIDDEN: the caller can read the page but not write" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: unknown or unreadable attachment" })
  @ApiResponse({ status: 422, description: "KB_INVALID_CONTENT naming the rule; a mismatch deletes the object and the row" })
  @ApiResponse({ status: 429, description: "KB_LIMIT_EXCEEDED: too many calls in flight" })
  async complete(@Request() req: any, @Param("attachment") attachment: string): Promise<KbAttachment> {
    return this.attachments.complete(
      { tenantId: req?.user?.tenantId, userId: req?.user?.userId },
      () => this.principals.fromRequest(req),
      attachment,
    );
  }

  @Get("attachments/:attachment/url")
  @SecureByTenantId()
  @Throttle({ default: { limit: 600, ttl: 60000 } })
  @Header("Cache-Control", "no-store")
  @Header("X-Content-Type-Options", KB_NOSNIFF)
  @Header("Content-Security-Policy", KB_DOWNLOAD_CSP)
  @ApiOperation({ summary: "Signed URL (at most 60 seconds) of a ready attachment, authorized by its own page" })
  @ApiResponse({ status: 200, description: "id, url and expires_at; never a key or a path" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: unknown, unreadable, pending or trashed-page attachment" })
  @ApiResponse({ status: 429, description: "KB_LIMIT_EXCEEDED: rate or calls in flight" })
  async url(@Request() req: any, @Param("attachment") attachment: string): Promise<KbSignedUrl> {
    return this.downloads.url(
      { tenantId: req?.user?.tenantId, userId: req?.user?.userId },
      () => this.principals.fromRequest(req),
      attachment,
    );
  }

  @Post("pages/:page/attachments/sign")
  @HttpCode(200)
  @SecureByTenantId()
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @Header("Cache-Control", "no-store")
  @Header("X-Content-Type-Options", KB_NOSNIFF)
  @Header("Content-Security-Policy", KB_DOWNLOAD_CSP)
  @ApiOperation({ summary: "Sign up to 50 attachments of ONE page (authorized once; ready ones only)" })
  @ApiResponse({ status: 200, description: "items: id, url and expires_at per ready attachment" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: unreadable or trashed page, or an id that is not an attachment of the page" })
  @ApiResponse({ status: 422, description: "KB_INVALID_CONTENT (shape) or KB_LIMIT_EXCEEDED (more than 50 ids)" })
  @ApiResponse({ status: 429, description: "KB_LIMIT_EXCEEDED: rate or calls in flight" })
  async sign(@Request() req: any, @Param("page") page: string, @Body() body: SignBatchDto): Promise<KbSignedUrlBatch> {
    return this.downloads.signBatch(
      { tenantId: req?.user?.tenantId, userId: req?.user?.userId },
      () => this.principals.fromRequest(req),
      page,
      // Explicit pick: nothing else of the body (tenant_id included) reaches the service.
      { attachment_ids: body.attachment_ids },
    );
  }

  @Delete("attachments/:attachment")
  @HttpCode(200)
  @SecureByTenantId()
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @ApiOperation({ summary: "Delete an attachment (write on its page); references in content are left dangling" })
  @ApiResponse({ status: 200, description: "The deleted attachment id" })
  @ApiResponse({ status: 403, description: "KB_FORBIDDEN: the caller can read the page but not write" })
  @ApiResponse({ status: 404, description: "KB_NOT_FOUND: unknown, unreadable or trashed-page attachment" })
  @ApiResponse({ status: 429, description: "KB_LIMIT_EXCEEDED: too many calls in flight" })
  async remove(@Request() req: any, @Param("attachment") attachment: string): Promise<KbAttachmentDeleteResult> {
    return this.attachments.remove(
      { tenantId: req?.user?.tenantId, userId: req?.user?.userId },
      () => this.principals.fromRequest(req),
      attachment,
    );
  }
}
