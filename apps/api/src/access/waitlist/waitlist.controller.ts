import { Body, Controller, HttpCode, HttpStatus, Post, Res, UseFilters } from "@nestjs/common";
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import type { Response } from "express";
import { getClientIp } from "../../common/client-ip/client-ip.context.js";
import { JoinWaitlistDto } from "./dto/join-waitlist.dto.js";
import { WaitlistErrorFilter } from "./waitlist-error.filter.js";
import { WAITLIST_NEUTRAL_MESSAGE, WaitlistService } from "./waitlist.service.js";

/**
 * Public email-only waitlist (ALY-237 D-40). No guard, no principal, no cookie. The route throttle (5/min per IP,
 * D-43) is a guard, so it runs before the handler and any database write.
 */
@ApiTags("waitlist")
@UseFilters(WaitlistErrorFilter)
@Controller("waitlist")
export class WaitlistController {
  constructor(private readonly waitlist: WaitlistService) {}

  @Post()
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: "Join the waitlist",
    description:
      "Public. Always answers the same 202 whether the email is new, already listed, registered, rejected or throttled per email; 422 only for a malformed address; 429 only for the per-IP cap.",
  })
  @ApiBody({ type: JoinWaitlistDto })
  @ApiResponse({ status: 202, description: "Accepted", schema: { example: { message: WAITLIST_NEUTRAL_MESSAGE } } })
  @ApiResponse({ status: 422, description: "EMAIL_INVALID" })
  @ApiResponse({ status: 429, description: "Too many attempts from this network" })
  @ApiResponse({ status: 503, description: "The waitlist is temporarily unavailable" })
  // ALY-237: typed as a plain object so the global ValidationPipe cannot answer 400 first and extra fields cannot
  // change the answer; the service validates the email (422). The reply is written directly (exactly {message}),
  // which also keeps the success body out of the response envelope (timestamp, request id, duration), so every
  // outcome is byte-identical.
  async join(@Body() body: Record<string, unknown> | undefined, @Res() res: Response): Promise<void> {
    const email = body !== null && typeof body === "object" && !Array.isArray(body) ? body.email : undefined;
    const result = await this.waitlist.join(email, getClientIp());
    res.status(HttpStatus.ACCEPTED).json(result);
  }
}
