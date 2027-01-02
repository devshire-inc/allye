import { Controller, HttpCode, HttpException, HttpStatus, Post, Req, UnauthorizedException } from "@nestjs/common";
import { ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { SkipThrottle } from "@nestjs/throttler";
import type { Request } from "express";
import { LoggerService } from "../../common/logging/logger.service.js";
import { InvalidStatementError } from "./entitlement-statement.js";
import { EntitlementService, type AppliedRevision } from "./entitlement.service.js";
import { RefusedStatementLimiter } from "./refused-statement-limiter.js";

/** Takes the signed statements of the billing service. There is no session: the signature is the proof (ALY-380 D-142). */
@ApiTags("billing")
@Controller("entitlements")
export class EntitlementController {
  constructor(
    private readonly entitlements: EntitlementService,
    private readonly refused: RefusedStatementLimiter,
  ) {}

  // The general limit does not apply: it would also count the valid statements of the service, which all come from one address.
  @Post()
  @SkipThrottle()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Apply a signed statement of the billing service" })
  @ApiResponse({ status: 200, description: "The revision the API has now" })
  @ApiResponse({ status: 401, description: "The statement is not valid; nothing changed" })
  @ApiResponse({ status: 404, description: "No billing on this server, or ORGANIZATION_NOT_FOUND" })
  @ApiResponse({ status: 409, description: "ENTITLEMENT_NOT_MANAGED: an operator set the plan" })
  @ApiResponse({ status: 429, description: "Too many refused statements from this address" })
  async receive(@Req() request: Request): Promise<AppliedRevision> {
    try {
      // read from the request: fields that a later version of the service adds are ignored, not refused
      return await this.entitlements.apply((request.body as { statement?: unknown } | undefined)?.statement);
    } catch (error) {
      if (!(error instanceof InvalidStatementError)) throw error;
      const wait = this.refused.count(request.ip);
      if (wait !== null) {
        const tooMany = new HttpException({ code: "TOO_MANY_REFUSED_STATEMENTS", message: "Too many refused statements. Try again later." }, HttpStatus.TOO_MANY_REQUESTS);
        throw Object.assign(tooMany, { headers: { "Retry-After": String(wait) } });
      }
      LoggerService.logError("entitlement.rejected", { service: "EntitlementController", data: { reason: error.fault } });
      throw new UnauthorizedException({ code: "ENTITLEMENT_NOT_VALID", message: "The statement is not valid." });
    }
  }
}
