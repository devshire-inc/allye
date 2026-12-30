import { randomUUID } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";
import { LiveRequestError } from "../requests/requests.errors.js";

/**
 * Persistence of Live push subscriptions and of the push claim (ALY-268.9; AC-14, AC-22). Prisma queries only.
 * Raw SQL only for the database clock, the advisory lock and the conditional claim; every value is a bound parameter.
 * Every statement is scoped to the user (`user_id`), so a subscription is only ever read, changed or deleted by its owner.
 */
export interface PushSubscriptionRow {
  id: string;
  user_id: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** `evicted` is the number of the caller's rows deleted to make room (0 or 1). */
export interface PushUpsertResult {
  status: "created" | "updated";
  evicted: number;
}

/** The result of `claimPush`: not won, or won with the run's short id (agent_runs.short_id) and the request's expiry (database rows). */
export type PushClaim = { claimed: false } | { claimed: true; shortId: string | null; expiresAt: Date };

export const PUSH_THROTTLE = { perMinute: 1, perHour: 6, minuteSeconds: 60, hourSeconds: 3600 } as const;

const DB_NOW = Prisma.sql`timezone('utc', now())`;

/** A PostgreSQL unique violation (23505) as Prisma surfaces it from a raw statement (P2010 with the SQLSTATE) or a model write (P2002). */
function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code === "P2002") return true;
  const meta = error.meta as { code?: unknown } | undefined;
  return error.code === "P2010" && (meta?.code === "23505" || /\b23505\b/.test(error.message));
}

