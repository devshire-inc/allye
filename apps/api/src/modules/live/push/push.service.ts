import * as crypto from "node:crypto";
import * as https from "node:https";
import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import * as webpush from "web-push";
import { LoggerService } from "../../../common/logging/logger.service.js";
import { LivePushRepository, type PushSubscriptionRow } from "../infrastructure/live-push.repository.js";
import { nonceKeyFrom, runPushTag } from "../requests/nonce.js";
import { LiveRequestError } from "../requests/requests.errors.js";
import { LIVE_PUSH_WINDOW_SECONDS } from "./push-window.js";
import {
  PUSH_MAX_SUBSCRIPTIONS_PER_USER,
  normalizePushEndpoint,
  resolvePublicAddress,
  systemPushResolver,
  validatePushSubscriptionShape,
  type PushResolver,
  type ResolvedAddress,
} from "./endpoint-guard.js";

/**
 * Live web push (ALY-268.9; AC-14, AC-22, D-05, D-10; ALY-274.3 D-01, D-08, D-09, D-14). Content-free: the payload is exactly
 * `{"url","tag"}` (a relative link and a keyed per-run tag); the notification text is a constant in the app's worker. Nothing about
 * the request, run, tool, phrase or labels is ever part of what is handed to the push library. Sending is best effort and never
 * fails the request that triggered it.
 */
export const PUSH_LINK_BASE = "/hq/live";
export const PUSH_SHORT_ID_PATTERN = /^[0-9a-f]{4,8}$/;
/** TTL bounds in whole seconds (a request lives 100 s at most). */
export const PUSH_TTL_MIN_SECONDS = 1;
export const PUSH_TTL_MAX_SECONDS = 100;
export const PUSH_TIMEOUT_MS = 5000;
export const PUSH_URGENCY = "high";

/** Structured log metric (ALY-274 D-06): one line per eviction at the cap of 10; never an endpoint, key or user id. */
export const PUSH_EVICTED_METRIC = "live_push_subscription_evicted";
/** Structured log metrics (ALY-274.3): a send the push service accepted (2xx), and a failed one with its status class. */
export const PUSH_ACCEPTED_METRIC = "live_push_accepted";
export const PUSH_FAILED_METRIC = "live_push_failed";

export const VAPID_PUBLIC_KEY = "VAPID_PUBLIC_KEY";
export const VAPID_PRIVATE_KEY = "VAPID_PRIVATE_KEY";
export const VAPID_SUBJECT = "VAPID_SUBJECT";

export interface PushSendOptions {
  TTL: number;
  urgency: "very-low" | "low" | "normal" | "high";
  topic: string;
  timeout: number;
  agent: https.Agent;
  vapidDetails: { subject: string; publicKey: string; privateKey: string };
}

/** The seam to the push library: exactly the arguments of `webpush.sendNotification`. */
export interface PushTransport {
  send(subscription: { endpoint: string; keys: { p256dh: string; auth: string } }, payload: string, options: PushSendOptions): Promise<{ statusCode: number }>;
}
export const LIVE_PUSH_TRANSPORT = Symbol("LIVE_PUSH_TRANSPORT");
export const LIVE_PUSH_RESOLVER = Symbol("LIVE_PUSH_RESOLVER");
/** Injectable clock (epoch milliseconds) so tests fix the time of the TTL computation. */
export const LIVE_PUSH_CLOCK = Symbol("LIVE_PUSH_CLOCK");

/** web-push over https.request: it never follows redirects, so a 3xx comes back as a non-2xx and rejects (a failure). */
export const webPushTransport: PushTransport = {
  async send(subscription, payload, options) {
    const result = await webpush.sendNotification(subscription, payload, options);
    return { statusCode: result.statusCode };
  },
};

/**
 * A connection pinned to an already validated address: DNS is not asked again by the socket (defeats rebinding between the check
 * and the connect). TLS still verifies the certificate against the original host name (hostname is untouched).
 */
export function createPinnedAgent(pinned: ResolvedAddress): https.Agent {
  return new https.Agent({
    keepAlive: false,
    lookup: ((_host: string, options: { all?: boolean } | undefined, callback: (...args: unknown[]) => void) => {
      if (options?.all) callback(null, [{ address: pinned.address, family: pinned.family }]);
      else callback(null, pinned.address, pinned.family);
    }) as never,
  });
}

export interface PushVapid {
  subject: string;
  publicKey: string;
  privateKey: string;
}

/** The link of the payload: the session when the run's short id is a 4 to 8 lowercase hex string, else the plain Live screen. */
export function pushUrl(shortId: string | null): string {
  return typeof shortId === "string" && PUSH_SHORT_ID_PATTERN.test(shortId) ? `${PUSH_LINK_BASE}?session=${shortId}` : PUSH_LINK_BASE;
}

