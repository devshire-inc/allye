import {
  BadRequestException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Query,
  Request,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request as ExpressRequest } from 'express';
import { IdentityForConsentService } from './identity-for-consent.service.js';
import { OAuthGrantsService } from './oauth-grants.service.js';
import { OAuthSigningKeysService } from './oauth-signing-keys.service.js';

interface GrantInventoryRequest extends ExpressRequest {
  correlationId?: string;
  user?: { userId: string };
}

@ApiTags('oauth')
@ApiBearerAuth()
@Controller('oauth/grants')
export class OAuthGrantsController {
  constructor(
    private readonly identity: IdentityForConsentService,
    private readonly grants: OAuthGrantsService,
    private readonly signingKeys: OAuthSigningKeysService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'List MCP OAuth grants owned by the current web user' })
  @ApiResponse({ status: 200, description: 'Owned OAuth grants' })
  @ApiResponse({ status: 401, description: 'Web identity is invalid' })
  @ApiResponse({ status: 403, description: 'Browser origin is not allowed' })
  @ApiResponse({ status: 503, description: 'OAuth storage is unavailable' })
  async list(
    @Headers('authorization') authorization: string | undefined,
    @Headers('origin') origin: string | undefined,
    @Query('tenantId') tenantIdInput: unknown,
    @Query('cursor') cursorInput: unknown,
    @Query('limit') limitInput: unknown,
    @Request() request: GrantInventoryRequest,
  ) {
    const identity = await this.identity.authenticate(authorization ?? '');
    this.requireFrontendOrigin(origin, false);
    request.user = { userId: identity.userId };
    const tenantId = this.optionalIdentifier(tenantIdInput, 'tenantId');
    const cursor = this.optionalCursor(cursorInput);
    const limit = this.pageLimit(limitInput);
    return this.grants.listOwned(identity.userId, { tenantId, cursor, limit });
  }

  @Delete(':grantId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Revoke an MCP OAuth grant owned by the current web user' })
  @ApiResponse({ status: 204, description: 'Grant is revoked or was already revoked' })
  @ApiResponse({ status: 401, description: 'Web identity is invalid' })
  @ApiResponse({ status: 403, description: 'Browser origin is not allowed' })
  @ApiResponse({ status: 404, description: 'Grant is absent or belongs to another user' })
  @ApiResponse({ status: 503, description: 'OAuth storage is unavailable' })
  async revoke(
    @Headers('authorization') authorization: string | undefined,
    @Headers('origin') origin: string | undefined,
    @Param('grantId') grantIdInput: string,
    @Request() request: GrantInventoryRequest,
  ): Promise<void> {
    const identity = await this.identity.authenticate(authorization ?? '');
    this.requireFrontendOrigin(origin, true);
    request.user = { userId: identity.userId };
    const grantId = this.grantId(grantIdInput);
    await this.grants.revokeOwned(
      identity.userId,
      grantId,
      request.correlationId ?? '',
    );
  }

  private requireFrontendOrigin(origin: string | undefined, required: boolean): void {
    if (origin === undefined && !required) return;
    if (origin !== this.signingKeys.config.frontendOrigin) {
      throw new ForbiddenException('origin_forbidden');
    }
  }

  private optionalIdentifier(value: unknown, name: string): string | undefined {
    if (value === undefined) return undefined;
    if (
      typeof value !== 'string' ||
      value.length === 0 ||
      value.trim() !== value ||
      Buffer.byteLength(value) > 256 ||
      /[\x00-\x1f\x7f,]/.test(value)
    ) {
      throw new BadRequestException(`Invalid ${name}`);
    }
    return value;
  }

  private optionalCursor(value: unknown): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || value.length === 0 || value.length > 1024) {
      throw new BadRequestException('Invalid cursor');
    }
    return value;
  }

  private pageLimit(value: unknown): number {
    if (value === undefined) return 50;
    if (typeof value !== 'string' || !/^[1-9]\d{0,2}$/.test(value)) {
      throw new BadRequestException('Invalid limit');
    }
    const limit = Number(value);
    if (limit > 100) throw new BadRequestException('Invalid limit');
    return limit;
  }

  private grantId(value: string): string {
    if (
      value.length === 0 ||
      value.trim() !== value ||
      Buffer.byteLength(value) > 256 ||
      /[\x00-\x20\x7f,]/.test(value)
    ) {
      throw new NotFoundException('OAuth grant not found');
    }
    return value;
  }
}
