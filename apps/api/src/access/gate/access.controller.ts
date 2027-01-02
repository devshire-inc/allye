import { Body, Controller, Headers, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { SocialCompleteDto } from './dto/social-complete.dto.js';
import { SocialCompleteService } from './social-complete.service.js';

/** The last step of a sign-up. No AuthGuard: the intent is the proof. */
@ApiTags('access')
@Controller('access')
export class AccessController {
  constructor(private readonly socialComplete: SocialCompleteService) {}

  @Post('social/complete')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Finish a sign-up',
    description:
      'Takes the single-use intent of a proved address (mailed code, Google or GitHub) and the accepted terms, and creates the account. Answers { code } for POST /api/auth/oauth/exchange when the sign-in began with a code challenge, as Google and GitHub always do; otherwise the payload of POST /api/auth/code/verify.',
  })
  @ApiResponse({ status: 201, description: '{ code }, or the signed-in session' })
  @ApiResponse({ status: 400, description: 'INTENT_EXPIRED' })
  @ApiResponse({ status: 403, description: 'SIGNUP_CLOSED or SIGNUP_EMAIL_NOT_ACCEPTED' })
  @ApiResponse({ status: 409, description: 'TERMS_VERSION_STALE, ACCESS_ALREADY_REDEEMED or SIGNUP_MAILBOX_IN_USE' })
  @ApiResponse({ status: 422, description: 'TERMS_NOT_ACCEPTED' })
  @ApiResponse({ status: 429, description: 'SIGNUP_LIMITED' })
  completeSocial(@Body() dto: SocialCompleteDto, @Req() req: Request & { correlationId?: string }, @Headers('user-agent') userAgent?: string) {
    return this.socialComplete.complete(dto, { ip: req.ip, userAgent: userAgent ?? null, correlationId: req.correlationId });
  }
}
