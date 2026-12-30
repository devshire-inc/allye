import { Inject, Injectable, Optional } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { BYTES_PER_MB, PLAN_FEATURES } from "../../../common/plan-limits/plan-limits.constants.js";
import { PlanLimitsService } from "../../../common/plan-limits/plan-limits.service.js";
import { kbLimitExceeded } from "../kb.errors.js";
import { KbLimitsConfig } from "../limits/kb-limits-config.js";
import { KbAttachmentsRepository } from "./attachments.repository.js";

export type QuotaViolation = "tenant" | "personal";

/**
 * Pure decision (D-126): the sums already include every pending and ready row, the new bytes are added once.
 * An infinite cap is off (ALY-342 D-10).
 */
export function evaluateQuota(input: {
  tenantBytes: number | null;
  personalBytes: number | null;
  additionalBytes: number;
  tenantCap: number;
  personalCap: number;
}): QuotaViolation | null {
  const { tenantBytes, personalBytes, additionalBytes } = input;
  if (tenantBytes !== null && tenantBytes + additionalBytes > input.tenantCap) return "tenant";
  if (personalBytes !== null && personalBytes + additionalBytes > input.personalCap) return "personal";
  return null;
}

/** The sum of a cap that is off is not read. */
const isOff = (cap: number) => !Number.isFinite(cap);

/** The safety ceiling is the larger of these two: a fixed size, and this many times the files limit of the plan. */
const CEILING_MIN_BYTES = 5 * 1024 * BYTES_PER_MB;
const CEILING_PLAN_FACTOR = 3;

export const KB_QUOTA_LIMIT_NAMES = {
  tenant: "tenant_attachment_storage",
  personal: "personal_attachment_storage",
} as const;

/**
 * Room for attachments: the optional caps of the operator, per workspace and per personal space (ALY-42
 * D-126, AC-30, AC-58), then the files total of the plan, shared with the project files (ALY-342 BR-08,
 * 403 `PLAN_LIMIT_REACHED`). The plan does not count files of closed spaces, which stay stored until the
 * purge, so a safety ceiling well above the plan limits everything that is stored. Live sums under a
 * per-tenant transaction advisory lock, no counters. `assertWithinQuota` MUST run inside the caller's
 * transaction, after its own `lock_timeout`, and the caller inserts its rows in the same transaction so
 * the next caller sees them. Lock order (README of the kb_core migration): the space-tree lock, when a
 * caller holds one (copy), comes BEFORE this tenant lock, and the plan lock comes after it. No storage
 * I/O may happen between the lock and the commit.
 *
 * The copy slice calls it with the total bytes of every attachment it duplicates and
 * `personalOwnerUserId` set when the target space is the personal space of that member.
 */
@Injectable()
export class KbAttachmentQuota {
  constructor(
    private readonly repo: KbAttachmentsRepository,
    /** Optional caps, off when not set: `KB_LIMIT_TENANT_ATTACHMENT_BYTES`, `KB_LIMIT_PERSONAL_ATTACHMENT_BYTES`. */
    @Optional() private readonly limits: KbLimitsConfig = new KbLimitsConfig(),
    /** The files total of the plan. Not `@Optional()`: without it the server does not start. */
    @Inject(PlanLimitsService) private readonly planLimits?: PlanLimitsService,
  ) {}

  /**
   * NON-LOCKING pre-check (ALY-42.21): the same decision on sums read without the tenant lock, so a copy
   * that clearly cannot fit is refused before any object is copied. Only the locked `assertWithinQuota`
   * inside the transaction is authoritative (a concurrent copy can still win after this passed).
   */
  async peekWithinQuota(input: { tenantId: string; additionalBytes: number; personalOwnerUserId: string | null }): Promise<void> {
    const { tenantId, additionalBytes, personalOwnerUserId: owner } = input;
    const caps = this.caps;
    const ceiling = await this.ceilingOf(tenantId);
    const tenantBytes = isOff(caps.tenantCap) && isOff(ceiling) ? null : await this.repo.peekTenantBytes(tenantId);
    const personalBytes = isOff(caps.personalCap) || owner === null ? null : await this.repo.peekPersonalBytes(tenantId, owner);
    this.decide({ tenantBytes, personalBytes, additionalBytes, ceiling });
    await this.planLimits?.assertRoomEarly({ tenantId, feature: PLAN_FEATURES.STORAGE_MB, increment: additionalBytes });
  }

  private get caps() {
    const { tenantAttachmentBytes: tenantCap, personalAttachmentBytes: personalCap } = this.limits.values;
    return { tenantCap, personalCap };
  }

  /** Off on an own server and when the plan does not limit files (`resolveLimit` is `null` for both). */
  private async ceilingOf(tenantId: string, tx?: Prisma.TransactionClient): Promise<number> {
    const limitMb = this.planLimits ? await this.planLimits.resolveLimit(tenantId, PLAN_FEATURES.STORAGE_MB, tx) : null;
    return limitMb === null ? Infinity : Math.max(CEILING_MIN_BYTES, CEILING_PLAN_FACTOR * limitMb * BYTES_PER_MB);
  }

  private decide(input: { tenantBytes: number | null; personalBytes: number | null; additionalBytes: number; ceiling: number }): void {
    const { tenantBytes, additionalBytes, ceiling } = input;
    const violation = evaluateQuota({ ...input, ...this.caps });
    if (violation === null) {
      if (tenantBytes === null || tenantBytes + additionalBytes <= ceiling) return;
      throw kbLimitExceeded(KB_QUOTA_LIMIT_NAMES.tenant, {
        hint: "The workspace stores too many attachments, those of deleted teams and archived projects included. They are removed some time after the space closed. Delete attachments or try again later.",
      });
    }
    throw kbLimitExceeded(KB_QUOTA_LIMIT_NAMES[violation], {
      hint:
        violation === "tenant"
          ? "The workspace's attachment storage is full. Delete attachments to free space."
          : "Your personal attachment storage is full. Delete attachments to free space.",
    });
  }

  async assertWithinQuota(
    tx: Prisma.TransactionClient,
    input: {
      tenantId: string;
      additionalBytes: number;
      personalOwnerUserId: string | null;
      /** Runs right after the lock and before the sums (the reserve path frees stale rows here). */
      afterLock?: () => Promise<void>;
    },
  ): Promise<void> {
    const { tenantId, additionalBytes, personalOwnerUserId: owner } = input;
    await this.repo.lockTenantQuota(tx, tenantId);
    if (input.afterLock) await input.afterLock();
    const caps = this.caps;
    const ceiling = await this.ceilingOf(tenantId, tx);
    const tenantBytes = isOff(caps.tenantCap) && isOff(ceiling) ? null : await this.repo.sumTenantBytes(tx, tenantId);
    const personalBytes = isOff(caps.personalCap) || owner === null ? null : await this.repo.sumPersonalBytes(tx, tenantId, owner);
    this.decide({ tenantBytes, personalBytes, additionalBytes, ceiling });
    await this.planLimits?.assertRoom(tx, { tenantId, feature: PLAN_FEATURES.STORAGE_MB, increment: additionalBytes });
  }
}
