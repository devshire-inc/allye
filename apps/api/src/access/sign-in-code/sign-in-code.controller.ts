import { Body, Controller, HttpCode, HttpStatus, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import type { ConfirmingCaller } from '../auth/authentication.service.js';
import { AuthGuard } from '../permissions/guards/auth.guard.js';
import { CodeConfirmService } from './code-confirm.service.js';
import { CodeSignInService } from './code-sign-in.service.js';
import { AskCodeDto, ConfirmCodeDto, VerifyCodeDto } from './dto/sign-in-code.dto.js';
import { readKnownDevice, setKnownDevice } from './known-device.cookie.js';
import { KnownDeviceService } from './known-device.service.js';

/** The general request limit counts here for everybody; the limits of codes are counted in the database by SignInCodeService. */
@ApiTags('auth')
@Controller('auth/code')
export class SignInCodeController {
  constructor(
    private readonly signIn: CodeSignInService,
    private readonly devices: KnownDeviceService,
    private readonly confirmation: CodeConfirmService,
  ) {}

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Ask for a sign-in code by mail; the same answer for every address' })
  @ApiResponse({ status: 202, description: '{ requestId, expiresAt }' })
  @ApiResponse({ status: 422, description: 'CHALLENGE_FAILED: the human check is missing, wrong, used or expired' })
  @ApiResponse({ status: 429, description: 'CODE_RATE_LIMITED: too many requests from this network' })
  @ApiResponse({ status: 503, description: 'CHALLENGE_UNAVAILABLE: the human check could not be done' })
  async ask(@Body() body: AskCodeDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const { answer, deliver } = await this.signIn.ask({
      email: body.email,
      challengeToken: body.challengeToken,
      ip: req.ip,
      deviceMark: readKnownDevice(req),
      userAgent: req.headers['user-agent'],
    });
    res.once('close', () => void deliver());
    return answer;
  }

  @Post('verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Sign in with the code; same payload as POST /auth/login, or { code } when codeChallenge is sent, or terms_required for an address without an account' })
  @ApiResponse({ status: 401, description: 'CODE_INVALID: wrong, used, expired or never sent' })
  @ApiResponse({ status: 403, description: 'INVITE_PENDING; for an address without an account SIGNUP_CLOSED or SIGNUP_EMAIL_NOT_ACCEPTED' })
  @ApiResponse({ status: 409, description: 'SIGNUP_MAILBOX_IN_USE: another spelling of the address has an account' })
  @ApiResponse({ status: 429, description: 'CODE_RATE_LIMITED or SIGNUP_LIMITED' })
  @ApiResponse({ status: 503, description: 'AUTH_UNAVAILABLE or MFA_CHECK_UNAVAILABLE: nobody was signed in' })
  async verify(@Body() body: VerifyCodeDto, @Req() req: Request & { correlationId?: string }, @Res({ passthrough: true }) res: Response) {
    const result = await this.signIn.verify({ ...body, ip: req.ip, deviceMark: readKnownDevice(req), correlationId: req.correlationId });
    if (result.signedInUserId) setKnownDevice(res, this.devices.issue(result.signedInUserId));
    return result.body;
  }

  @Post('confirm')
  @UseGuards(AuthGuard)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @ApiBearerAuth()
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Mail a code to the signed-in person, to confirm a sensitive action; web session only' })
  @ApiResponse({ status: 202, description: '{ requestId, expiresAt }' })
  @ApiResponse({ status: 403, description: 'INTERACTIVE_SESSION_REQUIRED' })
  @ApiResponse({ status: 409, description: 'SECOND_FACTOR_REQUIRED: this account confirms with its second factor' })
  async askConfirmation(@Req() req: Request & { user: ConfirmingCaller }, @Res({ passthrough: true }) res: Response) {
    const { answer, deliver } = await this.confirmation.ask(req.user, req.headers['user-agent']);
    res.once('close', () => void deliver());
    return answer;
  }

  @Post('confirm/verify')
  @UseGuards(AuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Confirm with the code: new tokens with a new time of authentication in the same session' })
  @ApiResponse({ status: 200, description: '{ accessToken, refreshToken }' })
  @ApiResponse({ status: 401, description: 'CODE_INVALID' })
  @ApiResponse({ status: 403, description: 'INTERACTIVE_SESSION_REQUIRED' })
  @ApiResponse({ status: 409, description: 'SECOND_FACTOR_REQUIRED' })
  verifyConfirmation(@Body() body: ConfirmCodeDto, @Req() req: Request & { user: ConfirmingCaller }) {
    return this.confirmation.verify(req.user, body);
  }
}
