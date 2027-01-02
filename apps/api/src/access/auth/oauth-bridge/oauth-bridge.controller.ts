import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, Req, Res } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { OAuthExchangeDto, OAuthStartWithLinkDto } from './oauth-bridge.dto.js';
import { OB_STATE_COOKIE, obStateClearOptions, obStateCookieOptions, readCookie } from './cookie.util.js';
import { OAuthBridgeService, webOrigin } from './oauth-bridge.service.js';

/** API-owned OAuth (ALY-225 D-01 c, D-08): 20 start, 30 callback, 10 exchange per minute. */
@ApiTags('auth')
@Controller('auth/oauth')
export class OAuthBridgeController {
  constructor(private readonly oauth: OAuthBridgeService) {}

  @Get('callback')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @ApiOperation({ summary: 'Provider return: redirects to the app (or allye://) with a one-time code only' })
  @ApiResponse({ status: 302, description: 'Success: redirect carrying ?code= and nothing else' })
  @ApiResponse({ status: 303, description: 'Failure: Location /hq/login?reason=signup_closed|sign_in_failed (fixed allow-list, no provider text)' })
  async callback(
    @Query('code') code: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
    @Query('error_code') errorCode?: string,
  ) {
    // The cookie is cleared on success and on failure alike; the state record is single use anyway.
    res.clearCookie(OB_STATE_COOKIE, obStateClearOptions());
    const target = await this.oauth.callback(readCookie(req.headers.cookie, OB_STATE_COOKIE), code, errorCode);
    if (typeof target !== 'string') {
      // Only the allow-listed reason leaves the API (BR-01, BR-02); never provider text.
      const login = new URL('/hq/login', webOrigin());
      login.searchParams.set('reason', target.reason);
      res.redirect(HttpStatus.SEE_OTHER, login.toString());
      return;
    }
    res.redirect(HttpStatus.FOUND, target);
  }

  @Get(':provider/start')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @ApiOperation({ summary: 'Start a social sign-in: sets the __Host-ob_state cookie and redirects to the provider' })
  @ApiResponse({ status: 302, description: 'Redirect to the provider' })
  @ApiResponse({ status: 400, description: 'OAUTH_REDIRECT_NOT_ALLOWED or an invalid code_challenge' })
  async start(
    @Param('provider') provider: string,
    @Query("code_challenge") codeChallenge: string | undefined,
    @Query("target") target: string | undefined,
    @Query("redirect") redirect: string | undefined,
    @Res() res: Response,
  ) {
    const { providerUrl, stateId } = await this.oauth.start({
      provider,
      codeChallenge,
      target,
      redirect,
    });
    res.cookie(OB_STATE_COOKIE, stateId, obStateCookieOptions());
    res.redirect(HttpStatus.FOUND, providerUrl);
  }

  @Post(':provider/start-with-link')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Start a social sign-in from an access link: the link goes in the body, only its hash is stored' })
  @ApiResponse({ status: 200, description: '{ authorizationUrl }; sets the __Host-ob_state cookie' })
  @ApiResponse({ status: 400, description: 'OAUTH_REDIRECT_NOT_ALLOWED, an invalid code_challenge or LINK_INVALID_TYPE' })
  @ApiResponse({ status: 410, description: 'LINK_EXPIRED' })
  async startWithLink(
    @Param('provider') provider: string,
    @Query("code_challenge") codeChallenge: string | undefined,
    @Query("target") target: string | undefined,
    @Query("redirect") redirect: string | undefined,
    @Body() body: OAuthStartWithLinkDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { providerUrl, stateId } = await this.oauth.start({
      provider,
      codeChallenge,
      target,
      redirect,
      linkToken: body.linkToken,
    });
    res.cookie(OB_STATE_COOKIE, stateId, obStateCookieOptions());
    return { authorizationUrl: providerUrl };
  }

  @Post('exchange')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Redeem the one-time code with the PKCE verifier; same payload as POST /auth/login (joinPass included), or terms_required for an email with no account' })
  @ApiResponse({ status: 400, description: 'OAUTH_CODE_INVALID, or INTENT_EXPIRED: start again' })
  @ApiResponse({ status: 403, description: 'SIGNUP_CLOSED or SIGNUP_EMAIL_NOT_ACCEPTED' })
  @ApiResponse({ status: 409, description: 'SIGNUP_MAILBOX_IN_USE' })
  @ApiResponse({ status: 429, description: 'SIGNUP_LIMITED' })
  exchange(@Body() body: OAuthExchangeDto, @Req() req: Request & { correlationId?: string }) {
    return this.oauth.exchange(body.code, body.codeVerifier, req.correlationId, body.inviteLinkToken, req.ip);
  }
}
