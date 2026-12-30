import { Body, Controller, Get, Headers, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Request, Res, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { AuthGuard } from "../../../access/permissions/guards/auth.guard.js";
import { HookOnlyGuard } from "../../agent-runs/hook-only.guard.js";
import { normalizeDeviceName } from "../live-device-name.js";
import { DecisionRequestDto } from "./dto/decision-request.dto.js";
import { LiveInteractiveSessionGuard } from "./session-class.guard.js";
import { OpenRequestDto } from "./dto/open-request.dto.js";
import { LiveRequestsReadService } from "./requests.read.js";
import { LiveRequestsService, type LiveRequestPrincipal } from "./requests.service.js";
import type { LiveRequestListResult, LiveRequestStateResult, LiveWaitResult, OpenRequestResult } from "./requests.types.js";

/**
 * Live requests, plugin side (ALY-268.3). Hook credential only (scope agent_runs:write via the hook route allowlist), never
 * MCP-delegated. The body carries a hash and gated display texts, never the raw tool input (BR-01).
 */
@ApiTags("live")
@ApiBearerAuth()
@UseGuards(AuthGuard, HookOnlyGuard)
@Controller("live/requests")
export class LiveRequestsController {
  constructor(private readonly service: LiveRequestsService) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  // The service enforces the 6-a-minute open limit with the database clock; this is only the coarse global bucket.
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @ApiOperation({ summary: "Open a Live question or permission request (paired device credential only)" })
  @ApiResponse({ status: 200, description: "{id, expiresAt, answerable}" })
  @ApiResponse({ status: 400, description: "VALIDATION_FAILED or invalid_request" })
  @ApiResponse({ status: 403, description: "HOOK_CREDENTIAL_REQUIRED, HOOK_CREDENTIAL_ROUTE_FORBIDDEN or MCP_FORBIDDEN" })
  @ApiResponse({ status: 404, description: "run_not_found" })
  @ApiResponse({ status: 409, description: "hash_conflict" })
  @ApiResponse({ status: 429, description: "rate_limited (retryAfter, Retry-After)" })
  open(@Request() req: any, @Body() body: OpenRequestDto): Promise<OpenRequestResult> {
    // Only the verified hook principal on req.user: nothing from the body, headers or query.
    return this.service.open(
      { userId: req.user.userId, tenantId: req.user.tenantId, hookCredentialId: req.user.hookCredentialId },
      body,
    );
  }

  @Post(":id/ack")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @ApiOperation({ summary: "Acknowledge that an answered request's output was printed (opening credential only)" })
  @ApiResponse({ status: 200, description: "{id, state}; idempotent" })
  @ApiResponse({ status: 404, description: "not_found (foreign credential, user, tenant or unknown id)" })
  @ApiResponse({ status: 409, description: "not_answered" })
  ack(@Request() req: any, @Param("id", ParseUUIDPipe) id: string): Promise<LiveRequestStateResult> {
    return this.service.ack(this.principal(req), id);
  }

  @Post(":id/cancel")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @ApiOperation({ summary: "Cancel a pending request (opening credential only)" })
  @ApiResponse({ status: 200, description: "{id, state}; idempotent, an answered request is not changed" })
  @ApiResponse({ status: 404, description: "not_found (foreign credential, user, tenant or unknown id)" })
  cancel(@Request() req: any, @Param("id", ParseUUIDPipe) id: string): Promise<LiveRequestStateResult> {
    return this.service.cancel(this.principal(req), id);
  }

  @Get(":id/wait")
  @Throttle({ default: { limit: 240, ttl: 60_000 } })
  @ApiOperation({ summary: "Long poll: wait up to 25 s for the request's decision (opening credential only)" })
  @ApiResponse({ status: 200, description: "{status: pending|answered|terminal|expired, reason?, decision?}; call again on pending" })
  @ApiResponse({ status: 404, description: "not_found (foreign credential, user, run, tenant or unknown id)" })
  @ApiResponse({ status: 429, description: "rate_limited: more than 2 concurrent waits for the request (retryAfter, Retry-After)" })
  wait(@Request() req: any, @Res({ passthrough: true }) res: any, @Param("id", ParseUUIDPipe) id: string): Promise<LiveWaitResult> {
    // The loop stops when the client goes away (the response closes), so an abandoned wait never keeps polling.
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    return this.service.wait(this.principal(req), id, abort.signal);
  }

  private principal(req: any): LiveRequestPrincipal {
    return { userId: req.user.userId, tenantId: req.user.tenantId, hookCredentialId: req.user.hookCredentialId };
  }
}

/**
 * The owner's answer (ALY-268.6). A separate controller because the plugin routes above admit a hook credential only, and this one
 * admits a first-party interactive session only (principal jwt; every other class is refused with interactive_session_required).
 * Not hook-allowlisted, PAT deny, not MCP-delegated, not a sudo route. ALY-289 BR-07: a fresh confirmation (password or MFA within
 * 300 s, freshReauthRefusal) is required for every decision whose behavior is allow, except allow_once at request risk normal; never
 * for deny or a question answer. The service enforces it in decide; this controller only passes principal and auth_time from req.user.
 */
@ApiTags("live")
@ApiBearerAuth()
@UseGuards(AuthGuard, LiveInteractiveSessionGuard)
@Controller("live/requests")
export class LiveRequestDecisionController {
  constructor(private readonly service: LiveRequestsService) {}

  @Post(":id/decision")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @ApiOperation({ summary: "Answer a pending Live request (owner, interactive session only)" })
  @ApiResponse({ status: 200, description: "{id, state:'answered'}; an identical repeat returns the same" })
  @ApiResponse({ status: 400, description: "VALIDATION_FAILED, invalid_request or invalid_answer" })
  @ApiResponse({ status: 403, description: "interactive_session_required, nonce_mismatch, option_not_offered or REAUTH_REQUIRED (fresh password or MFA needed)" })
  @ApiResponse({ status: 404, description: "not_found (other user, other tenant or unknown id)" })
  @ApiResponse({ status: 409, description: "already_answered (by), hash_mismatch or not_answerable" })
  @ApiResponse({ status: 410, description: "expired" })
  @ApiResponse({ status: 423, description: "request_locked after three nonce mismatches" })
  @ApiResponse({ status: 429, description: "rate_limited (retryAfter, Retry-After)" })
  decide(
    @Request() req: any,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() body: DecisionRequestDto,
    @Headers("x-device-name") deviceHeader?: string,
  ): Promise<LiveRequestStateResult> {
    // Informational only (never trusted): the device name is normalised like every Live device name, or null.
    const device = normalizeDeviceName(deviceHeader) || null;
    return this.service.decide(
      { userId: req.user.userId, tenantId: req.user.tenantId, principal: req.user.principal, authTime: req.user.authTime },
      id,
      body,
      device,
    );
  }
}

/**
 * The owner's read of a run's requests (ALY-268.8, AC-15, AC-23). Same class as the decision route: first-party interactive
 * session only (principal jwt); a PAT, an MCP delegation, a hook credential and an execution token are refused. Not hook-allowlisted,
 * PAT deny, not MCP-delegated. A run that is not the caller's own (other user, other tenant, unknown) is not_found.
 */
@ApiTags("live")
@ApiBearerAuth()
@UseGuards(AuthGuard, LiveInteractiveSessionGuard)
@Controller("live/runs")
export class LiveRunRequestsController {
  constructor(private readonly service: LiveRequestsReadService) {}

  @Get(":id/requests")
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @ApiOperation({ summary: "The newest requests of one own run with their audit (owner, interactive session only)" })
  @ApiResponse({ status: 200, description: "{requests:[{id, kind, tool, phrase, questions, risk, state, answerable, expiresAt, createdAt, hash?, nonce?, decision:{summary}, audit[]}]} (inside the API envelope's data)" })
  @ApiResponse({ status: 400, description: "VALIDATION_FAILED (id)" })
  @ApiResponse({ status: 403, description: "interactive_session_required" })
  @ApiResponse({ status: 404, description: "not_found (other user, other tenant or unknown run)" })
  @ApiResponse({ status: 429, description: "Rate limited (Retry-After)" })
  list(@Request() req: any, @Param("id", ParseUUIDPipe) id: string): Promise<LiveRequestListResult> {
    return this.service.list({ userId: req.user.userId, tenantId: req.user.tenantId }, id);
  }
}
