import {
  Controller,
  Get,
  Post,
  Delete,
  Body,
  Param,
  Query,
  Header,
  HttpCode,
  Res,
  ParseEnumPipe,
  ParseUUIDPipe,
  Request,
  ForbiddenException,
  HttpException,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { StorageService } from './storage.service.js';
import { SigningRateLimiter } from './storage-rate-limiter.js';
import { CreateSignedUrlDto } from './dto/create-signed-url.dto.js';
import { CreateAttachmentDto } from './dto/create-attachment.dto.js';
import { SignAttachmentsDto } from './dto/sign-attachments.dto.js';
import { AuthGuard } from '../../access/permissions/guards/auth.guard.js';
import { TenantSecurityGuard } from '../../access/permissions/guards/tenant-security.guard.js';
import { NoPermissionRequired } from '../../access/permissions/decorators/permissions.decorator.js';
import { SecureByTenantId } from '../../access/permissions/decorators/security.decorator.js';
import { buildProjectsContext } from '../projects/shared/projects-request-context.js';
import { PermissionsGuard } from '../../access/permissions/guards/permissions.guard.js';

/** ALY-219 D-11: delivery responses are never cached, sniffed or leaked through the referrer. */
const DELIVERY_HEADERS = {
  cacheControl: 'no-store',
  nosniff: 'nosniff',
  referrer: 'no-referrer',
} as const;

const ATTACHMENT_ENTITY_TYPES = { comment: 'comment', epic: 'epic', spec: 'spec', task: 'task' } as const;

@Controller('storage')
@ApiTags('storage')
@UseGuards(AuthGuard, TenantSecurityGuard, PermissionsGuard)
@NoPermissionRequired('storage authorizes in StorageService (tenant scope and entity access); no RBAC module permission (ALY-223 D-04)')
export class StorageController {
  /** Per-instance, in-memory signing limiter (ALY-40 D-07); see storage-rate-limiter.ts. */
  private readonly signingLimiter = new SigningRateLimiter();

  constructor(private readonly storageService: StorageService) {}

  @Post('signed-upload-url')
  @SecureByTenantId()
  async createSignedUploadUrl(
    @Body() dto: CreateSignedUrlDto,
    @Request() req: any,
  ) {
    const ctx = buildProjectsContext(req);
    if (!ctx.tenantId || !ctx.userId) throw new ForbiddenException('storage.forbidden');
    if (!this.signingLimiter.consume(ctx.tenantId, ctx.userId)) {
      throw new HttpException('storage.rate_limited', HttpStatus.TOO_MANY_REQUESTS);
    }
    const result = await this.storageService.createSignedUploadUrl(ctx, dto);

    return {
      statusCode: HttpStatus.OK,
      message: 'Signed upload URL created',
      data: result,
    };
  }

  @Post('attachments')
  @SecureByTenantId()
  async createAttachment(
    @Body() dto: CreateAttachmentDto,
    @Request() req: any,
  ) {
    const attachment = await this.storageService.createAttachment(
      buildProjectsContext(req),
      dto,
    );

    return {
      statusCode: HttpStatus.CREATED,
      message: 'Attachment created',
      data: attachment,
    };
  }

  @Get('attachments')
  @SecureByTenantId()
  async listAttachments(
    @Query('entityType', new ParseEnumPipe(ATTACHMENT_ENTITY_TYPES)) entityType: string,
    @Query('entityId', new ParseUUIDPipe()) entityId: string,
    @Request() req: any,
  ) {
    const attachments = await this.storageService.listAttachments(
      buildProjectsContext(req),
      entityType,
      entityId,
    );

    return {
      statusCode: HttpStatus.OK,
      message: 'Attachments retrieved',
      data: attachments,
    };
  }

  @Delete('attachments/:id')
  @SecureByTenantId()
  async deleteAttachment(
    @Param('id') id: string,
    @Request() req: any,
  ) {
    await this.storageService.deleteAttachment(buildProjectsContext(req), id);

    return {
      statusCode: HttpStatus.OK,
      message: 'Attachment deleted',
    };
  }

  /** Declared after the static `attachments` routes so `GET /storage/attachments` keeps listing. */
  @Post('sign')
  @HttpCode(HttpStatus.OK)
  @SecureByTenantId()
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @Header('Cache-Control', DELIVERY_HEADERS.cacheControl)
  @Header('X-Content-Type-Options', DELIVERY_HEADERS.nosniff)
  @Header('Referrer-Policy', DELIVERY_HEADERS.referrer)
  async signAttachments(@Body() dto: SignAttachmentsDto, @Request() req: any) {
    const items = await this.storageService.signAttachments(buildProjectsContext(req), dto.ids);

    // The global ResponseEnvelopeInterceptor adds the outer `data`, so clients read `data.items` (ALY-219 D-02).
    return { items };
  }

  /**
   * The redirect is written on the response directly: a returned `{ url }` would be wrapped by the global
   * ResponseEnvelopeInterceptor before `@Redirect()` reads it, and Location would be empty.
   */
  @Get(':id')
  @SecureByTenantId()
  @Throttle({ default: { limit: 600, ttl: 60000 } })
  async deliverAttachment(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Request() req: any,
    @Res() res: Response,
  ): Promise<void> {
    const signed = await this.storageService.signAttachment(buildProjectsContext(req), id);

    res.setHeader('Cache-Control', DELIVERY_HEADERS.cacheControl);
    res.setHeader('X-Content-Type-Options', DELIVERY_HEADERS.nosniff);
    res.setHeader('Referrer-Policy', DELIVERY_HEADERS.referrer);
    res.redirect(HttpStatus.FOUND, signed.url);
  }
}