/** The exact payload handed to the library: UTF-8 JSON with `url` then `tag`, nothing else. */
export function buildPushPayload(shortId: string | null, tag: string): string {
  return JSON.stringify({ url: pushUrl(shortId), tag });
}

/** Whole seconds left until `expiresAt`, rounded up and kept between 1 and 100. */
export function pushTtlSeconds(expiresAtMs: number, nowMs: number): number {
  const left = Math.ceil((expiresAtMs - nowMs) / 1000);
  if (!Number.isFinite(left)) return PUSH_TTL_MIN_SECONDS;
  return Math.min(PUSH_TTL_MAX_SECONDS, Math.max(PUSH_TTL_MIN_SECONDS, left));
}

function statusClass(status: unknown): "2xx" | "3xx" | "4xx" | "5xx" | "network" {
  if (typeof status !== "number") return "network";
  if (status >= 200 && status <= 299) return "2xx";
  if (status >= 300 && status <= 399) return "3xx";
  if (status >= 400 && status <= 499) return "4xx";
  return status >= 500 && status <= 599 ? "5xx" : "network";
}

function b64Length(value: string): number | null {
  return /^[A-Za-z0-9_-]+$/.test(value) ? Buffer.from(value, "base64url").length : null;
}

export interface PushOpened {
  tenantId: string;
  userId: string;
  requestId: string;
  runId: string;
}

@Injectable()
export class LivePushService {
  private readonly logger = new Logger(LivePushService.name);
  private warnedDisabled = false;
  private warnedNoKey = false;
  private readonly resolver: PushResolver;
  private readonly transport: PushTransport;
  private readonly clock: () => number;

  constructor(
    private readonly repository: LivePushRepository,
    @Optional() @Inject(ConfigService) private readonly config?: Pick<ConfigService, "get">,
    @Optional() @Inject(LIVE_PUSH_TRANSPORT) transport?: PushTransport,
    @Optional() @Inject(LIVE_PUSH_RESOLVER) resolver?: PushResolver,
    @Optional() @Inject(LIVE_PUSH_CLOCK) clock?: () => number,
  ) {
    this.transport = transport ?? webPushTransport;
    this.resolver = resolver ?? systemPushResolver;
    this.clock = clock ?? Date.now;
  }