@Injectable()
export class LivePushRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The idempotent upsert and heartbeat of ALY-274 (AC-05, AC-06, AC-07, D-04, D-05, D-06), in one transaction under a per-user
   * advisory lock:
   *  - the endpoint is held by ANOTHER user: invalid_subscription before any write (so nothing is evicted or changed);
   *  - the caller's own row: keys and `last_ok_at` (database clock) are refreshed;
   *  - a new endpoint with `max` rows already: the row with the oldest confirmation (null first, then oldest creation) is deleted
   *    and the new one inserted, in the same transaction;
   *  - a unique violation on the INSERT (another user took the endpoint between the lookup and the insert) is the same
   *    invalid_subscription, and the whole transaction, eviction included, rolls back.
   */
  async upsert(userId: string, endpoint: string, keys: { p256dh: string; auth: string }, max: number): Promise<PushUpsertResult> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`live-push-sub:${userId}`}, 0))`);
      const owner = await tx.$queryRaw<{ user_id: string }[]>(Prisma.sql`SELECT user_id FROM live_push_subscriptions WHERE endpoint = ${endpoint}`);
      if (owner.length > 0 && owner[0].user_id !== userId) throw new LiveRequestError("invalid_subscription");
      if (owner.length > 0) {
        const updated = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          UPDATE live_push_subscriptions SET keys = ${JSON.stringify(keys)}::jsonb, last_ok_at = ${DB_NOW}
           WHERE user_id = ${userId} AND endpoint = ${endpoint} RETURNING id`);
        if (updated.length > 0) return { status: "updated" as const, evicted: 0 };
      }
      const counted = await tx.$queryRaw<{ n: number | bigint }[]>(Prisma.sql`SELECT count(*)::int AS n FROM live_push_subscriptions WHERE user_id = ${userId}`);
      let evicted = 0;
      if (Number(counted[0]?.n ?? 0) >= max) {
        const removed = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          DELETE FROM live_push_subscriptions WHERE id = (
            SELECT id FROM live_push_subscriptions WHERE user_id = ${userId}
             ORDER BY last_ok_at ASC NULLS FIRST, created_at ASC LIMIT 1)
             AND user_id = ${userId} RETURNING id`);
        evicted = removed.length;
      }
      try {
        await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          INSERT INTO live_push_subscriptions (id, user_id, endpoint, keys, created_at, last_ok_at)
          VALUES (${randomUUID()}, ${userId}, ${endpoint}, ${JSON.stringify(keys)}::jsonb, ${DB_NOW}, ${DB_NOW})
          RETURNING id`);
      } catch (error) {
        if (isUniqueViolation(error)) throw new LiveRequestError("invalid_subscription");
        throw error;
      }
      return { status: "created" as const, evicted };
    });
  }

  /** Deletes the caller's own subscription for this endpoint; false when there was none. */
  async deleteByEndpoint(userId: string, endpoint: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ id: string }[]>(
      Prisma.sql`DELETE FROM live_push_subscriptions WHERE user_id = ${userId} AND endpoint = ${endpoint} RETURNING id`,
    );
    return rows.length > 0;
  }

  /** Prune: the push service said the endpoint is gone. */
  async deleteById(userId: string, id: string): Promise<void> {
    await this.prisma.$executeRaw(Prisma.sql`DELETE FROM live_push_subscriptions WHERE user_id = ${userId} AND id = ${id}`);
  }

  /** Logout / user removal: every subscription of the user. */
  async deleteAllForUser(userId: string): Promise<number> {
    return this.prisma.$executeRaw(Prisma.sql`DELETE FROM live_push_subscriptions WHERE user_id = ${userId}`);
  }

  /**
   * The send audience (ALY-274 AC-08, BR-03): only rows confirmed inside `withinSeconds` by the database clock; a null or older
   * `last_ok_at` is neither sent to nor counted. `limit` bounds the fan-out (the cap of 10 per user already does).
   */
  async listForUser(userId: string, withinSeconds: number, limit = 10): Promise<PushSubscriptionRow[]> {
    return this.prisma.$queryRaw<PushSubscriptionRow[]>(Prisma.sql`
      SELECT id, user_id, endpoint, keys FROM live_push_subscriptions
       WHERE user_id = ${userId} AND last_ok_at IS NOT NULL AND last_ok_at > ${DB_NOW} - make_interval(secs => ${withinSeconds})
       ORDER BY created_at LIMIT ${limit}`);
  }

  /**
   * ALY-274 AC-09, D-12: the circuit trip. Sets `last_ok_at` to NULL on the user's subscriptions confirmed AT OR BEFORE
   * `notAfter` (the database-clock instant of the newest counted unseen expiry, read from a timestamp(3) UTC column), so a heartbeat
   * the owner posted after the trip (opening the app) survives later opens and the reset is self-healing. Idempotent (rows already
   * null are skipped); returns the rows changed. No new column. `notAfter` travels as an ISO string cast to timestamptz and
   * moved to the UTC `timestamp` the columns hold, so no app-clock or session-timezone value is mixed in.
   * Run AFTER the open transaction, never inside it.
   */
  async clearHeartbeat(userId: string, notAfter: Date): Promise<number> {
    return this.prisma.$executeRaw(Prisma.sql`
      UPDATE live_push_subscriptions SET last_ok_at = NULL
       WHERE user_id = ${userId} AND last_ok_at IS NOT NULL
         AND last_ok_at <= (${notAfter.toISOString()}::timestamptz AT TIME ZONE 'UTC')`);
  }

  /**
   * ALY-274 AC-15: the retention of push subscriptions, by the database clock. A row whose `last_ok_at` is older than
   * `retentionSeconds`, or that was never confirmed and was created longer ago than that. Returns the rows deleted.
   */
  async deleteStale(retentionSeconds: number): Promise<number> {
    return this.prisma.$executeRaw(Prisma.sql`
      DELETE FROM live_push_subscriptions
       WHERE (last_ok_at IS NOT NULL AND last_ok_at < ${DB_NOW} - make_interval(secs => ${retentionSeconds}))
          OR (last_ok_at IS NULL AND created_at < ${DB_NOW} - make_interval(secs => ${retentionSeconds}))`);
  }

  /** A send succeeded: the subscription is a live audience (database clock). */
  async markOk(userId: string, id: string): Promise<void> {
    await this.prisma.$executeRaw(
      Prisma.sql`UPDATE live_push_subscriptions SET last_ok_at = ${DB_NOW} WHERE user_id = ${userId} AND id = ${id}`,
    );
  }

  /**
   * The one-notification-per-request claim, with the throttles, in one statement under a per-user advisory lock (database clock):
   * the request must be pending, answerable, unexpired and never pushed; the user and the run each must have fewer than one claim
   * in the last minute and fewer than six in the last hour. When this call won the claim (and so may send) it also returns, from the
   * database rows, the run's short id and the request's expiry (ALY-274 D-01: the link and the TTL of the push).
   */
  async claimPush(tenantId: string, userId: string, requestId: string, runId: string): Promise<PushClaim> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`live-push-claim:${tenantId}:${userId}`}, 0))`);
      const t = PUSH_THROTTLE;
      const rows = await tx.$queryRaw<{ id: string; expires_at: Date; short_id: string | null }[]>(Prisma.sql`
        UPDATE live_requests r SET pushed_at = ${DB_NOW}
         WHERE r.id = ${requestId} AND r.tenant_id = ${tenantId} AND r.user_id = ${userId} AND r.run_id = ${runId}
           AND r.state = 'pending' AND r.answerable AND r.pushed_at IS NULL AND r.expires_at > ${DB_NOW}
           AND (SELECT count(*) FROM live_requests p WHERE p.tenant_id = ${tenantId} AND p.user_id = ${userId}
                   AND p.pushed_at > ${DB_NOW} - make_interval(secs => ${t.minuteSeconds})) < ${t.perMinute}
           AND (SELECT count(*) FROM live_requests p WHERE p.tenant_id = ${tenantId} AND p.user_id = ${userId}
                   AND p.pushed_at > ${DB_NOW} - make_interval(secs => ${t.hourSeconds})) < ${t.perHour}
           AND (SELECT count(*) FROM live_requests p WHERE p.tenant_id = ${tenantId} AND p.run_id = ${runId}
                   AND p.pushed_at > ${DB_NOW} - make_interval(secs => ${t.minuteSeconds})) < ${t.perMinute}
           AND (SELECT count(*) FROM live_requests p WHERE p.tenant_id = ${tenantId} AND p.run_id = ${runId}
                   AND p.pushed_at > ${DB_NOW} - make_interval(secs => ${t.hourSeconds})) < ${t.perHour}
        RETURNING r.id, r.expires_at,
                  (SELECT a.short_id FROM agent_runs a WHERE a.id = r.run_id AND a.tenant_id = r.tenant_id) AS short_id`);
      if (rows.length === 0) return { claimed: false };
      return { claimed: true, shortId: rows[0].short_id ?? null, expiresAt: new Date(rows[0].expires_at) };
    });
  }
}
