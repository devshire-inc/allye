import { Body, Controller, Headers, HttpCode, HttpStatus, Post, Res } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { AccessLinkService } from './access-link.service.js';
import { InspectLinkDto } from './dto/inspect-link.dto.js';
import { RedeemDto } from './dto/redeem.dto.js';
import { SocialCompleteDto } from './dto/social-complete.dto.js';
import { RedeemService } from './redeem.service.js';
import { SocialCompleteService } from './social-complete.service.js';

/** Public gated-access endpoints (ALY-243). No AuthGuard: the link token is the proof. */
@ApiTags('access')
@Controller('access')
export class AccessController {
  constructor(
    private readonly links: AccessLinkService,
    private readonly redeemService: RedeemService,
    private readonly socialComplete: SocialCompleteService,
  ) {}

  @Post('link/inspect')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Inspect an access link', description: 'Returns the email and current terms versions for a valid access link; does not consume it.' })
  @ApiResponse({ status: 200, description: '{ email, termsVersion, privacyVersion }' })
  @ApiResponse({ status: 400, description: 'LINK_INVALID_TYPE' })
  @ApiResponse({ status: 403, description: 'ACCESS_REVOKED' })
  @ApiResponse({ status: 409, description: 'LINK_USED' })
  @ApiResponse({ status: 410, description: 'LINK_EXPIRED' })
  async inspect(@Body() dto: InspectLinkDto) {
    return this.links.inspect(dto.linkToken);
  }

  @Post('redeem')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Redeem an access link',
    description: 'Creates the account (tenant, team, user, Free subscription, terms records) from a valid access link. Returns no session; the person then logs in.',
  })
  @ApiResponse({ status: 201, description: '{ created: true, email }' })
  @ApiResponse({ status: 400, description: 'LINK_INVALID_TYPE or validation (password policy)' })
  @ApiResponse({ status: 403, description: 'ACCESS_REVOKED' })
  @ApiResponse({ status: 409, description: 'LINK_USED, ACCESS_ALREADY_REDEEMED or TERMS_VERSION_STALE' })
  @ApiResponse({ status: 410, description: 'LINK_EXPIRED' })
  @ApiResponse({ status: 422, description: 'TERMS_NOT_ACCEPTED' })
  async redeem(@Body() dto: RedeemDto, @Headers('user-agent') userAgent?: string) {
    return this.redeemService.redeem(dto, { userAgent: userAgent ?? null });
  }

  @Post('social/complete')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Complete a social signup',
    description:
      'Consumes the single-use intent from the social exchange, checks the terms, and creates the account (or queues the person when the wave is full). The returned code is exchanged at POST /api/auth/oauth/exchange.',
  })
  @ApiResponse({ status: 201, description: '{ code }' })
  @ApiResponse({ status: 200, description: "{ outcome: 'queued', message }" })
  @ApiResponse({ status: 400, description: 'INTENT_EXPIRED' })
  @ApiResponse({ status: 409, description: 'TERMS_VERSION_STALE or ACCESS_ALREADY_REDEEMED' })
  @ApiResponse({ status: 422, description: 'TERMS_NOT_ACCEPTED' })
  async completeSocial(
    @Body() dto: SocialCompleteDto,
    @Res({ passthrough: true }) res: { status: (code: number) => unknown },
    @Headers('user-agent') userAgent?: string,
  ) {
    const result = await this.socialComplete.complete(dto, { userAgent: userAgent ?? null });
    if (result.outcome === 'queued') {
      res.status(HttpStatus.OK);
      return result;
    }
    return { code: result.code };
  }
}
