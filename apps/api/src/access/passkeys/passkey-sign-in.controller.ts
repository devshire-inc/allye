import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { PasskeySignInDto } from './dto/passkey.dto.js';
import { FlatAnswerInterceptor } from './flat-answer.interceptor.js';
import { PasskeySignInService } from './passkey-sign-in.service.js';
import { PasskeysOnGuard } from './passkeys-on.guard.js';

/** Before anybody is signed in. Until a passkey is proved, no answer tells anything about an account. */
@ApiTags('auth')
@Controller('auth/passkeys')
export class PasskeySignInController {
  constructor(private readonly signIn: PasskeySignInService) {}

  @Get('availability')
  @ApiOperation({ summary: 'Whether this server has passkeys' })
  @ApiResponse({ status: 200, description: '{ enabled }' })
  availability() {
    return this.signIn.availability();
  }

  @Post('sign-in/options')
  @UseGuards(PasskeysOnGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Open a sign-in with a passkey; the same answer for everybody' })
  @ApiResponse({ status: 200, description: '{ requestId, options }' })
  @ApiResponse({ status: 404, description: 'PASSKEYS_DISABLED' })
  options() {
    return this.signIn.open();
  }

  @Post('sign-in/verify')
  @UseGuards(PasskeysOnGuard)
  @UseInterceptors(FlatAnswerInterceptor)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Sign in with the answer of the device; same payload as POST /auth/login, or { joinPass }' })
  @ApiResponse({ status: 401, description: 'PASSKEY_INVALID, or the refusal of an account or membership that is not active' })
  @ApiResponse({ status: 404, description: 'PASSKEYS_DISABLED' })
  @ApiResponse({ status: 503, description: 'AUTH_UNAVAILABLE: nobody was signed in' })
  verify(@Body() body: PasskeySignInDto, @Req() req: Request & { correlationId?: string }) {
    return this.signIn.verify(body, req.correlationId);
  }
}
