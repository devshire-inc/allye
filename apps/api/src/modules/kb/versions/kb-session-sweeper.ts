import { Injectable } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { Prisma } from "@prisma/client";
import { LoggerService } from "../../../common/logging/logger.service.js";
import { markPageDirty } from "../pages/save-hooks.js";
import { KbSweeperLock } from "../sweepers/sweeper-lock.js";
import { KbVersionsRepository } from "./kb-versions.repository.js";
import { IDLE_WINDOW_MS } from "./kb-versions.service.js";

export const KB_SESSION_SWEEPER_LOCK = "kb-session-close";
/** Rows closed per exclusive transaction. */
export const KB_SESSION_SWEEPER_BATCH = 200;
/** Full batches drained per tick, so one run stays bounded. */
const MAX_BATCHES_PER_TICK = 10;
const SWEEPER_TIMEOUT_MS = 30_000;

type SweeperRepo = Pick<KbVersionsRepository, "listIdleSessions" | "lockPageRow" | "closeIdleSession">;

/**
 * One bounded batch (D-12, AC-08): for each open row idle for more than the window, take the PAGE
 * row lock (the lock a save takes), then close the row only if it is STILL open and STILL idle. A
 * save that won the lock either refreshed `last_save_at` or closed the session itself, so exactly
 * one version exists per session. Closing marks the page dirty in the same transaction (AC-56).
 * Idempotent; spaces and projects are not consulted, so archived projects keep working (AC-04).
 */
export async function closeIdleBatch(tx: Prisma.TransactionClient, versions: SweeperRepo, now?: Date): Promise<number> {
  const idle = await versions.listIdleSessions(tx, { idleMs: IDLE_WINDOW_MS, limit: KB_SESSION_SWEEPER_BATCH, now });
  let closed = 0;
  for (const session of idle) {
    if (!(await versions.lockPageRow(tx, session.tenantId, session.pageId))) continue;
    if (!(await versions.closeIdleSession(tx, { id: session.id, idleMs: IDLE_WINDOW_MS, now }))) continue;
    await markPageDirty(tx, { tenantId: session.tenantId, pageIds: [session.pageId] });
    closed += 1;
  }
  return closed;
}

@Injectable()
export class KbSessionSweeper {
  constructor(
    private readonly lock: KbSweeperLock,
    private readonly versions: KbVersionsRepository,
  ) {}

  /** `null` when another instance holds the lock (skipped), else the number of sessions closed. */
  async closeIdleSessions(now?: Date): Promise<number | null> {
    return this.lock.runExclusive(KB_SESSION_SWEEPER_LOCK, (tx) => closeIdleBatch(tx, this.versions, now), {
      timeoutMs: SWEEPER_TIMEOUT_MS,
    });
  }

  /** Every minute (the period is at most 60 s, AC-08). Never throws out of the timer; logs codes only. */
  @Cron("*/1 * * * *")
  async tick(): Promise<void> {
    try {
      for (let i = 0; i < MAX_BATCHES_PER_TICK; i += 1) {
        const closed = await this.closeIdleSessions();
        if (closed === null || closed < KB_SESSION_SWEEPER_BATCH) return;
      }
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      try {
        LoggerService.logError("kb session sweeper failed", {
          service: "KbSessionSweeper",
          method: "tick",
          data: { code: typeof code === "string" ? code : "KB_SESSION_SWEEPER_FAILED" },
        });
      } catch {
        // logging must never throw out of the timer either
      }
    }
  }
}
