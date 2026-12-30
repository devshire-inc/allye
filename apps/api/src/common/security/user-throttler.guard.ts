import { ExecutionContext, Injectable } from "@nestjs/common";
import { GUARDS_METADATA } from "@nestjs/common/constants";
import { Reflector } from "@nestjs/core";
import {
  InjectThrottlerOptions,
  InjectThrottlerStorage,
  ThrottlerGuard,
  type ThrottlerModuleOptions,
  type ThrottlerStorage,
} from "@nestjs/throttler";
import type { ThrottlerLimitDetail } from "@nestjs/throttler/dist/throttler.guard.interface.js";
import { isIP } from "node:net";
import { JwtService } from "../../access/jwt/jwt.service.js";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import { carriesHookBearer } from "../../access/permissions/guards/hook-credential.guard.js";
import { registeredRouteFor } from "../../access/permissions/mcp-delegation-routes.js";
import { LoggerService } from "../logging/logger.service.js";

type ThrottleKeyKind = "user" | "ip" | "ingest";
type ThrottleKey = { kind: ThrottleKeyKind; value: string };

/** The one route whose accepted hook principal gets its own bucket (ALY-201 BR-16, D-15). */
const AGENT_RUNS_INGEST_ROUTE = "POST /api/agent-runs/events";

/**
 * Rate-limit key per request (ALY-192 BR-07, D-10), decided in canActivate before the base guard runs:
 * - `user:<sub>` when the handler's effective guards include AuthGuard and the Authorization header carries
 *   an API access token that verifies (crypto only, no database or network, NFR-02);
 * - `user:<userId>` for an MCP delegation (set by the global McpDelegationGuard, which runs first);
 * - `user:<userId>` for an accepted hook credential (`req.hookPrincipal`, set by the global HookCredentialGuard,
 *   which runs first; ALY-193 BR-10, D-23), except on exactly POST /api/agent-runs/events, where it is
 *   `ingest:<userId>` (own bucket, so a busy reporter never throttles the same user's other calls; ALY-201 D-15).
 *   Any other request carrying an `alyh_` bearer (refused after the
 *   read, or never read) is IP-keyed and its bearer is never verified, so failing hook bearers are throttled
 *   by IP before AuthGuard throws (D-10);
 * - otherwise `ip:<req.ip>` (resolved by `trust proxy` from TRUST_PROXY_HOPS, never the left-most
 *   X-Forwarded-For entry), IPv6 by its /64 and IPv4-mapped IPv6 as IPv4. A `?token=` bearer is IP-keyed.
 */
@Injectable()
export class UserThrottlerGuard extends ThrottlerGuard {
  private readonly keys = new WeakMap<object, ThrottleKey>();

  constructor(
    @InjectThrottlerOptions() options: ThrottlerModuleOptions,
    @InjectThrottlerStorage() storageService: ThrottlerStorage,
    reflector: Reflector,
    private readonly jwt: JwtService,
  ) {
    super(options, storageService, reflector);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Record<string, any>>();
    if (req && typeof req === "object") this.keys.set(req, await this.decideKey(context, req));
    return super.canActivate(context);
  }

  protected async getTracker(req: Record<string, any>): Promise<string> {
    const key = this.keys.get(req) ?? ipKey(req?.ip);
    return `${key.kind}:${key.value}`;
  }

  /** The 429 log carries the key kind only: no user id, IP, token or route (NFR-03). */
  protected async throwThrottlingException(context: ExecutionContext, detail: ThrottlerLimitDetail): Promise<void> {
    const kind = detail.tracker.startsWith("user:") ? "user" : detail.tracker.startsWith("ingest:") ? "ingest" : "ip";
    LoggerService.logWarn("rate_limit.exceeded", {
      service: "UserThrottlerGuard",
      method: "canActivate",
      data: { event: "rate_limit.exceeded", keyKind: kind },
    });
    return super.throwThrottlingException(context, detail);
  }

  private async decideKey(context: ExecutionContext, req: Record<string, any>): Promise<ThrottleKey> {
    const delegatedUserId = req.mcpDelegation?.isMcpDelegation === true ? req.mcpDelegation.userId : undefined;
    if (typeof delegatedUserId === "string" && delegatedUserId) return { kind: "user", value: delegatedUserId };

    const hookUserId = req.hookPrincipal?.userId;
    if (typeof hookUserId === "string" && hookUserId) {
      const route = registeredRouteFor(context);
      const ingest = route !== null && `${route.method} ${route.route}` === AGENT_RUNS_INGEST_ROUTE;
      return { kind: ingest ? "ingest" : "user", value: hookUserId };
    }
    if (carriesHookBearer(req)) return ipKey(req.ip);

    const authorization = req.headers?.authorization;
    if (typeof authorization === "string" && authorization && hasAuthGuard(context)) {
      try {
        const { userId } = await this.jwt.verifyBearer(authorization);
        if (typeof userId === "string" && userId) return { kind: "user", value: userId };
      } catch {
        // Not a verified API access token (PAT, foreign, expired, malformed): keyed by IP. Never logged.
      }
    }
    return ipKey(req.ip);
  }
}

/** The handler's effective guards (class, then method metadata) include AuthGuard. */
function hasAuthGuard(context: ExecutionContext): boolean {
  const guards: unknown[] = [
    ...(Reflect.getMetadata(GUARDS_METADATA, context.getClass()) ?? []),
    ...(Reflect.getMetadata(GUARDS_METADATA, context.getHandler()) ?? []),
  ];
  return guards.includes(AuthGuard);
}

/** IPv4 as is, IPv4-mapped IPv6 as its IPv4, other IPv6 by its /64. */
function ipKey(raw: unknown): ThrottleKey {
  const address = typeof raw === "string" ? raw.trim().replace(/%.*$/, "") : "";
  const family = isIP(address);
  if (family === 4) return { kind: "ip", value: address };
  if (family === 6) {
    const groups = expandIpv6(address);
    const mapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
    if (mapped) {
      return { kind: "ip", value: [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join(".") };
    }
    return { kind: "ip", value: `${groups.slice(0, 4).map((group) => group.toString(16)).join(":")}::/64` };
  }
  return { kind: "ip", value: "unknown" };
}

/** The eight 16-bit groups of a valid IPv6 address (a trailing dotted IPv4 counts as two groups). */
function expandIpv6(address: string): number[] {
  let text = address.toLowerCase();
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.includes("::") ? text.split("::") : [text, undefined];
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const middle = tail === undefined ? [] : new Array(8 - left.length - right.length).fill("0");
  return [...left, ...middle, ...right].map((group) => parseInt(group, 16));
}
