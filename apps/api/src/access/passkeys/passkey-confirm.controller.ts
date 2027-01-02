import { Body, Controller, HttpCode, HttpStatus, Post, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import type { ConfirmingCaller } from '../auth/authentication.service.js';
import { AuthGuard } from '../permissions/guards/auth.guard.js';
import { PasskeyAnswerDto } from './dto/passkey.dto.js';
import { FlatAnswerInterceptor } from './flat-answer.interceptor.js';
import { PasskeyConfirmService } from './passkey-confirm.service.js';
import { PasskeysOnGuard } from './passkeys-on.guard.js';

@ApiTags('auth')
@ApiBearerAuth()
@Controller('auth/passkeys/confirm')
@UseGuards(PasskeysOnGuard, AuthGuard)
export class PasskeyConfirmController {
  constructor(private readonly confirmation: PasskeyConfirmService) {}

  @Post('options')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Open a confirmation with a passkey of the signed-in person; web session only' })
  @ApiResponse({ status: 200, description: '{ requestId, options }' })
  @ApiResponse({ status: 403, description: 'INTERACTIVE_SESSION_REQUIRED' })
  @ApiResponse({ status: 404, description: 'PASSKEYS_DISABLED, or PASSKEY_NOT_FOUND: the person has none' })
  options(@Req() req: Request & { user: ConfirmingCaller }) {
    return this.confirmation.open(req.user);
  }

  @Post('verify')
  @UseInterceptors(FlatAnswerInterceptor)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Confirm with the answer of the device: new tokens with both times new, in the same session' })
  @ApiResponse({ status: 200, description: '{ accessToken, refreshToken }' })
  @ApiResponse({ status: 401, description: 'PASSKEY_INVALID' })
  @ApiResponse({ status: 403, description: 'INTERACTIVE_SESSION_REQUIRED' })
  @ApiResponse({ status: 404, description: 'PASSKEYS_DISABLED' })
  verify(@Body() body: PasskeyAnswerDto, @Req() req: Request & { user: ConfirmingCaller }) {
    return this.confirmation.verify(req.user, body);
  }
}
