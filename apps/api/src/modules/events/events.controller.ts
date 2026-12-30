import {
  Controller,
  Inject,
  Optional,
  Get,
  Query,
  Request,
  UseGuards,
  Res,
  HttpStatus,
  BadRequestException,
} from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { SkipThrottle } from "@nestjs/throttler";
import { randomUUID } from "node:crypto";
import { Response } from "express";
import { EventsService } from "./events.service.js";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import { AllowQueryToken } from "../../access/permissions/decorators/allow-query-token.decorator.js";
import { SecureByTenantId } from "../../access/permissions/decorators/security.decorator.js";
import { TenantSecurityGuard } from "../../access/permissions/guards/tenant-security.guard.js";
import { AGENT_RUN_TEXTS, type AgentRunTextsPort } from "../agent-runs/agent-runs.service.js";
import { LiveCoalescer } from "../live/live-coalescer.js";
import { PresenceRegistry } from "../live/requests/presence.js";
import { classifyLiveCaller } from "../live/requests/session-class.guard.js";
import { PrismaService } from "../../database/prisma.service.js";
import { isCachedTenantStillServed } from "../../access/identity/identity-context.js";

/** An open stream re-checks its member, team and (for a PAT) token row this often (ALY-99 AC-01, AC-03, D-03). */
export const STREAM_REVALIDATE_MS = 60000;

/**
 * An open stream writes a heartbeat comment this often (ALY-200 BR-07, D-07). Cloudflare answers 524 when a
 * proxied response goes 125 s without a read; each heartbeat resets that timer, so keep this well below 125 s.
 */
export const SSE_HEARTBEAT_MS = 30_000;

/** A stream without a finite token expiry (a PAT) closes 15 minutes after it opens (ALY-192 D-17). */
const STREAM_MAX_LIFETIME_MS = 15 * 60 * 1000;
/** setTimeout's largest delay; a longer one would fire at once. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Milliseconds until the stream must close: the access token's expiry, else 15 minutes (BR-11, AC-22). */
function streamLifetimeMs(exp: unknown): number {
  if (typeof exp === "number" && Number.isFinite(exp)) {
    return Math.min(Math.max(0, exp * 1000 - Date.now()), MAX_TIMER_DELAY_MS);
  }
  return STREAM_MAX_LIFETIME_MS;
}

@Controller("events")
@ApiTags("events")
@UseGuards(AuthGuard, TenantSecurityGuard)
export class EventsController {
  constructor(
    private readonly eventsService: EventsService,
    private readonly prisma: PrismaService,
    @Optional() @Inject(AGENT_RUN_TEXTS) private readonly texts?: AgentRunTextsPort,
    @Optional() private readonly presence?: PresenceRegistry,
  ) {}

  /**
   * Is the member still served in the tenant and team the stream was opened with, and (a PAT) is the token
   * row still there and unexpired? Any refusal returns false; the caller also closes on a thrown error.
   */
  private async isStreamStillServed(user: {
    userId: string;
    tenantId: string;
    teamId: string;
    isPat?: boolean;
    patId?: string;
    sessionStart?: number;
  }): Promise<boolean> {
    // throws for a signed-out sign-in or one older than a password change; the caller closes
    const served = await isCachedTenantStillServed(this.prisma, user.userId, user.tenantId, user.sessionStart);
    if (!served || !served.teamIds.includes(user.teamId)) return false;
    const team = await this.prisma.team.findFirst({
      where: { id: user.teamId, tenant_id: user.tenantId, deleted_at: null },
      select: { id: true },
    });
    if (!team) return false;
    if (user.isPat) {
      if (!user.patId) return false;
      const pat = await this.prisma.authPat.findUnique({ where: { id: user.patId }, select: { expires_at: true } });
      if (!pat || (pat.expires_at && pat.expires_at.getTime() <= Date.now())) return false;
    }
    return true;
  }

