import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import type { ConfirmingCaller } from '../auth/authentication.service.js';
import { AuthGuard } from '../permissions/guards/auth.guard.js';
import { PasskeyNameDto, PasskeyRegistrationDto } from './dto/passkey.dto.js';
import { FlatAnswerInterceptor } from './flat-answer.interceptor.js';
import { PasskeysOnGuard } from './passkeys-on.guard.js';
import { PasskeysService } from './passkeys.service.js';

type WebRequest = Request & { user: ConfirmingCaller };

/** The own passkeys of the signed-in person; web session only. */
@ApiTags('auth')
@ApiBearerAuth()
@Controller('auth/passkeys')
@UseGuards(PasskeysOnGuard, AuthGuard)
export class PasskeysController {
  constructor(private readonly passkeys: PasskeysService) {}

  @Get()
  @ApiOperation({ summary: 'List the own passkeys' })
  @ApiResponse({ status: 200, description: '[{ id, name, createdAt, lastUsedAt, synced }]' })
  list(@Req() req: WebRequest) {
    return this.passkeys.list(req.user);
  }

  @Post('registration/options')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Open the registration of a passkey; needs a confirmation of the last 5 minutes' })
  @ApiResponse({ status: 200, description: '{ requestId, options }' })
  @ApiResponse({ status: 403, description: 'REAUTH_REQUIRED, EMAIL_NOT_CONFIRMED or INTERACTIVE_SESSION_REQUIRED' })
  @ApiResponse({ status: 409, description: 'PASSKEY_LIMIT' })
  openRegistration(@Req() req: WebRequest) {
    return this.passkeys.openRegistration(req.user);
  }

  @Post('registration/verify')
  @UseInterceptors(FlatAnswerInterceptor)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @ApiOperation({ summary: 'Store the passkey that the device made; after REAUTH_REQUIRED the same answer can be sent again' })
  @ApiResponse({ status: 201, description: '{ id, name, createdAt, lastUsedAt, synced }' })
  @ApiResponse({ status: 401, description: 'PASSKEY_INVALID' })
  @ApiResponse({ status: 403, description: 'REAUTH_REQUIRED, EMAIL_NOT_CONFIRMED or INTERACTIVE_SESSION_REQUIRED' })
  @ApiResponse({ status: 409, description: 'PASSKEY_LIMIT or PASSKEY_ALREADY_REGISTERED' })
  register(@Body() body: PasskeyRegistrationDto, @Req() req: WebRequest) {
    return this.passkeys.register(req.user, body);
  }

  @Patch(':id')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({ summary: 'Rename a passkey; needs a confirmation of the last 5 minutes' })
  @ApiResponse({ status: 403, description: 'REAUTH_REQUIRED or INTERACTIVE_SESSION_REQUIRED' })
  @ApiResponse({ status: 404, description: 'PASSKEY_NOT_FOUND' })
  rename(@Param('id', new ParseUUIDPipe()) id: string, @Body() body: PasskeyNameDto, @Req() req: WebRequest) {
    return this.passkeys.rename(req.user, id, body.name);
  }

  @Delete(':id')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Remove a passkey; needs a confirmation of the last 5 minutes. Open sign-ins go on' })
  @ApiResponse({ status: 403, description: 'REAUTH_REQUIRED or INTERACTIVE_SESSION_REQUIRED' })
  @ApiResponse({ status: 404, description: 'PASSKEY_NOT_FOUND' })
  @ApiResponse({ status: 409, description: 'PASSKEY_LAST_FACTOR: an organization requires two steps and this is the last proof' })
  remove(@Param('id', new ParseUUIDPipe()) id: string, @Req() req: WebRequest) {
    return this.passkeys.remove(req.user, id);
  }
}
