import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { getClientIp } from '../../common/client-ip/client-ip.context.js';
import { AuthGuard } from '../permissions/guards/auth.guard.js';
import { InviteCodeRedeemDto } from './dto/invite-code-redeem.dto.js';
import { InviteCodesService } from './invite-codes.service.js';

/** Invite codes (ALY-247.6, D-21): the list needs a session; redeem is public with per-route and per-IP limits. */
@ApiTags('access')
@Controller('access')
export class InviteCodesController {
  constructor(private readonly invites: InviteCodesService) {}

  @Get('invite-codes')
  @UseGuards(AuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List my invite codes', description: 'Exactly 3 codes for an active user, created on first read.' })
  @ApiResponse({ status: 200, description: "{ max: 3, codes: [{ code, status: 'available'|'used', usedAt }] }" })
  @ApiResponse({ status: 403, description: 'The user is not active' })
  async list(@Req() req: any) {
    return this.invites.list(req.user.userId);
  }

  @Post('invite-code/redeem')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Redeem an invite code',
    description:
      'Public. 202 with the waitlist message for every accepted request (approved, pending, or nothing to do); 422 INVITE_CODE_INVALID for an invalid, used, unknown or inactive-owner code; 429 per IP.',
  })
  @ApiBody({ type: InviteCodeRedeemDto })
  @ApiResponse({ status: 202, description: '{ message }' })
  @ApiResponse({ status: 422, description: 'INVITE_CODE_INVALID' })
  @ApiResponse({ status: 429, description: 'Too many attempts from this network' })
  async redeem(@Body() dto: InviteCodeRedeemDto, @Res() res: Response): Promise<void> {
    const result = await this.invites.redeem(dto, getClientIp());
    res.status(HttpStatus.ACCEPTED).json(result);
  }
}
