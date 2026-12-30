import { Inject, Injectable, Optional } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { LoggerService } from "../../../common/logging/logger.service.js";
import { AGENT_RUN_TEXTS, type AgentRunTextsPort } from "../../agent-runs/agent-runs.service.js";
import { KbSweeperLock } from "../../kb/sweepers/sweeper-lock.js";
import { LivePushRepository } from "../infrastructure/live-push.repository.js";
import { LiveRequestsRepository, type LiveRequestRef } from "../infrastructure/live-requests.repository.js";
import { LIVE_PUSH_RETENTION_SECONDS } from "../push/push-window.js";
import { LiveRequestsService } from "./requests.service.js";

/** KbSweeperLock adds the `kb:sweeper:` prefix. Its own lock: it never blocks the agent runs sweeper. */
export const LIVE_REQUESTS_SWEEPER_LOCK = "live:requests";
/** Six-field cron: every 30 seconds (AC-11, AC-16). */
export const LIVE_REQUESTS_SWEEPER_CRON = "*/30 * * * * *";
const SWEEPER_TIMEOUT_MS = 30_000;
/** Rows handled per list per tick; the next tick takes the rest. */
export const LIVE_REQUESTS_SWEEPER_BATCH = 200;
/** AC-24 backstop: a request older than this never keeps its texts. */
export const LIVE_REQUEST_TEXT_MAX_AGE_SECONDS = 24 * 60 * 60;

export interface LiveRequestsSweepSummary {
  /** Another instance holds the lock: this one did nothing. */
  lockHeld: boolean;
  expired: number;
  undelivered: number;
  textsCleared: number;
  /** ALY-274 AC-15: push subscriptions deleted by the retention sweep. */
  pushPruned: number;
}

interface Candidates {
  expired: LiveRequestRef[];
  unacked: LiveRequestRef[];
  staleTexts: number;
  staleDecisionTexts: number;
  textOwners: Array<{ tenant_id: string; user_id: string }>;
}

/**
 * Live requests sweeper (ALY-268.5; AC-11, AC-16 "expires stale pending", AC-18, AC-24). Every 30 s:
 *  1. pending rows past `expires_at` -> expired (audit `expired`, texts nulled);
 *  2. answered rows with no ack past expiresAt + grace -> undelivered (markUndelivered);
 *  3. texts: any row older than 24 h that still has them (phrase, questions, and the typed decision.message / answers[].other), and the pending rows of an owner whose Detailed Live is off;
 *  4. ALY-274 AC-15: push subscriptions past the 60 day retention (the only rows this sweeper deletes; none of them is a Live request).
 * Time is ALWAYS the database clock (SQL now() inside the repository; no JS clock here). Live request deletion is not done here:
 * retention is the security-definer function called with the run's own deletion. Idempotent: every change is a conditional UPDATE.
 *
 * The advisory lock covers the selection only (cheap reads and the stale-text UPDATE on the lock's transaction). The state
 * changes run after it on their own short transactions, never on a second connection while the lock transaction holds one
 * Two instances racing past an expired lock is harmless because each change is conditional and audits once.
 */
@Injectable()
export class LiveRequestsSweeper {
  constructor(
    private readonly lock: KbSweeperLock,
    private readonly repository: LiveRequestsRepository,
    private readonly service: LiveRequestsService,
    @Optional() @Inject(AGENT_RUN_TEXTS) private readonly texts?: AgentRunTextsPort,
    /** ALY-274.4 AC-15: the push subscriptions, for the retention sweep. Without it nothing is pruned. */
    @Optional() private readonly push?: LivePushRepository,
  ) {}

  @Cron(LIVE_REQUESTS_SWEEPER_CRON)
  async tick(): Promise<void> {
    try {
      const summary = await this.runOnce();
      if (summary.expired + summary.undelivered + summary.textsCleared + summary.pushPruned > 0) {
        LoggerService.logInfo("live requests sweeper run", { service: "LiveRequestsSweeper", method: "tick", data: { ...summary } });
      }
    } catch (error) {
      LoggerService.logWarn("live requests sweeper failed", {
        service: "LiveRequestsSweeper",
        method: "tick",
        data: { errorType: error instanceof Error ? error.constructor.name : typeof error },
      });
    }
  }

  async runOnce(): Promise<LiveRequestsSweepSummary> {
    const found = await this.lock.runExclusive<Candidates>(
      LIVE_REQUESTS_SWEEPER_LOCK,
      async (tx) => ({
        expired: await this.repository.listExpiredPending(LIVE_REQUESTS_SWEEPER_BATCH, tx),
        unacked: await this.repository.listUnackedAnswered(this.service.undeliveredGraceSeconds, LIVE_REQUESTS_SWEEPER_BATCH, tx),
        staleTexts: await this.repository.nullStaleTexts(LIVE_REQUEST_TEXT_MAX_AGE_SECONDS, tx),
        staleDecisionTexts: await this.repository.stripStaleDecisionTexts(LIVE_REQUEST_TEXT_MAX_AGE_SECONDS, tx),
        textOwners: await this.repository.listPendingTextOwners(LIVE_REQUESTS_SWEEPER_BATCH, tx),
      }),
      { timeoutMs: SWEEPER_TIMEOUT_MS },
    );
    if (found === null) return { lockHeld: true, expired: 0, undelivered: 0, textsCleared: 0, pushPruned: 0 };

    let expired = 0;
    for (const ref of found.expired) {
      if (await this.each(() => this.service.expireStale(ref.tenant_id, ref.id).then((r) => r !== null))) expired++;
    }
    let undelivered = 0;
    for (const ref of found.unacked) {
      if (await this.each(() => this.service.markUndelivered(ref.tenant_id, ref.id))) undelivered++;
    }
    let textsCleared = found.staleTexts + found.staleDecisionTexts;
    for (const owner of found.textOwners) {
      if (await this.detailedLiveAllowed(owner.user_id)) continue;
      textsCleared += (await this.each(() => this.repository.nullPendingTexts(owner.tenant_id, owner.user_id))) || 0;
    }
    // AC-15: push subscriptions past retention, after the expiry loops and outside the lock transaction (the lock is selection only).
    // Best effort: a failure is logged by `each` without ids and never fails the sweep.
    const push = this.push;
    const pushPruned = push ? (await this.each(() => push.deleteStale(LIVE_PUSH_RETENTION_SECONDS))) || 0 : 0;
    return { lockHeld: false, expired, undelivered, textsCleared, pushPruned };
  }

  /** One row never stops the others; a failure is logged with the error class only. */
  private async each<T>(fn: () => Promise<T>): Promise<T | false> {
    try {
      return await fn();
    } catch (error) {
      LoggerService.logWarn("live requests sweeper row failed", {
        service: "LiveRequestsSweeper",
        method: "runOnce",
        data: { errorType: error instanceof Error ? error.constructor.name : typeof error },
      });
      return false;
    }
  }

  /** Fails closed: an unknown setting reads as off, so the texts go. */
  private async detailedLiveAllowed(userId: string): Promise<boolean> {
    if (!this.texts) return false;
    try {
      return (await this.texts.textsAllowed(userId)) === true;
    } catch {
      return false;
    }
  }
}
