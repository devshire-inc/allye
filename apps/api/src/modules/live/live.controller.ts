import { CanActivate, Controller, ExecutionContext, ForbiddenException, Get, Injectable, Param, ParseUUIDPipe, Query, Request, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { Transform } from "class-transformer";
import { IsInt, IsOptional, IsString, Max, Min } from "class-validator";
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { AuthBoundaryError } from "../../common/http/auth-boundary-error.js";
import { hookRouteForbidden } from "../../access/hook-credentials/hook-errors.js";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import { scopeCovers } from "../../access/pat/pat-scopes.js";
import {
  AGENT_BIND_MODES,
  AGENT_BIND_ROLES,
  AGENT_BIND_SOURCES,
  AGENT_CLIENT_KINDS,
  AGENT_GATES,
  AGENT_RUN_STATES,
  AGENT_SUB_NEXT,
  AGENT_SUB_OUTCOMES,
  AGENT_SUBAGENT_ROLES,
} from "../agent-runs/agent-run-vocabulary.js";
import {
  LIVE_ATTENTIONS,
  LIVE_END_REASONS,
  LIVE_EVENT_KINDS,
  LIVE_NOTE_CODES,
  LIVE_SUBAGENT_STATES,
  LIVE_TASK_STATUSES,
  LIVE_EVENTS_PAGE_MAX,
  LiveReadService,
  type LiveEventsPage,
  type LiveSnapshot,
} from "./live-read.service.js";

/** BR-15: the PAT scope that opens GET /api/live. A web session JWT needs none. */
export const LIVE_READ_PAT_SCOPE = "agent_runs:read";
/** Canonical spelling (ALY-213 D-01); both spellings open Live, `agent_runs:read` is the accepted alias. */
const LIVE_READ_CANONICAL_SCOPE = "read:agent_runs";

/**
 * After AuthGuard (D-09). A JWT passes; a PAT needs `agent_runs:read`; a hook credential or an MCP delegation is
 * refused with the codes of the existing census (the global guards already refuse them first; this is the second
 * line). Any other principal is refused. The scopes come from the verified PAT row, never from the request.
 */
@Injectable()
export class LiveReadGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const user = context.switchToHttp().getRequest<{ user?: Record<string, unknown> }>().user;
    const principal = user?.principal;
    if (principal === "jwt") return true;
    if (principal === "hook" || user?.isHookCredential === true) throw hookRouteForbidden();
    if (principal === "delegation" || user?.isMcpDelegation === true) throw new AuthBoundaryError("MCP_FORBIDDEN");
    if (principal === "pat") {
      const scopes = user?.patScopes;
      // A legacy or malformed PAT carries no scopes here: it never widens Live (ALY-213 D-03).
      if (Array.isArray(scopes) && scopeCovers(scopes as string[], LIVE_READ_CANONICAL_SCOPE)) return true;
      throw new ForbiddenException({ code: "PAT_SCOPE_REQUIRED", message: "This token needs the read:agent_runs scope (alias agent_runs:read)." });
    }
    throw new ForbiddenException({ code: "LIVE_PRINCIPAL_FORBIDDEN", message: "This credential cannot read Live." });
  }
}

/**
 * ALY-257 D-08, AC-16: the events page is for the owner's interactive session only. The global chain already refuses
 * a hook credential, an MCP delegation and (route table: deny) any PAT; this is the second line, and it refuses a PAT
 * even one carrying read:agent_runs, because a page may carry texts and a PAT never gets them.
 */
@Injectable()
export class LiveInteractiveGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const user = context.switchToHttp().getRequest<{ user?: Record<string, unknown> }>().user;
    if (user?.principal === "jwt") return true;
    if (user?.principal === "hook" || user?.isHookCredential === true) throw hookRouteForbidden();
    if (user?.principal === "delegation" || user?.isMcpDelegation === true) throw new AuthBoundaryError("MCP_FORBIDDEN");
    throw new ForbiddenException({ code: "LIVE_PRINCIPAL_FORBIDDEN", message: "This credential cannot read Live." });
  }
}

