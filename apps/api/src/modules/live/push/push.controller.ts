import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Post, Request, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { AuthGuard } from "../../../access/permissions/guards/auth.guard.js";
import { LiveInteractiveSessionGuard } from "../requests/session-class.guard.js";
import { PushSubscribeDto, PushUnsubscribeDto } from "./dto/push-subscription.dto.js";
import { LivePushService } from "./push.service.js";

/**
 * Live web push, owner side (ALY-268.9; AC-14, AC-22, D-10; ALY-274.2 AC-05..AC-10, D-07). First-party interactive session only (principal jwt): a PAT, an MCP
 * delegation, a hook credential and an execution token are refused with interactive_session_required. Not hook-allowlisted, PAT
 * deny, not MCP-delegated. Every subscription belongs to `req.user.userId`; nothing from the body names a user.
 */
@ApiTags("live")
@ApiBearerAuth()
@UseGuards(AuthGuard, LiveInteractiveSessionGuard)
@Controller("live/push")
export class LivePushController {
  constructor(private readonly service: LivePushService) {}

  @Get("vapid-key")
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @ApiOperation({ summary: "The public VAPID key for web push (owner, interactive session only)" })
  @ApiResponse({ status: 200, description: "{key} (inside the API envelope's data)" })
  @ApiResponse({ status: 403, description: "interactive_session_required" })
  @ApiResponse({ status: 404, description: "push_not_configured" })
  vapidKey(): { key: string } {
    return this.service.vapidKey();
  }

  @Post("subscriptions")
  @HttpCode(HttpStatus.NO_CONTENT)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: "Register or refresh a web push subscription of the caller: idempotent upsert and heartbeat (owner, interactive session only)" })
  @ApiResponse({ status: 204, description: "No body; the same endpoint again refreshes the keys and last_ok_at; at 10 subscriptions the least recently confirmed is evicted" })
  @ApiResponse({ status: 400, description: "VALIDATION_FAILED (shape, endpoint over 2048 characters) or invalid_subscription (scheme, host, port, userinfo, keys, DNS, or an endpoint held by another user, with the same body)" })
  @ApiResponse({ status: 403, description: "interactive_session_required" })
  @ApiResponse({ status: 404, description: "push_not_configured" })
  subscribe(@Request() req: any, @Body() body: PushSubscribeDto): Promise<void> {
    return this.service.subscribe(req.user.userId, body);
  }

  @Delete("subscriptions")
  @HttpCode(HttpStatus.NO_CONTENT)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: "Remove the caller's own web push subscription for an endpoint; idempotent (owner, interactive session only)" })
  @ApiResponse({ status: 204, description: "No body, also when the caller has no such subscription" })
  @ApiResponse({ status: 400, description: "VALIDATION_FAILED or invalid_subscription (not an https URL)" })
  @ApiResponse({ status: 403, description: "interactive_session_required" })
  unsubscribe(@Request() req: any, @Body() body: PushUnsubscribeDto): Promise<void> {
    return this.service.unsubscribe(req.user.userId, body);
  }
}