  /**
   * SSE endpoint for real-time event streaming
   * Manual implementation with Response.write() for better reliability
   * GET /api/events/stream
   */
  @Get("stream")
  @SecureByTenantId()
  @AllowQueryToken()
  @SkipThrottle()
  stream(@Request() req: any, @Res() res: Response): void {
    const tenant_id = req.user.tenantId;
    const team_id = req.user.teamId;
    const user_id = req.user.userId;

    // Validate authentication before opening connection
    if (!tenant_id || !team_id || !user_id) {
      res.status(400).json({
        statusCode: 400,
        message: "Missing tenant_id or team_id from authentication",
      });
      return;
    }


    // Set SSE headers
    res.setHeader("Cache-Control", "private, no-cache, no-store, must-revalidate, max-age=0, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Transfer-Encoding", "chunked");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders(); // Flush headers - connection is now open

    // Helper to format SSE message
    const sendSSEMessage = (id: string, eventType: string, data: any) => {
      res.write(`id: ${id}\n`);
      res.write(`event: ${eventType}\n`);
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    // Send initial connection message
    sendSSEMessage(
      "connection-established",
      "connection.established",
      {
        timestamp: new Date().toISOString(),
        tenant_id,
        team_id,
      }
    );

    // Subscribe to events for this tenant/team
    const subscription = this.eventsService.subscribe(tenant_id, team_id, (event: any) => {
      try {
        // Send event with full structure
        sendSSEMessage(event.id, event.event_type, event.payload);
      } catch (error) {
        // Silently ignore write errors (connection may be closed)
      }
    });

    // The user's own channel (live.* events), coalesced per stream (BR-07, D-04): at most one
    // live.run.updated per run per second, everything else unmerged. Closed together with the team
    // subscription, and closed by the service when the user opens an 11th stream (this one being the oldest).
    // ALY-257 D-26, D-23: crew-step texts and tool activity go only to an interactive session (web JWT) whose owner
    // still has Detailed Live on, re-checked right before each delivery; a PAT or other stream never gets them.
    // The shared classifier of the decision route (ALY-268.6); still the jwt principal only.
    const interactive = classifyLiveCaller(req.user) === "interactive";
    const coalescer = new LiveCoalescer(
      (eventType, payload) => {
        try {
          sendSSEMessage(randomUUID(), eventType, payload);
        } catch (error) {
          // Silently ignore write errors (connection may be closed)
        }
      },
      {
        allowTexts: async () => {
          if (!interactive) return false;
          if (!this.texts) return false;
          try {
            return await this.texts.textsAllowed(user_id);
          } catch {
            return false;
          }
        },
      },
    );
    const userSubscription = this.eventsService.subscribeUser(
      tenant_id,
      user_id,
      (event: any) => coalescer.push(event.event_type, event.payload),
      () => close(),
    );

    // Keep connection alive with heartbeat every 30 seconds
    // Uses SSE comment format (: comment\n\n) instead of full event
    // Comments are ignored by EventSource but reset proxy idle timers
    // ALY-268 D-11: an interactive stream of the owner is "seen" while it is connected; each heartbeat refreshes it.
    const presenceHandle = interactive ? this.presence?.register(user_id) : undefined;
    const heartbeatInterval = setInterval(() => {
      presenceHandle?.touch();
      try {
        res.write(`: heartbeat ${new Date().toISOString()}\n\n`);
      } catch {
        // Connection may be closed
      }
    }, SSE_HEARTBEAT_MS);

    // The stream never outlives its credential (BR-11): it ends at the token's expiry, or 15 minutes
    // after opening for a PAT, so the client reconnects through AuthGuard.
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeatInterval);
      clearTimeout(expiryTimer);
      clearInterval(revalidateInterval);
      presenceHandle?.release();
      subscription.unsubscribe();
      userSubscription.unsubscribe();
      coalescer.dispose();
      res.end();
    };
    const expiryTimer = setTimeout(close, streamLifetimeMs(req.user.exp));

    // Revalidation (D-03): the subscription is fixed at open, so the tenant and team it was opened with are
    // re-checked. It starts after the open, runs off the event path, skips an overlapping run, and any
    // refusal or error closes the stream (fail closed); the client reconnects through AuthGuard.
    const identity = {
      userId: user_id,
      tenantId: tenant_id,
      teamId: team_id,
      isPat: req.user.isPat === true,
      patId: req.user.patId as string | undefined,
      sessionStart: req.user.sessionStart as number | undefined,
    };
    let revalidating = false;
    const revalidateInterval = setInterval(() => {
      if (revalidating || closed) return;
      revalidating = true;
      this.isStreamStillServed(identity)
        .then((served) => {
          if (!served) close();
        })
        .catch(() => close())
        .finally(() => {
          revalidating = false;
        });
    }, STREAM_REVALIDATE_MS);

    // Cleanup on client disconnect or error
    res.on("close", close);
    res.on("error", close);
  }

  /**
   * Poll endpoint for event retrieval (fallback for non-SSE clients)
   * GET /api/events/poll?since=2024-01-01T00:00:00Z&limit=50
   */
  @Get("poll")
  @SecureByTenantId()
  async poll(
    @Request() req: any,
    @Query("since") since?: string,
    @Query("limit") limit: string = "100",
  ) {
    const tenant_id = req.user.tenantId;
    const team_id = req.user.teamId;

    if (!tenant_id || !team_id) {
      throw new BadRequestException(
        "Missing tenant_id or team_id from authentication",
      );
    }

    const sinceDate = since ? new Date(since) : undefined;
    const limitNum = Math.min(parseInt(limit, 10) || 100, 1000);

    const events = await this.eventsService.pollEvents(
      tenant_id,
      team_id,
      sinceDate,
      limitNum,
    );

    return {
      statusCode: HttpStatus.OK,
      data: events,
      count: events.length,
    };
  }
}