/** Query of the events page. `before` is validated by the service only after ownership (D-08). */
export class LiveEventsQueryDto {
  @IsOptional()
  @IsString()
  before?: string;

  /** Digits only: "5abc", "1.5" and "" stay strings and fail IsInt. */
  @IsOptional()
  @Transform(({ value }) => (typeof value === "string" && /^-?\d{1,9}$/.test(value) ? Number(value) : value))
  @IsInt()
  @Min(1)
  @Max(LIVE_EVENTS_PAGE_MAX)
  limit?: number;
}

const str = { type: "string" } as const;
const nullable = (schema: object) => ({ oneOf: [schema, { type: "null" }] });
const closed = (values: readonly string[]) => ({ type: "string", enum: [...values] });
const strictObject = (properties: Record<string, object>, required: string[] = Object.keys(properties)) => ({
  type: "object",
  additionalProperties: false,
  properties,
  required,
});
const keyTitle = strictObject({ key: str, title: str });
const int = { type: "integer", minimum: 0 } as const;
const checks = strictObject({ ok: int, run: int });
const findings = strictObject({ critical: int, high: int, medium: int, low: int, info: int });

/** Closed shapes and enumerations of D-01 v1 (Swagger). */
export const LIVE_RESPONSE_SCHEMA = strictObject({
  serverTime: { type: "string", format: "date-time" },
  runs: {
    type: "array",
    items: strictObject({
      id: str,
      shortId: nullable(str),
      agentKind: closed(AGENT_CLIENT_KINDS),
      deviceName: { type: "string", maxLength: 64 },
      role: closed(AGENT_BIND_ROLES),
      mode: nullable(closed(AGENT_BIND_MODES)),
      state: closed(AGENT_RUN_STATES),
      stateSince: str,
      startedAt: str,
      lastEventAt: str,
      endedAt: nullable(str),
      endReason: nullable(closed(LIVE_END_REASONS)),
      stale: { type: "boolean" },
      tool: nullable(str),
      noteCode: nullable(closed(LIVE_NOTE_CODES)),
      attention: nullable(closed(LIVE_ATTENTIONS)),
      binding: {
        oneOf: [
          { type: "null" },
          strictObject({ hidden: { type: "boolean", enum: [true] } }),
          strictObject({
            epic: nullable(keyTitle),
            spec: keyTitle,
            taskKey: nullable(str),
            source: closed(AGENT_BIND_SOURCES),
          }),
        ],
      },
      gates: { type: "array", items: closed(AGENT_GATES) },
      returnedCount: { type: "integer", minimum: 0 },
      specKeys: { type: "array", maxItems: 8, items: str },
      label: nullable({ type: "string", maxLength: 60 }),
      labelSource: nullable({ type: "string", enum: ["explicit", "ai"] }),
      cwdBase: nullable({ type: "string", maxLength: 100 }),
      pr: nullable({ type: "integer", minimum: 1, maximum: 9999999 }),
      subagents: {
        type: "array",
        items: strictObject({
          id: str,
          agentKey: str,
          segment: { type: "integer", minimum: 0, maximum: 7 },
          type: nullable(str),
          role: nullable(closed(AGENT_SUBAGENT_ROLES)),
          taskKey: nullable(str),
          state: closed(LIVE_SUBAGENT_STATES),
          outcome: nullable(closed(AGENT_SUB_OUTCOMES)),
          outcomeCode: nullable(str),
          startedAt: str,
          endedAt: nullable(str),
          tool: nullable(str),
          desc: nullable({ type: "string", maxLength: 140 }),
          summary: nullable({ type: "string", maxLength: 140 }),
          attempt: nullable({ type: "integer", minimum: 0, maximum: 2 }),
          next: nullable(closed(AGENT_SUB_NEXT)),
          checks: nullable(checks),
          findings: nullable(findings),
          gate: nullable(closed(AGENT_GATES)),
          activity: nullable({ type: "array", maxItems: 50, items: strictObject({ at: str, text: { type: "string", maxLength: 140 } }) }),
        }),
      },
    }),
  },
  specs: {
    type: "array",
    items: strictObject({
      key: str,
      projectKey: str,
      title: str,
      epic: nullable(keyTitle),
      apps: { type: "array", items: str },
      prLinked: { type: "boolean" },
      tasks: {
        type: "array",
        items: strictObject({
          key: str,
          title: str,
          status: closed(LIVE_TASK_STATUSES),
          blocked: { type: "boolean" },
          position: { type: "integer" },
          refs: { type: "array", maxItems: 12, items: str },
          dependsOn: { type: "array", items: strictObject({ key: str, status: closed(LIVE_TASK_STATUSES) }) },
        }),
      },
    }),
  },
  events: {
    type: "array",
    items: strictObject(
      {
        id: str,
        at: str,
        createdAt: str,
        runId: str,
        kind: closed(LIVE_EVENT_KINDS),
        state: closed(AGENT_RUN_STATES),
        subId: str,
        role: closed(AGENT_SUBAGENT_ROLES),
        subType: str,
        outcome: closed(AGENT_SUB_OUTCOMES),
        outcomeCode: str,
        taskKey: nullable(str),
        gate: str,
        tool: str,
        from: closed(LIVE_TASK_STATUSES),
        to: closed(LIVE_TASK_STATUSES),
        desc: { type: "string", maxLength: 140 },
        summary: { type: "string", maxLength: 140 },
        attempt: { type: "integer", minimum: 0, maximum: 2 },
        next: closed(AGENT_SUB_NEXT),
        checks,
        findings,
      },
      ["id", "at", "createdAt", "runId", "kind", "taskKey"],
    ),
  },
});

