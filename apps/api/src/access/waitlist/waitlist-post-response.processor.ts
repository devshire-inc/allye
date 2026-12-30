import { Injectable } from "@nestjs/common";
import { AuthBridgeStore } from "../auth-bridge/auth-bridge.store.js";
import { LoggerService } from "../../common/logging/logger.service.js";
import { MailService } from "../../common/mail/mail.service.js";
import { renderWaitlistMail } from "../../common/mail/templates/waitlist.template.js";
import { WaitlistGateService } from "../gate/waitlist-gate.service.js";
import { SupabaseService } from "../supabase/supabase.service.js";
import { WaitlistRepository } from "./waitlist.repository.js";

const HOUR_MS = 3_600_000;
const MAIL_COOLDOWN_MS = 60_000;
const MAIL_PER_HOUR = 5;

function log(event: string, data: Record<string, unknown> = {}): void {
  try {
    LoggerService.logInfo(event, { service: "WaitlistPostResponseProcessor", data: { event, ...data } });
  } catch {
    // logging never turns into an exception
  }
}

export interface WaitlistMailDeps {
  repository: Pick<WaitlistRepository, "claimMail" | "markMailSent">;
  store: Pick<AuthBridgeStore, "hmac" | "hit">;
  mail: Pick<MailService, "send">;
}

/**
 * The "you're on the list" mail, sent at most once per claim: claimMail only succeeds for a pending entry under the
 * mail caps, then the per-recipient cooldown and hourly caps apply. Shared by the waitlist post-response step and the
 * social gate (ALY-247). Never throws on a provider failure and never logs an address.
 */
export async function sendWaitlistMailIfPending(deps: WaitlistMailDeps, email: string, identityKey: string): Promise<void> {
  const { repository, store, mail } = deps;
  if (!(await repository.claimMail(identityKey))) return;
  const recipient = store.hmac("mail-recipient", email);
  const cooldown = await store.hit("mail_cap", `cd:waitlist:${recipient}`, MAIL_COOLDOWN_MS, 1);
  const hourly = cooldown.allowed ? await store.hit("mail_cap", `h:waitlist:${recipient}`, HOUR_MS, MAIL_PER_HOUR) : cooldown;
  if (!hourly.allowed) {
    log("waitlist.mail_failed", { reason: "mail_cap" });
    return;
  }
  try {
    const rendered = renderWaitlistMail();
    const result = await mail.send({ to: email, type: "waitlist", ...rendered });
    if (!result.ok) {
      log("waitlist.mail_failed", { reason: "provider" });
      return;
    }
  } catch {
    log("waitlist.mail_failed", { reason: "exception" });
    return;
  }
  await repository.markMailSent(identityKey);
}

/**
 * Work that runs after the neutral 202 (ALY-237 D-100): the registered-user lookup, the removal of a registered
 * row, and the "you're on the list" mail. `run` never throws and never logs an address.
 *
 * "Registered" (BR-07), decided from the local user row found by IDENTITY KEY (the delivered address or any alias that
 * normalizes to the same key, WaitlistRepository.findUserByIdentity):
 * - no row, or status `deleted` -> NOT registered;
 * - status `inactive` (a pre-closure signup waiting for its verification link) -> registered only when GoTrue says
 *   the email was confirmed (SupabaseService.isEmailConfirmed, the same test signup used); an unconfirmed legacy
 *   user is NOT registered so that person can still be admitted later; if the confirmation cannot be read the
 *   outcome is inconclusive: nothing is deleted and nothing is mailed (a re-submission retries);
 * - every other status (active, invited, suspended) -> registered.
 */
@Injectable()
export class WaitlistPostResponseProcessor {
  constructor(
    private readonly repository: WaitlistRepository,
    private readonly supabase: SupabaseService,
    private readonly mail: MailService,
    private readonly store: AuthBridgeStore,
    private readonly gate: WaitlistGateService,
  ) {}

  async run(email: string, identityKey: string, clientIp?: string): Promise<void> {
    try {
      const registered = await this.isRegistered(email, identityKey);
      if (registered === "unknown") return;
      if (registered) {
        await this.repository.deletePending(identityKey);
        log("waitlist.registered_removed");
        return;
      }
      // ALY-243: the gate decides (auto approval) before any waitlist mail. An approved entry gets the access mail
      // from the gate's port instead, and claimMail only claims entries that are still pending, so the "you're on
      // the list" mail goes out only for an entry that is pending after the evaluation (rejected, redeemed and
      // still-valid approvals are not pending either). evaluate never throws; 'error' leaves the entry pending.
      await this.gate.evaluate({ identityKey, clientIp });
      await this.mailIfPending(email, identityKey);
    } catch {
      LoggerService.logError("waitlist.post_response_failed", {
        service: "WaitlistPostResponseProcessor",
        data: { event: "waitlist.post_response_failed" },
      });
    }
  }

  private async isRegistered(email: string, identityKey: string): Promise<boolean | "unknown"> {
    // by identity key (ALY-237 alias gap): a user registered as jane.doe@gmail.com is seen for jane.doe+x@gmail.com
    const user = await this.repository.findUserByIdentity(email, identityKey);
    if (!user || user.status === "deleted") return false;
    if (user.status !== "inactive") return true;
    try {
      return await this.supabase.isEmailConfirmed(user.id);
    } catch {
      return "unknown";
    }
  }

  private async mailIfPending(email: string, identityKey: string): Promise<void> {
    await sendWaitlistMailIfPending({ repository: this.repository, store: this.store, mail: this.mail }, email, identityKey);
  }
}
