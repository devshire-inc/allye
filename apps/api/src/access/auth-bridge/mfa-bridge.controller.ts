import { Body, Controller, Delete, Get, Headers, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Request, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { AuthGuard } from '../permissions/guards/auth.guard.js';
import { MfaBridgeService } from './mfa-bridge.service.js';
import { MFA_TICKET_INVALID, MFA_TICKET_INVALID_MESSAGE } from './mfa-ticket.service.js';
import { bridgeError } from './auth-bridge.types.js';
import { MfaTicketDto, MfaUnenrollDto, MfaVerifyDto, MfaVerifyEnrollmentDto } from './dto/mfa-bridge.dto.js';

/** 5 per minute on every endpoint (ALY-225 D-08, AC-22). Tickets are opaque; no Supabase token is ever returned (BR-04). */
@ApiTags('auth')
@Controller('auth/mfa')
export class MfaBridgeController {
  constructor(private readonly mfa: MfaBridgeService) {}

  @Post('enroll')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Enroll a TOTP factor with a setup or sudo mfaTicket' })
  @ApiResponse({ status: 200, description: 'Factor id with the authenticator secret, QR code and URI' })
  @ApiResponse({ status: 401, description: 'MFA_TICKET_INVALID' })
  enroll(@Body() body: MfaTicketDto) {
    return this.mfa.enroll(body.mfaTicket);
  }

  @Post('verify-enrollment')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify the first TOTP code of an enrolled factor' })
  @ApiResponse({ status: 401, description: 'MFA_TICKET_INVALID or MFA_CODE_INVALID' })
  @ApiResponse({ status: 429, description: 'MFA_LOCKED' })
  verifyEnrollment(@Body() body: MfaVerifyEnrollmentDto) {
    return this.mfa.verifyEnrollment(body.mfaTicket, body.factorId, body.code);
  }

  @Post('verify')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify a TOTP code with a login_mfa or sudo mfaTicket' })
  @ApiResponse({ status: 401, description: 'MFA_TICKET_INVALID or MFA_CODE_INVALID' })
  @ApiResponse({ status: 429, description: 'MFA_LOCKED' })
  verify(@Body() body: MfaVerifyDto) {
    return this.mfa.verify(body.mfaTicket, body.factorId, body.code);
  }

  @Get('factors')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @ApiOperation({ summary: 'List the MFA factors of the ticket user (header x-mfa-ticket)' })
  factors(@Headers('x-mfa-ticket') mfaTicket?: string) {
    return this.mfa.factors(this.requireTicket(mfaTicket));
  }

  @Delete('factors/:id')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Remove a factor; a verified one needs a prior verify on the same ticket' })
  unenroll(
    @Param('id', new ParseUUIDPipe()) factorId: string,
    @Body() body: MfaUnenrollDto,
    @Headers('x-mfa-ticket') header?: string,
  ) {
    return this.mfa.unenroll(this.requireTicket(body?.mfaTicket ?? header), factorId);
  }

  @Post('sudo-start')
  @UseGuards(AuthGuard)
  @ApiBearerAuth()
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Start a step-up: returns a sudo mfaTicket for the signed-in user (confirmed email only)' })
  @ApiResponse({ status: 403, description: 'Email not confirmed or not an interactive session' })
  sudoStart(@Request() req: any) {
    return this.mfa.sudoStart(req.user);
  }

  private requireTicket(value: unknown): string {
    if (typeof value !== 'string' || value === '') {
      throw bridgeError(HttpStatus.UNAUTHORIZED, MFA_TICKET_INVALID, MFA_TICKET_INVALID_MESSAGE);
    }
    return value;
  }
}