/**
 * Live read model (ALY-202.2). The caller's own runs only (tenant and user come from the verified principal),
 * read-only. Web session JWT, or a PAT with `agent_runs:read`; never a hook credential or an MCP delegation.
 */
@ApiTags("live")
@ApiBearerAuth()
@UseGuards(AuthGuard, LiveReadGuard)
@Controller("live")
export class LiveController {
  constructor(private readonly service: LiveReadService) {}

  @Get()
  @ApiOperation({ summary: "The caller's own agent runs joined with the spec and task data they may read" })
  @ApiOkResponse({ description: "{serverTime, runs[], specs[], events[]} (inside the API envelope's data)", schema: LIVE_RESPONSE_SCHEMA })
  @ApiResponse({ status: 401, description: "Unauthenticated" })
  @ApiResponse({ status: 403, description: "PAT_SCOPE_REQUIRED, HOOK_CREDENTIAL_ROUTE_FORBIDDEN or MCP_FORBIDDEN" })
  read(@Request() req: any): Promise<LiveSnapshot> {
    // Only the verified principal: nothing from the query, headers or body (BR-01).
    // D-26: texts only for an interactive session (web JWT); a PAT never gets them.
    return this.service.read({ tenantId: req.user.tenantId, userId: req.user.userId, interactive: req.user.principal === "jwt" });
  }

  /**
   * ALY-257 D-08: newest-first keyset page of one own run's history. Owner and interactive session only. Throttled
   * per user at 60 per minute: the platform default (RATE_LIMIT_MAX, 300) is higher than D-27's 60.
   */
  @Get("runs/:id/events")
  @UseGuards(LiveInteractiveGuard)
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @ApiOperation({ summary: "Newest-first page of one own run's events (owner and interactive session only)" })
  @ApiOkResponse({ description: "{events[], nextBefore, steps[], run:{stateFlips, activity, binding, pr}} (inside the API envelope's data)" })
  @ApiResponse({ status: 400, description: "VALIDATION_FAILED (id, limit) or INVALID_CURSOR" })
  @ApiResponse({ status: 404, description: "RUN_NOT_FOUND: unknown, foreign and expired are identical" })
  @ApiResponse({ status: 429, description: "Rate limited (Retry-After)" })
  readEvents(@Request() req: any, @Param("id", ParseUUIDPipe) id: string, @Query() query: LiveEventsQueryDto): Promise<LiveEventsPage> {
    return this.service.readEventsPage(
      { tenantId: req.user.tenantId, userId: req.user.userId, interactive: req.user.principal === "jwt" },
      id,
      { before: query.before, limit: query.limit },
    );
  }
}
