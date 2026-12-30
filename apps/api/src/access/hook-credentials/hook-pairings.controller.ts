import { Body, Controller, HttpCode, HttpStatus, Post, Request, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiBody, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { AuthGuard } from "../permissions/guards/auth.guard.js";
import { ExchangeHookPairingDto } from "./dto/exchange-hook-pairing.dto.js";
import { StartHookPairingDto } from "./dto/start-hook-pairing.dto.js";
import { HookPairingsService } from "./hook-pairings.service.js";

/**
 * Hook pairing (ALY-193 D-04): the MCP starts a pairing for the delegated user; the plugin redeems it with the
 * verifier it kept. Limits (D-23): start 10 per hour per user (the delegation keys the throttler by user),
 * exchange 10 per minute per client IP (unauthenticated, so the throttler keys it by IP).
 */
@ApiTags("hook-pairings")
@Controller("hook-pairings")
export class HookPairingsController {
  constructor(private readonly service: HookPairingsService) {}

  @Post()
  @UseGuards(AuthGuard)
  @Throttle({ default: { limit: 10, ttl: 3_600_000 } })
  @HttpCode(HttpStatus.CREATED)
  @ApiBearerAuth()
  @ApiOperation({ summary: "Start a hook pairing (MCP delegation only)" })
  @ApiBody({ type: StartHookPairingDto })
  @ApiResponse({ status: 201, description: "{pairingCode, expiresAt, email, tenantName, deviceName}" })
  @ApiResponse({ status: 400, description: "VALIDATION_FAILED" })
  @ApiResponse({ status: 403, description: "HOOK_PAIRING_MCP_ONLY: the caller is not an MCP delegation" })
  @ApiResponse({ status: 429, description: "More than 10 pairing starts in an hour" })
  start(@Request() req: any, @Body() dto: StartHookPairingDto) {
    return this.service.start({ user: req.user, mcpDelegation: req.mcpDelegation }, dto);
  }

  @Post("exchange")
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: "Redeem a hook pairing for a hook credential (unauthenticated)" })
  @ApiBody({ type: ExchangeHookPairingDto })
  @ApiResponse({ status: 201, description: "{token, email, tenantName, deviceName, absoluteExpiresAt}" })
  @ApiResponse({ status: 400, description: "VALIDATION_FAILED or HOOK_PAIRING_INVALID" })
  @ApiResponse({ status: 401, description: "USER_INACTIVE, MEMBERSHIP_INACTIVE or TENANT_INACTIVE" })
  @ApiResponse({ status: 429, description: "More than 10 exchanges in a minute from one IP" })
  exchange(@Body() dto: ExchangeHookPairingDto) {
    return this.service.exchange(dto);
  }
}
