import { Inject, Injectable } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { apiError } from "../../common/http/api-error.js";
import { authUnavailable } from "../../common/http/auth-boundary-error.js";
import { LoggerService } from "../../common/logging/logger.service.js";
import { BILLING_SETTINGS, type BillingSettings } from "../../config/billing.js";
import { getFrontendUrl } from "../../config/environments.js";
import { PrismaService } from "../../database/prisma.service.js";

/** What the stored statement of an organization says about the end of its grace (ALY-380 D-144). */
export interface GraceFacts {
  plan: string | null;
  read_only_at: Date | null;
  /** The last time the billing service read the state from the payment provider. */
  checked_at: Date | null;
}

/** Older than this at the end of the grace, a state is too old to lock somebody who may have paid. */
const MAX_STATE_AGE_MS = 48 * 60 * 60 * 1000;

/**
 * Where an organization stands between paying and read-only. `stale`: the end of the grace has passed, but the state was read more than
 * 48 hours before it, so the grace goes on until a fresh statement comes.
 */
export function gracePhase(facts: GraceFacts | null, now: Date = new Date()): "none" | "grace" | "stale" | "read_only" {
  // an organization whose statement does not say "team" is never in grace or read-only (BR-07)
  if (facts?.plan !== "team" || facts.read_only_at === null) return "none";
  const end = facts.read_only_at.getTime();
  if (now.getTime() < end) return "grace";
  return facts.checked_at !== null && end - facts.checked_at.getTime() <= MAX_STATE_AGE_MS ? "read_only" : "stale";
}

/** Above this many organizations the memory of what was logged starts again. */
const MAX_LOGGED = 10_000;

const WHY: Readonly<Record<string, string>> = {
  payment_failed: "a payment failed",
  cancelled: "its subscription ended",
};

/**
 * Refuses a write to a read-only organization (ALY-380 D-18, D-54, D-55): the end of the grace is a date, compared with the clock on each
 * write. AuthGuard asks for the organization of the caller; whoever writes another one asks for that one itself.
 */
@Injectable()
export class ReadOnlyCheck {
  /** The end of the grace that was logged for an organization, in this process. */
  private readonly logged = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    @Inject(BILLING_SETTINGS) private readonly settings: Pick<BillingSettings, "enforceReadOnly"> | null,
  ) {}

  /** False on a self-hosted server, without the billing settings and with BILLING_READ_ONLY_ENFORCED=false: then nothing is read. */
  get isOn(): boolean {
    return this.settings?.enforceReadOnly === true;
  }

  /** One read by primary key, on `db` when the caller has a transaction. A failed read refuses with 503: never a write on a guess. */
  async assertWritable(organization: string, db: Prisma.TransactionClient = this.prisma, requestId?: string): Promise<void> {
    if (!this.isOn) return;
    const row = await db.organizationEntitlement
      .findUnique({ where: { tenant_id: organization }, select: { plan: true, read_only_at: true, checked_at: true, reason: true } })
      .catch((error: unknown) => {
        throw authUnavailable(error, requestId);
      });
    if (!row?.read_only_at || gracePhase(row) !== "read_only") return;
    this.logStart(organization, row.read_only_at);
    const fixUrl = `${getFrontendUrl().replace(/\/+$/, "")}/settings?tab=plan`;
    const why = WHY[row.reason ?? ""] ?? "it is not paid";
    throw apiError(
      "ORGANIZATION_READ_ONLY",
      `This organization is read-only because ${why}. Nothing was saved. A person who manages the organization can fix this at ${fixUrl}`,
      { reason: row.reason ?? "unknown", since: row.read_only_at.toISOString(), fixUrl },
    );
  }

  private logStart(organization: string, since: Date): void {
    if (this.logged.get(organization) === since.getTime()) return;
    if (this.logged.size >= MAX_LOGGED) this.logged.clear();
    this.logged.set(organization, since.getTime());
    LoggerService.logInfo("organization.read_only_started", { service: "ReadOnlyCheck", data: { organization, since: since.toISOString() } });
  }
}
