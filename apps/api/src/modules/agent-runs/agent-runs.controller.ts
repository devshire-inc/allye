import { Body, Controller, HttpCode, HttpStatus, Post, Request, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import { AgentRunsService, type AgentRunPrincipal, type IngestResult } from "./agent-runs.service.js";
import type { IngestEventsDto } from "./dto/ingest-events.dto.js";
import { createIngestValidationPipe } from "./dto/ingest-validation.pipe.js";
import { HookOnlyGuard } from "./hook-only.guard.js";

/**
 * Agent runs ingest (ALY-201): metadata-only session reports from a paired device. Hook credential only
 * (scope agent_runs:write, enforced by the allowlist), never MCP-delegated, no sudo, not audited (no body is
 * stored or logged beyond its byte count). There is deliberately no read endpoint here.
 */
@ApiTags("agent-runs")
@ApiBearerAuth()
@UseGuards(AuthGuard, HookOnlyGuard)
@Controller("agent-runs")
export class AgentRunsController {
  constructor(private readonly service: AgentRunsService) {}

  @Post("events")
  @HttpCode(HttpStatus.ACCEPTED)
  // BR-16, D-15, ALY-216 D-12: 360 a minute per user in the `ingest:<userId>` bucket, apart from the shared bucket.
  @Throttle({ default: { limit: 360, ttl: 60_000 } })
  @ApiOperation({ summary: "Report a batch of agent session events (paired device credential only, 16 KB max)" })
  @ApiResponse({ status: 202, description: "{accepted, ignored, dropped, shortId, bound}; shortId is null when no run exists yet" })
  @ApiResponse({ status: 400, description: "VALIDATION_FAILED (contract field paths only, never values)" })
  @ApiResponse({ status: 403, description: "HOOK_CREDENTIAL_REQUIRED, HOOK_CREDENTIAL_ROUTE_FORBIDDEN or MCP_FORBIDDEN" })
  @ApiResponse({ status: 413, description: "PAYLOAD_TOO_LARGE (body above 16,384 bytes)" })
  @ApiResponse({ status: 422, description: "AGENT_RUN_LIMIT" })
  @ApiResponse({ status: 429, description: "Rate limited (360 requests a minute per user); see Retry-After" })
  ingest(@Request() req: any, @Body(createIngestValidationPipe()) body: unknown): Promise<IngestResult> {
    // Only the verified hook principal on req.user: nothing from the body, headers or query.
    const principal: AgentRunPrincipal = {
      userId: req.user.userId,
      tenantId: req.user.tenantId,
      hookCredentialId: req.user.hookCredentialId,
    };
    return this.service.ingest(principal, body as IngestEventsDto);
  }
}
