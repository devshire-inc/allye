import { HttpException, HttpStatus, Inject, Injectable } from "@nestjs/common";
import { AuthBridgeStore } from "../auth-bridge/auth-bridge.store.js";
import { bridgeError } from "../auth-bridge/auth-bridge.types.js";
import { LoggerService } from "../../common/logging/logger.service.js";
import { normalizeWaitlistEmail } from "./email-normalize.js";
import { WaitlistPostResponseProcessor } from "./waitlist-post-response.processor.js";
import { WaitlistRepository } from "./waitlist.repository.js";

/** The one success body of POST /api/waitlist for every outcome (D-40, BR-04). */
export const WAITLIST_NEUTRAL_MESSAGE = "Check your email — we'll send your access link there.";
export const WAITLIST_EMAIL_INVALID_MESSAGE = "Enter a valid email address.";
/** Neutral wording for a waitlisted person whose access is not ready yet (ALY-243; exported for the docs and later use). */
export const QUEUED_MESSAGE = "You're on the list — we'll email you when your access is ready.";
export const WAITLIST_IP_THROTTLED_MESSAGE = "Too many attempts from this network. Wait a few minutes and try again.";
export const WAITLIST_UNAVAILABLE_MESSAGE = "The waitlist is temporarily unavailable. Try again in a few minutes.";

export const WAITLIST_IP_PER_HOUR = 10;
export const WAITLIST_UNKNOWN_IP_PER_HOUR = 60;
export const WAITLIST_EMAIL_PER_HOUR = 3;
const HOUR_MS = 3_600_000;

/** Runs a task after the response without the request awaiting it; must never throw. */
export type WaitlistScheduler = (task: () => Promise<void>) => void;
export const WAITLIST_SCHEDULER = Symbol("WAITLIST_SCHEDULER");

/** Default scheduler: next event-loop turn, errors swallowed (the processor already logs without the address). */
export const deferToNextTurn: WaitlistScheduler = (task) => {
  setImmediate(() => {
    void task().catch(() => undefined);
  });
};

function log(event: string, level: "info" | "warn" = "info", data: Record<string, unknown> = {}): void {
  try {
    const context = { service: "WaitlistService", data: { event, ...data } };
    if (level === "warn") LoggerService.logWarn(event, context);
    else LoggerService.logInfo(event, context);
  } catch {
    // logging never turns into an exception
  }
}

/**
 * Request path of POST /api/waitlist (ALY-237 BR-09, D-100, NFR-02). For every outcome the path does the same work:
 * normalize, per-IP check, per-email check, one keyed upsert, schedule the post-response step, return the neutral
 * message. Nothing that depends on the outcome (existing row, registered user, mail) is awaited or branches the
 * return value. Throttle counters are durable (AuthBridgeStore.hit, kind mail_cap) under HMAC keys; no raw IP or
 * email is in a key, a log line or the table (BR-06).
 */
@Injectable()
export class WaitlistService {
  constructor(
    private readonly store: AuthBridgeStore,
    private readonly repository: WaitlistRepository,
    private readonly processor: WaitlistPostResponseProcessor,
    @Inject(WAITLIST_SCHEDULER) private readonly schedule: WaitlistScheduler,
  ) {}

  /**
   * `clientIp` is getClientIp() (validated public address or undefined). Resolves with the neutral body; throws
   * 422 EMAIL_INVALID, 429 for the per-IP cap, or 503 when the store fails.
   */
  async join(rawEmail: unknown, clientIp: string | undefined): Promise<{ message: string }> {
    const normalized = normalizeWaitlistEmail(rawEmail);
    if (!normalized) throw bridgeError(HttpStatus.UNPROCESSABLE_ENTITY, "EMAIL_INVALID", WAITLIST_EMAIL_INVALID_MESSAGE);
    const neutral = { message: WAITLIST_NEUTRAL_MESSAGE };

    try {
      if (clientIp === undefined) {
        log("waitlist.ip_unknown", "warn");
        const unknown = await this.store.hit("mail_cap", "wl:ipunknown", HOUR_MS, WAITLIST_UNKNOWN_IP_PER_HOUR);
        if (!unknown.allowed) {
          log("waitlist.throttled", "warn", { scope: "ip" });
          return neutral;
        }
      } else {
        const ip = await this.store.hit("mail_cap", `wl:ip:${this.store.hmac("wl-ip", clientIp)}`, HOUR_MS, WAITLIST_IP_PER_HOUR);
        if (!ip.allowed) {
          log("waitlist.throttled", "warn", { scope: "ip" });
          throw bridgeError(HttpStatus.TOO_MANY_REQUESTS, "WAITLIST_IP_THROTTLED", WAITLIST_IP_THROTTLED_MESSAGE);
        }
      }

      const emailKey = `wl:email:${this.store.hmac("wl-email", normalized.identityKey)}`;
      const perEmail = await this.store.hit("mail_cap", emailKey, HOUR_MS, WAITLIST_EMAIL_PER_HOUR);
      if (!perEmail.allowed) {
        log("waitlist.throttled", "warn", { scope: "email" });
        return neutral;
      }

      const { inserted } = await this.repository.upsert(normalized.email, normalized.identityKey);
      log(inserted ? "waitlist.joined" : "waitlist.duplicate");
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === HttpStatus.TOO_MANY_REQUESTS) throw error;
      log("waitlist.unavailable", "warn");
      throw bridgeError(HttpStatus.SERVICE_UNAVAILABLE, "WAITLIST_UNAVAILABLE", WAITLIST_UNAVAILABLE_MESSAGE);
    }

    // identical for every outcome: the processor decides (registered, pending, caps) after the response
    this.schedule(() => this.processor.run(normalized.email, normalized.identityKey, clientIp));
    return neutral;
  }
}