  /** The VAPID details, or null (push disabled) when a key or the subject is missing or malformed. Logs the reason once, never a value. */
  vapid(): PushVapid | null {
    const publicKey = this.config?.get<string>(VAPID_PUBLIC_KEY);
    const privateKey = this.config?.get<string>(VAPID_PRIVATE_KEY);
    const subject = this.config?.get<string>(VAPID_SUBJECT);
    const ok =
      typeof publicKey === "string" && typeof privateKey === "string" && typeof subject === "string" &&
      b64Length(publicKey) === 65 && b64Length(privateKey) === 32 && /^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s/]+[^\s]*)$/.test(subject);
    if (!ok) {
      if (!this.warnedDisabled) {
        this.warnedDisabled = true;
        this.logger.warn("Live web push is disabled: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT must all be set and valid");
      }
      return null;
    }
    return { subject, publicKey, privateKey };
  }

  /** GET /api/live/push/vapid-key. push_not_configured (404) when push is disabled. */
  vapidKey(): { key: string } {
    const vapid = this.vapid();
    if (!vapid) throw new LiveRequestError("push_not_configured");
    return { key: vapid.publicKey };
  }

  /**
   * POST /api/live/push/subscriptions (ALY-268 AC-22, ALY-274 AC-05..AC-07): the idempotent upsert and heartbeat. The order is fixed:
   * push configured, shape, DNS, then the database, so an endpoint held by another user (invalid_subscription from the repository)
   * answers with the same body, after the same validation steps, as a malformed subscription. Answers nothing (204).
   */
  async subscribe(userId: string, body: unknown): Promise<void> {
    if (!this.vapid()) throw new LiveRequestError("push_not_configured");
    const shape = validatePushSubscriptionShape(body);
    await resolvePublicAddress(shape.host, this.resolver);
    const result = await this.repository.upsert(userId, shape.endpoint, shape.keys, PUSH_MAX_SUBSCRIPTIONS_PER_USER);
    if (result.evicted > 0) {
      LoggerService.logInfo(PUSH_EVICTED_METRIC, { service: "LivePushService", method: "subscribe", data: { metric: PUSH_EVICTED_METRIC } });
    }
  }

  /** DELETE /api/live/push/subscriptions: only the caller's own subscription; idempotent (nothing matched is the same 204). */
  async unsubscribe(userId: string, body: unknown): Promise<void> {
    const endpoint = (body as { endpoint?: unknown } | null)?.endpoint;
    // Syntax only (not the allow-list): an old subscription must always be removable.
    const url = normalizePushEndpoint(endpoint, { allowListed: false });
    await this.repository.deleteByEndpoint(userId, url.href);
  }

  /** Every subscription of the user (logout, user removal). */
  removeAllForUser(userId: string): Promise<number> {
    return this.repository.deleteAllForUser(userId);
  }

  /**
   * A request became pending and answerable: at most one notification (DB claim), throttled, to each subscription of the owner.
   * Never throws and never waits on the caller's request path beyond the claim (the caller does not await it).
   */
  async notifyRequestOpened(opened: PushOpened): Promise<void> {
    try {
      const vapid = this.vapid();
      if (!vapid) return;
      // The tag key is the one a request needs to be answerable at all: without it nothing is sent (and no claim is spent).
      const key = nonceKeyFrom(this.config);
      if (key === null) {
        if (!this.warnedNoKey) {
          this.warnedNoKey = true;
          this.logger.warn("Live web push sends nothing: LIVE_REQUEST_NONCE_KEY is missing or too short");
        }
        return;
      }
      const claim = await this.repository.claimPush(opened.tenantId, opened.userId, opened.requestId, opened.runId);
      if (!claim.claimed) return;
      // AC-08: the send audience is the reachability window, the same constant the open and the wait use.
      const subscriptions = await this.repository.listForUser(opened.userId, LIVE_PUSH_WINDOW_SECONDS, PUSH_MAX_SUBSCRIPTIONS_PER_USER);
      const topic = runPushTag(key, opened.runId);
      const payload = buildPushPayload(claim.shortId, topic);
      const expiresAtMs = claim.expiresAt.getTime();
      await Promise.all(subscriptions.map((subscription) => this.sendOne(opened.userId, subscription, payload, topic, expiresAtMs, vapid)));
    } catch (error) {
      this.logger.warn(`Live push failed: ${error instanceof Error ? error.name : "error"}`);
    }
  }

  private async sendOne(userId: string, subscription: PushSubscriptionRow, payload: string, topic: string, expiresAtMs: number, vapid: PushVapid): Promise<void> {
    try {
      let host: string;
      let endpoint: string;
      try {
        const url = normalizePushEndpoint(subscription.endpoint);
        host = url.hostname;
        endpoint = url.href;
      } catch {
        // A stored endpoint that no longer passes the checks is never contacted and is removed.
        await this.repository.deleteById(userId, subscription.id);
        return;
      }
      // Resolved again right before the send and the connection is pinned to that validated address (DNS rebinding).
      const pinned = await resolvePublicAddress(host, this.resolver);
      const agent = createPinnedAgent(pinned);
      try {
        let result: { statusCode: number };
        try {
          result = await this.transport.send({ endpoint, keys: subscription.keys }, payload, {
            TTL: pushTtlSeconds(expiresAtMs, this.clock()),
            urgency: PUSH_URGENCY,
            topic,
            timeout: PUSH_TIMEOUT_MS,
            agent,
            vapidDetails: vapid,
          });
        } catch (error) {
          this.metric(PUSH_FAILED_METRIC, { status_class: statusClass((error as { statusCode?: unknown } | null)?.statusCode) });
          throw error;
        }
        if (result.statusCode < 200 || result.statusCode > 299) {
          this.metric(PUSH_FAILED_METRIC, { status_class: statusClass(result.statusCode) });
          throw Object.assign(new Error("unexpected status"), { statusCode: result.statusCode });
        }
        this.metric(PUSH_ACCEPTED_METRIC, {});
        await this.repository.markOk(userId, subscription.id);
      } finally {
        agent.destroy();
      }
    } catch (error) {
      const status = (error as { statusCode?: unknown } | null)?.statusCode;
      if (status === 404 || status === 410) {
        try {
          await this.repository.deleteById(userId, subscription.id);
        } catch {
          // pruning is best effort
        }
        return;
      }
      // No endpoint, key, payload or response text is logged: the status (or the error class) only.
      this.logger.warn(`Live push send failed: ${typeof status === "number" ? status : error instanceof Error ? error.name : "error"}`);
    }
  }

  /** One structured line: the metric name and a status class at most; never an endpoint, key, id or payload. */
  private metric(name: string, data: { status_class?: string }): void {
    LoggerService.logInfo(name, { service: "LivePushService", method: "notifyRequestOpened", data: { metric: name, ...data } });
  }
}
