import { Body, Controller, Get, HttpCode, HttpStatus, Post, Request, Res, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import type { Response } from "express";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import { AcceptTermsDto } from "./dto/accept-terms.dto.js";
import { TermsService, type TermsVersions } from "./terms.service.js";

/**
 * Terms of Use and Privacy consent endpoints (ALY-241). One class with two full paths: the public versions read
 * and the authenticated accept. Accept is a human action: it is never PAT or MCP delegated and needs no sudo.
 */
@ApiTags("terms")
@Controller()
export class TermsController {
  constructor(private readonly terms: TermsService) {}

  @Get("legal/versions")
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @ApiOperation({ summary: "Current Terms of Use and Privacy Policy versions (public)" })
  @ApiResponse({ status: 200, description: "{terms, privacy}" })
  versions(): TermsVersions {
    return this.terms.getCurrentVersions();
  }

  @Post("auth/terms/accept")
  @UseGuards(AuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({ summary: "Accept the current Terms of Use and Privacy Policy (idempotent)" })
  @ApiResponse({ status: 200, description: "{termsAcceptanceRequired:false}" })
  @ApiResponse({ status: 409, description: "TERMS_VERSION_STALE with the current versions" })
  @ApiResponse({ status: 422, description: "TERMS_NOT_ACCEPTED with the current versions" })
  async accept(
    @Request() req: any,
    @Body() body: AcceptTermsDto,
    @Res({ passthrough: true }) res: Pick<Response, "setHeader">,
  ): Promise<{ termsAcceptanceRequired: false }> {
    // A body without versions is "acceptance missing" (422); stale versions are 409 (BR-09). Both write nothing.
    this.terms.assertCurrentPayload({
      acceptedTerms: Boolean(body?.termsVersion && body?.privacyVersion),
      termsVersion: body?.termsVersion,
      privacyVersion: body?.privacyVersion,
    });
    const userAgent = req.headers?.["user-agent"];
    await this.terms.record(req.user.userId, this.terms.getCurrentVersions(), req.user.tenantId, typeof userAgent === "string" ? userAgent : undefined);
    res.setHeader("Cache-Control", "no-store");
    return { termsAcceptanceRequired: false };
  }
}
