import { Injectable, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Cron } from "@nestjs/schedule";
import { LoggerService } from "../../common/logging/logger.service.js";
import { MailService } from "../../common/mail/mail.service.js";
import { renderAccessMail } from "../../common/mail/templates/access.template.js";
import { renderWelcomeMail } from "../../common/mail/templates/welcome.template.js";
import { getFrontendUrl } from "../../config/environments.js";
import { PrismaService } from "../../database/prisma.service.js";
import { LinkService } from "../auth-bridge/link.service.js";
import { WaitlistRepository } from "../waitlist/waitlist.repository.js";
import { AccessLinkService } from "./access-link.service.js";
import { AccessMailPort } from "./access-mail.port.js";
import { getDiscordInviteUrl } from "./gate.config.js";

/** Entries handled per poll tick (oldest approval first). */
export const ACCESS_MAIL_BATCH = 50;
const HOUR_MS = 3_600_000;
/** Distinct from the KB sweeper locks (their key prefix is "kb:sweeper:"). */
const POLL_LOCK_KEY = "allye:access-mail-dispatcher";

function log(level: "info" | "warn" | "error", event: string, data: Record<string, unknown> = {}): void {
  try {
    const context = { service: "AccessMailDispatcher", data: { event, ...data } };
    if (level === "info") LoggerService.logInfo(event, context);
    else if (level === "warn") LoggerService.logWarn(event, context);
    else LoggerService.logError(event, context);
  } catch {
    // logging never turns into an exception
  }
}

/**
 * Access and welcome mails of the gated alpha (ALY-243 D-52, D-56). Never logs an address.
 *
 * sendAccessMail(entryId) is the single send path, used by the gate right after an approval commits AND by the
 * minute poller (which is what delivers operator-approved entries, approved by the SQL function that never calls
 * the gate's port). Exactly-once is the atomic claim (WaitlistRepository.claimAccessMail): it stamps
 * access_mail_sent_at and counts the mail only while the entry is approved, unexpired, not mailed for this
 * approval and below 3 mails (BR-15), so concurrent runners and instances send one mail. The link is issued after
 * the claim with ttl = the time left of the reserved slot, so it expires exactly with the slot (24h auto, 72h
 * operator). 24h spacing between two mails of one entry follows from the claim: a new mail needs a new approval
 * (which clears the stamp) and a new approval needs the previous slot to have expired (at least 24h).
 *
 * Nothing delivered (provider failure, link store failure, or the per-recipient access cap kind) => the claim is
 * RELEASED (stamp back to NULL, count back) and the poller retries on a later tick until the slot expires. A mail that was actually handed to the provider keeps its claim.
 */
@Injectable()
export class AccessMailDispatcher implements AccessMailPort {
  /** In-process re-entrancy guard: a slow tick must not overlap the next timer fire. */
  private running = false;

  constructor(
    private readonly repository: WaitlistRepository,
    private readonly accessLinks: AccessLinkService,
    private readonly links: LinkService,
    private readonly mail: MailService,
    private readonly prisma: PrismaService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  async sendAccessMail(entryId: string): Promise<void> {
    let claimed = false;
    try {
      const claim = await this.repository.claimAccessMail(entryId);
      if (!claim) return;
      claimed = true;
      if (!(await this.links.checkMailCap("access", claim.email, undefined, "neutral"))) {
        await this.release(entryId);
        log("warn", "dispatcher.mail_capped");
        return;
      }
      const mode = claim.approval_mode === "manual" ? "manual" : "auto";
      const { token } = await this.accessLinks.issue(entryId, { mode, ttlMs: claim.ttl_ms });
      const linkUrl = `${getFrontendUrl().replace(/\/+$/, "")}/create-account#token=${token}`;
      const rendered = renderAccessMail({
        linkUrl,
        validForHours: Math.max(1, Math.round(claim.ttl_ms / HOUR_MS)),
        discordUrl: getDiscordInviteUrl(this.config),
      });
      const result = await this.mail.send({ to: claim.email, type: "access", ...rendered });
      if (!result.ok) {
        await this.release(entryId);
        log("error", "dispatcher.mail_failed", { reason: "provider" });
      }
    } catch {
      if (claimed) await this.release(entryId);
      log("error", "dispatcher.mail_failed", { reason: "exception" });
    }
  }

  /** Every minute: delivers access mails that are due (operator approvals, retries after a cap or a failure). */
  @Cron("* * * * *")
  async poll(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      // The lock only guards the selection (short transaction, like the KB reindex sweeper); overlapping runners
      // are safe because each send goes through the atomic claim.
      const due = await this.prisma.$transaction(
        async (tx) => {
          const rows = await tx.$queryRaw<Array<{ acquired: boolean }>>`
            SELECT pg_try_advisory_xact_lock(hashtextextended(${POLL_LOCK_KEY}::text, 0)) AS acquired`;
          if (!rows[0]?.acquired) return null;
          return this.repository.listAccessMailDue(tx, ACCESS_MAIL_BATCH);
        },
        { timeout: 15_000 },
      );
      for (const id of due ?? []) await this.sendAccessMail(id);
    } catch {
      log("error", "dispatcher.poll_failed");
    } finally {
      this.running = false;
    }
  }

  /** Welcome mail after the account exists (243.4). Never throws; true when the provider accepted it. */
  async sendWelcome(email: string): Promise<boolean> {
    try {
      const rendered = renderWelcomeMail({
        linkUrl: `${getFrontendUrl().replace(/\/+$/, "")}/login`,
        discordUrl: getDiscordInviteUrl(this.config),
      });
      const result = await this.mail.send({ to: email, type: "welcome", ...rendered });
      if (result.ok) return true;
    } catch {
      // fall through to the log
    }
    log("error", "dispatcher.welcome_failed");
    return false;
  }

  private async release(entryId: string): Promise<void> {
    try {
      await this.repository.releaseAccessMail(entryId);
    } catch {
      log("error", "dispatcher.release_failed");
    }
  }
}
