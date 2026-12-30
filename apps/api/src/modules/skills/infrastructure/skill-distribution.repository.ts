import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, SkillDistribution, SkillDistributionStatus, SkillRevisionStatus } from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";
import { OPEN_TEAM } from "../../../access/identity/open-team.js";
import { DISTRIBUTION_INSTALL_KINDS, type DistributionInstallKind, type RollbackAudit, type RuntimeEvidence } from "../dto/skill-distribution.dto.js";

export type DistributionLedgerRecord = Pick<
  SkillDistribution,
  | "id"
  | "skill_id"
  | "release_id"
  | "previous_release_id"
  | "runtime"
  | "target"
  | "expected_hash"
  | "base_observed_hash"
  | "observed_hash"
  | "idempotency_key"
  | "status"
  | "requested_by"
  | "origin"
  | "runtime_version"
  | "requested_at"
  | "applied_at"
  | "applied_by"
  | "failed_at"
  | "failed_by"
  | "failure_code"
  | "failure_diagnostic"
  | "created_at"
  | "updated_at"
>;

export type DistributionRuntimeEvidence = RuntimeEvidence & { runtime: string; releaseId: string };

export type DistributionRequestPersistenceInput = {
  skillId: string;
  releaseId: string;
  runtime: string;
  target: string;
  baseReleaseId: string | null;
  baseObservedHash: string;
  expectedHash: string;
  idempotencyKey: string;
  actorId: string;
  origin: string;
  /** Informational only (BR-10): stored on the new row, never part of idempotency matching. */
  runtimeVersion: string;
  /** Explicit reinstall (D-05). baseObservedHash is already derived from it by the caller. */
  reinstall?: ReinstallObservation;
};

export type ReinstallObservation = {
  observedLocalState: "missing" | "modified";
  observedLocalHash?: string;
};

export type DistributionRequestResult =
  | {
    outcome: "pending" | "applied" | "failed" | "noop";
    distribution: DistributionLedgerRecord;
    audit?: RollbackAudit;
    /** A reinstall request created an ordinary row because the caller had no applied row. */
    reinstallFallback?: true;
  }
  | { outcome: "conflict"; distribution: DistributionLedgerRecord | null; diagnostic: string };

export type RollbackRequestPersistenceInput = {
  skillId: string;
  releaseId: string;
  runtime: string;
  target: string;
  baseObservedHash: string;
  expectedHash: string;
  idempotencyKey: string;
  actorId: string;
  /** Optional ledger-owner selectors (D-33); at most one is set. The owner defaults to the actor's own ledger rules. */
  requestedBy?: string;
  distributionId?: string;
  origin: "api:rollback";
  reason: string | null;
  /** Informational only (BR-10): stored on the new row, never part of idempotency matching. */
  runtimeVersion: string;
};

export type RollbackOwnerLookup = {
  skillId: string;
  runtime: string;
  target: string;
  callerId: string;
  requestedBy?: string;
  distributionId?: string;
};

export type RollbackOwnerResolution =
  | { outcome: "owner"; ownerId: string }
  | { outcome: "ambiguous" }
  | { outcome: "invalid_distribution" };

const ROLLBACK_ORIGIN = "api:rollback";
const REINSTALL_ORIGIN = "api:reinstall";
export const LEDGER_OWNER_REQUIRED = "LEDGER_OWNER_REQUIRED";
const SHA_256_HEX = /^[a-f0-9]{64}$/i;

@Injectable()
export class SkillDistributionRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The one read behind every use of an install record. A record of a team skill in a deleted team is not found, also
   * for the person who requested it (ALY-361 BR-04).
   */
  async findById(id: string): Promise<DistributionLedgerRecord | null> {
    return this.prisma.skillDistribution.findUnique({
      where: { id, skill: { OR: [{ team_id: null }, { team: OPEN_TEAM }] } },
    });
  }

  async findEvidence(distributionId: string): Promise<DistributionRuntimeEvidence | undefined> {
    const entry = await this.prisma.auditLog.findFirst({
      where: {
        action: "SKILL_DISTRIBUTION_SUCCEEDED",
        entity: "skill_distribution",
        entity_id: distributionId,
      },
      orderBy: { created_at: "desc" },
    });
    if (!entry) return undefined;
    try {
      const metadata = JSON.parse(entry.metadata) as Record<string, unknown>;
      if (
        typeof metadata.runtime !== "string"
        || typeof metadata.observed_hash !== "string"
        || typeof metadata.release_id !== "string"
        || typeof metadata.runtime_version !== "string"
        || typeof metadata.verified_at !== "string"
      ) return undefined;
      const piPackage = metadata.pi_package;
      const installKind = metadata.install_kind;
      if (
        installKind !== undefined
        && installKind !== null
        && !DISTRIBUTION_INSTALL_KINDS.includes(installKind as DistributionInstallKind)
      ) return undefined;
      // A directory install is proven by the tree hash alone and never carries a receipt.
      const directoryInstall = installKind === "directory";
      if (directoryInstall && piPackage !== undefined) return undefined;
      if (metadata.runtime === "pi" && !directoryInstall) {
        if (!piPackage || typeof piPackage !== "object" || Array.isArray(piPackage)) return undefined;
        const receipt = piPackage as Record<string, unknown>;
        if (
          receipt.releaseId !== metadata.release_id
          || receipt.canonicalHash !== metadata.observed_hash
          || typeof receipt.packageSource !== "string"
          || typeof receipt.packageVersion !== "string"
          || typeof receipt.packageManifestDigest !== "string"
          || typeof receipt.packageContentDigest !== "string"
          || typeof receipt.layoutIdentity !== "string"
          || !receipt.packageSource.trim()
          || !receipt.packageVersion.trim()
          || !receipt.layoutIdentity.trim()
          || !SHA_256_HEX.test(receipt.canonicalHash)
          || !SHA_256_HEX.test(receipt.packageManifestDigest)
          || !SHA_256_HEX.test(receipt.packageContentDigest)
        ) return undefined;
      }
      return {
        runtime: metadata.runtime,
        releaseId: metadata.release_id,
        observedHash: metadata.observed_hash,
        runtimeVersion: metadata.runtime_version,
        verifiedAt: metadata.verified_at,
        ...(metadata.runtime === "pi" && !directoryInstall ? { piPackage: piPackage as RuntimeEvidence["piPackage"] } : {}),
        ...(typeof installKind === "string" ? { installKind: installKind as DistributionInstallKind } : {}),
      };
    } catch {
      return undefined;
    }
  }

  async request(input: DistributionRequestPersistenceInput): Promise<DistributionRequestResult> {
    try {
      return await this.prisma.$transaction(async (tx: Prisma.TransactionClient): Promise<DistributionRequestResult> => {
        await this.lockTarget(tx, input.skillId, input.runtime, input.actorId, input.target);

        const original = await tx.skillDistribution.findUnique({
          where: {
            skill_id_idempotency_key: {
              skill_id: input.skillId,
              idempotency_key: input.idempotencyKey,
            },
          },
        });
        if (original) {
          if (!this.matchesRequestFingerprint(original, input)) {
            throw new ConflictException("Idempotency key is already bound to a different distribution operation");
          }
          return this.originalResult(original);
        }

        // The ledger is (skill, runtime, requested_by, target): another user's
        // applied row never produces noop, conflict or a reinstall prior.
        const active = await tx.skillDistribution.findFirst({
          where: {
            skill_id: input.skillId,
            runtime: input.runtime,
            target: input.target,
            requested_by: input.actorId,
            status: SkillDistributionStatus.applied,
            ...(input.origin === "api:export" ? { origin: "api:export" } : {}),
          },
          orderBy: [{ applied_at: "desc" }, { id: "desc" }],
        });

        const reinstall = input.origin === "api:export" ? undefined : input.reinstall;
        if (reinstall) {
          if (active) {
            const row = await tx.skillDistribution.create({
              data: {
                skill_id: input.skillId,
                release_id: input.releaseId,
                previous_release_id: active.release_id === input.releaseId ? active.previous_release_id : active.release_id,
                runtime: input.runtime,
                target: input.target,
                expected_hash: input.expectedHash,
                base_observed_hash: input.baseObservedHash,
                idempotency_key: input.idempotencyKey,
                status: SkillDistributionStatus.pending,
                requested_by: input.actorId,
                origin: REINSTALL_ORIGIN,
                runtime_version: input.runtimeVersion,
              },
            });
            await this.writeReinstallAudit(tx, row, reinstall, active.id);
            return { outcome: "pending", distribution: row };
          }
          const fallback = await tx.skillDistribution.create({
            data: {
              skill_id: input.skillId,
              release_id: input.releaseId,
              previous_release_id: null,
              runtime: input.runtime,
              target: input.target,
              expected_hash: input.expectedHash,
              // Replays compare this column with the hash derived from the payload.
              base_observed_hash: input.baseObservedHash,
              idempotency_key: input.idempotencyKey,
              status: SkillDistributionStatus.pending,
              requested_by: input.actorId,
              origin: input.origin,
              runtime_version: input.runtimeVersion,
            },
          });
          if (reinstall.observedLocalState === "modified") {
            await this.writeReinstallAudit(tx, fallback, reinstall, null);
          }
          return { outcome: "pending", distribution: fallback, reinstallFallback: true };
        }

        if (active?.release_id === input.releaseId) {
          return { outcome: "noop", distribution: active };
        }

        if (!active) {
          if (input.baseReleaseId !== null) {
            return {
              outcome: "conflict",
              distribution: null,
              diagnostic: "No applied distribution exists for the requested runtime and target",
            };
          }
          const pending = await tx.skillDistribution.create({
            data: {
              skill_id: input.skillId,
              release_id: input.releaseId,
              previous_release_id: null,
              runtime: input.runtime,
              target: input.target,
              expected_hash: input.expectedHash,
              // TEMA-2163 requires this non-null SHA-256 column. On an initial
              // operation it is a structural sentinel, not runtime evidence.
              base_observed_hash: input.expectedHash,
              idempotency_key: input.idempotencyKey,
              status: SkillDistributionStatus.pending,
              requested_by: input.actorId,
              origin: input.origin,
              runtime_version: input.runtimeVersion,
            },
          });
          return { outcome: "pending", distribution: pending };
        }

        const baseHash = active.observed_hash ?? active.expected_hash;
        if (active.release_id !== input.baseReleaseId || baseHash !== input.baseObservedHash) {
          return {
            outcome: "conflict",
            distribution: active,
            diagnostic: "Base release or observed hash no longer matches the active distribution",
          };
        }

        const pending = await tx.skillDistribution.create({
          data: {
            skill_id: input.skillId,
            release_id: input.releaseId,
            previous_release_id: active.release_id,
            runtime: input.runtime,
            target: input.target,
            expected_hash: input.expectedHash,
            base_observed_hash: input.baseObservedHash,
            idempotency_key: input.idempotencyKey,
            status: SkillDistributionStatus.pending,
            requested_by: input.actorId,
            origin: input.origin,
            runtime_version: input.runtimeVersion,
          },
        });
        return { outcome: "pending", distribution: pending };
      });
    } catch (error) {
      if (!this.isUniqueViolation(error)) throw error;
      const original = await this.findBySkillAndIdempotency(input.skillId, input.idempotencyKey);
      if (!original) throw error;
      if (!this.matchesRequestFingerprint(original, input)) {
        throw new ConflictException("Idempotency key is already bound to a different distribution operation");
      }
      return this.originalResult(original);
    }
  }

  private matchesRequestFingerprint(
    original: DistributionLedgerRecord,
    input: DistributionRequestPersistenceInput,
  ): boolean {
    // D-18: the server-chosen origin (api, api:reinstall) and a server-derived
    // previous_release_id are never compared; only the export/install split is.
    return (original.origin === "api:export") === (input.origin === "api:export")
      && original.release_id === input.releaseId
      && original.runtime === input.runtime
      && original.target === input.target
      && original.expected_hash === input.expectedHash
      && original.base_observed_hash === input.baseObservedHash
      && (input.baseReleaseId === null || original.previous_release_id === input.baseReleaseId)
      && original.requested_by === input.actorId;
  }

  /**
   * Chooses the single ledger a rollback acts on (D-33). Runs before the
   * advisory lock; requestRollback re-reads the owner's latest row inside it.
   */
  async resolveRollbackOwner(lookup: RollbackOwnerLookup): Promise<RollbackOwnerResolution> {
    if (lookup.requestedBy) return { outcome: "owner", ownerId: lookup.requestedBy };
    const onTarget = {
      skill_id: lookup.skillId,
      runtime: lookup.runtime,
      target: lookup.target,
      status: SkillDistributionStatus.applied,
    };
    if (lookup.distributionId) {
      const named = await this.prisma.skillDistribution.findFirst({
        where: { id: lookup.distributionId, ...onTarget },
        select: { requested_by: true },
      });
      return named
        ? { outcome: "owner", ownerId: named.requested_by }
        : { outcome: "invalid_distribution" };
    }
    const own = await this.prisma.skillDistribution.findFirst({
      where: { ...onTarget, requested_by: lookup.callerId },
      select: { requested_by: true },
    });
    if (own) return { outcome: "owner", ownerId: lookup.callerId };
    const owners = await this.prisma.skillDistribution.findMany({
      where: onTarget,
      distinct: ["requested_by"],
      orderBy: { requested_by: "asc" },
      select: { requested_by: true },
      take: 2,
    });
    if (owners.length > 1) return { outcome: "ambiguous" };
    return { outcome: "owner", ownerId: owners[0]?.requested_by ?? lookup.callerId };
  }

  private async requireRollbackOwner(input: RollbackRequestPersistenceInput): Promise<string> {
    const resolution = await this.resolveRollbackOwner({
      skillId: input.skillId,
      runtime: input.runtime,
      target: input.target,
      callerId: input.actorId,
      requestedBy: input.requestedBy,
      distributionId: input.distributionId,
    });
    if (resolution.outcome === "invalid_distribution") {
      throw new BadRequestException("distributionId must be an applied distribution of this skill, runtime and target");
    }
    if (resolution.outcome === "ambiguous") {
      throw new ConflictException({
        code: LEDGER_OWNER_REQUIRED,
        message: "Several users hold applied distributions on this target; name the ledger owner with requestedBy or distributionId",
      });
    }
    return resolution.ownerId;
  }

  /**
   * AC-25: a replay by the user who recorded the rollback finds the stored row
   * before the ledger owner is re-resolved, so rows other users applied since
   * cannot turn the replay into LEDGER_OWNER_REQUIRED. Any other caller keeps
   * the D-33 resolution. The REVOKE check ran before this method.
   */
  private async replayedRollbackOwner(input: RollbackRequestPersistenceInput): Promise<string | null> {
    const original = await this.findBySkillAndIdempotency(input.skillId, input.idempotencyKey);
    if (!original || original.origin !== ROLLBACK_ORIGIN) return null;
    const audit = await this.findRollbackAudit(this.prisma, original);
    if (!audit || audit.actorId !== input.actorId) return null;
    const ownerId = original.requested_by;
    if (input.requestedBy && input.requestedBy !== ownerId) {
      throw new ConflictException("Idempotency key is already bound to a different rollback operation");
    }
    if (input.distributionId) {
      const named = await this.resolveRollbackOwner({
        skillId: input.skillId,
        runtime: input.runtime,
        target: input.target,
        callerId: input.actorId,
        distributionId: input.distributionId,
      });
      if (named.outcome === "owner" && named.ownerId !== ownerId) {
        throw new ConflictException("Idempotency key is already bound to a different rollback operation");
      }
    }
    return ownerId;
  }

  async requestRollback(input: RollbackRequestPersistenceInput): Promise<DistributionRequestResult> {
    const ownerId = (await this.replayedRollbackOwner(input)) ?? (await this.requireRollbackOwner(input));
    try {
      return await this.prisma.$transaction(async (tx: Prisma.TransactionClient): Promise<DistributionRequestResult> => {
        await this.lockTarget(tx, input.skillId, input.runtime, ownerId, input.target);
        const original = await tx.skillDistribution.findUnique({
          where: { skill_id_idempotency_key: { skill_id: input.skillId, idempotency_key: input.idempotencyKey } },
        });
        if (original) return await this.rollbackOriginalResult(tx, original, input, ownerId);

        const active = await tx.skillDistribution.findFirst({
          where: {
            skill_id: input.skillId,
            runtime: input.runtime,
            target: input.target,
            requested_by: ownerId,
            status: SkillDistributionStatus.applied,
          },
          orderBy: [{ applied_at: "desc" }, { id: "desc" }],
        });
        if (!active) {
          return {
            outcome: "conflict",
            distribution: null,
            diagnostic: "No applied distribution exists for the requested runtime and target",
          };
        }
        if (active.previous_release_id !== input.releaseId) {
          return {
            outcome: "conflict",
            distribution: active,
            diagnostic: "Rollback target is not the predecessor of the active distribution",
          };
        }

        const baseHash = active.observed_hash ?? active.expected_hash;
        if (baseHash !== input.baseObservedHash) {
          return {
            outcome: "conflict",
            distribution: active,
            diagnostic: "Observed runtime hash no longer matches the active distribution",
          };
        }

        const pending = await tx.skillDistribution.create({
          data: {
            skill_id: input.skillId,
            release_id: input.releaseId,
            previous_release_id: active.release_id,
            runtime: input.runtime,
            target: input.target,
            expected_hash: input.expectedHash,
            base_observed_hash: input.baseObservedHash,
            idempotency_key: input.idempotencyKey,
            status: SkillDistributionStatus.pending,
            requested_by: ownerId,
            origin: input.origin,
            runtime_version: input.runtimeVersion,
          },
        });
        const audit = await this.writeRollbackAudit(tx, pending, input.actorId, "pending", input.reason);
        return { outcome: "pending", distribution: pending, audit };
      });
    } catch (error) {
      if (!this.isUniqueViolation(error)) throw error;
      const original = await this.findBySkillAndIdempotency(input.skillId, input.idempotencyKey);
      if (!original) throw error;
      return this.rollbackOriginalResult(this.prisma, original, input, ownerId);
    }
  }

  async complete(
    distributionId: string,
    observedHash: string,
    actorId: string,
    evidence?: Omit<RuntimeEvidence, "observedHash">,
  ): Promise<DistributionLedgerRecord> {
    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const completedAt = new Date();
      const updated = await tx.skillDistribution.updateMany({
        where: {
          id: distributionId,
          status: SkillDistributionStatus.pending,
          expected_hash: observedHash,
          release: { is: { status: SkillRevisionStatus.approved } },
          origin: { not: "api:export" },
        },
        data: {
          status: SkillDistributionStatus.applied,
          observed_hash: observedHash,
          applied_at: completedAt,
          applied_by: actorId,
        },
      });
      const distribution = await tx.skillDistribution.findUnique({ where: { id: distributionId } });
      if (!distribution) throw new NotFoundException("Skill distribution not found");
      if (updated.count === 1) {
        if (evidence) {
          const skill = await tx.skill.findUnique({
            where: { id: distribution.skill_id },
            select: { tenant_id: true, tenant: { select: { type: true } } },
          });
          if (!skill?.tenant_id || !skill.tenant) {
            throw new ConflictException("Distribution success audit requires the owning skill tenant");
          }
          await tx.auditLog.create({
            data: {
              action: "SKILL_DISTRIBUTION_SUCCEEDED",
              entity: "skill_distribution",
              entity_id: distribution.id,
              resource: `skills/${distribution.skill_id}/distributions/${distribution.id}`,
              user_id: actorId,
              tenant_id: skill.tenant_id,
              tenant_type: skill.tenant.type,
              metadata: JSON.stringify({
                operation_id: distribution.id,
                skill_id: distribution.skill_id,
                release_id: distribution.release_id,
                runtime: distribution.runtime,
                origin: distribution.origin,
                install_kind: evidence.installKind ?? null,
                observed_hash: observedHash,
                runtime_version: evidence.runtimeVersion,
                verified_at: evidence.verifiedAt,
                ...(evidence.piPackage ? { pi_package: evidence.piPackage } : {}),
                status: "succeeded",
              }),
            },
          });
        }
        if (distribution.origin === ROLLBACK_ORIGIN) {
          await this.writeRollbackAudit(tx, distribution, actorId, "applied", null);
        }
        return distribution;
      }
      if (
        distribution.status === SkillDistributionStatus.applied &&
        distribution.observed_hash === observedHash
      ) {
        return distribution;
      }
      throw new ConflictException("Distribution completion conflicts with its pending evidence");
    });
  }

  async fail(
    distributionId: string,
    code: string,
    diagnostic: string,
    actorId: string,
  ): Promise<DistributionLedgerRecord> {
    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const failedAt = new Date();
      const updated = await tx.skillDistribution.updateMany({
        where: { id: distributionId, status: SkillDistributionStatus.pending },
        data: {
          status: SkillDistributionStatus.failed,
          failed_at: failedAt,
          failed_by: actorId,
          failure_code: code,
          failure_diagnostic: diagnostic,
        },
      });
      const distribution = await tx.skillDistribution.findUnique({ where: { id: distributionId } });
      if (!distribution) throw new NotFoundException("Skill distribution not found");
      if (updated.count === 1) {
        if (distribution.origin === ROLLBACK_ORIGIN) {
          await this.writeRollbackAudit(tx, distribution, actorId, "failed", null);
        }
        return distribution;
      }
      if (distribution.status === SkillDistributionStatus.failed) return distribution;
      throw new ConflictException("Applied distributions cannot be failed");
    });
  }

  private async rollbackOriginalResult(
    auditReader: { auditLog: Pick<Prisma.TransactionClient["auditLog"], "findFirst"> },
    original: DistributionLedgerRecord,
    input: RollbackRequestPersistenceInput,
    ownerId: string,
  ): Promise<DistributionRequestResult> {
    if (!this.matchesRollbackFingerprint(original, input) || original.requested_by !== ownerId) {
      throw new ConflictException("Idempotency key is already bound to a different rollback operation");
    }
    const audit = await this.findRollbackAudit(auditReader, original);
    if (!audit || audit.reason !== input.reason) {
      throw new ConflictException("Idempotency key is already bound to a different rollback operation");
    }
    const result = this.originalResult(original);
    if (result.outcome === "conflict") throw new ConflictException("Rollback idempotency result is invalid");
    return { outcome: result.outcome, distribution: result.distribution, audit };
  }

  private matchesRollbackFingerprint(
    original: DistributionLedgerRecord,
    input: RollbackRequestPersistenceInput,
  ): boolean {
    return original.origin === ROLLBACK_ORIGIN
      && original.release_id === input.releaseId
      && original.runtime === input.runtime
      && original.target === input.target
      && original.base_observed_hash === input.baseObservedHash
      && original.expected_hash === input.expectedHash;
  }

  private async findRollbackAudit(
    auditReader: { auditLog: Pick<Prisma.TransactionClient["auditLog"], "findFirst"> },
    distribution: DistributionLedgerRecord,
  ): Promise<RollbackAudit | null> {
    const entry = await auditReader.auditLog.findFirst({
      where: {
        entity: "skill_distribution",
        entity_id: distribution.id,
        action: "SKILL_DISTRIBUTION_ROLLBACK_PENDING",
      },
      orderBy: { created_at: "asc" },
    });
    if (!entry) return null;
    try {
      const metadata = JSON.parse(entry.metadata) as Record<string, unknown>;
      const status = metadata.status;
      if (
        typeof metadata.actor_id !== "string"
        || typeof metadata.source !== "string"
        || typeof metadata.from_release_id !== "string"
        || typeof metadata.target_release_id !== "string"
        || typeof metadata.target !== "string"
        || (metadata.reason !== null && typeof metadata.reason !== "string")
        || (status !== "pending" && status !== "applied" && status !== "failed")
      ) return null;
      return {
        actorId: metadata.actor_id,
        source: metadata.source,
        fromReleaseId: metadata.from_release_id,
        targetReleaseId: metadata.target_release_id,
        target: metadata.target,
        reason: metadata.reason,
        timestamp: entry.created_at,
        status,
      };
    } catch {
      return null;
    }
  }

  private async writeRollbackAudit(
    tx: Prisma.TransactionClient,
    distribution: DistributionLedgerRecord,
    actorId: string,
    status: "pending" | "applied" | "failed",
    reason: string | null,
  ): Promise<RollbackAudit> {
    const skill = await tx.skill.findUnique({
      where: { id: distribution.skill_id },
      select: { tenant_id: true, tenant: { select: { type: true } } },
    });
    if (!skill?.tenant_id || !skill.tenant) {
      throw new ConflictException("Rollback audit requires the owning skill tenant");
    }
    const timestamp = new Date();
    const audit: RollbackAudit = {
      actorId,
      source: distribution.origin,
      fromReleaseId: distribution.previous_release_id ?? "",
      targetReleaseId: distribution.release_id,
      target: distribution.target,
      reason,
      timestamp,
      status,
    };
    await tx.auditLog.create({
      data: {
        action: `SKILL_DISTRIBUTION_ROLLBACK_${status.toUpperCase()}`,
        entity: "skill_distribution",
        entity_id: distribution.id,
        resource: `skills/${distribution.skill_id}/distributions/${distribution.id}/rollback`,
        user_id: actorId,
        tenant_id: skill.tenant_id,
        tenant_type: skill.tenant.type,
        metadata: JSON.stringify({
          distribution_id: distribution.id,
          skill_id: distribution.skill_id,
          actor_id: audit.actorId,
          ledger_owner_id: distribution.requested_by,
          source: audit.source,
          from_release_id: audit.fromReleaseId,
          target_release_id: audit.targetReleaseId,
          target: audit.target,
          reason: audit.reason,
          timestamp: audit.timestamp.toISOString(),
          status: audit.status,
        }),
      },
    });
    return audit;
  }

  private async writeReinstallAudit(
    tx: Prisma.TransactionClient,
    distribution: DistributionLedgerRecord,
    reinstall: ReinstallObservation,
    priorDistributionId: string | null,
  ): Promise<void> {
    const skill = await tx.skill.findUnique({
      where: { id: distribution.skill_id },
      select: { tenant_id: true, tenant: { select: { type: true } } },
    });
    if (!skill?.tenant_id || !skill.tenant) {
      throw new ConflictException("Reinstall audit requires the owning skill tenant");
    }
    await tx.auditLog.create({
      data: {
        action: "SKILL_DISTRIBUTION_REINSTALL_REQUESTED",
        entity: "skill_distribution",
        entity_id: distribution.id,
        resource: `skills/${distribution.skill_id}/distributions/${distribution.id}/reinstall`,
        user_id: distribution.requested_by,
        tenant_id: skill.tenant_id,
        tenant_type: skill.tenant.type,
        metadata: JSON.stringify({
          observedLocalState: reinstall.observedLocalState,
          ...(reinstall.observedLocalHash ? { observedLocalHash: reinstall.observedLocalHash } : {}),
          priorDistributionId,
          distributionId: distribution.id,
          releaseId: distribution.release_id,
          runtime: distribution.runtime,
          target: distribution.target,
        }),
      },
    });
  }

  private async findBySkillAndIdempotency(
    skillId: string,
    idempotencyKey: string,
  ): Promise<DistributionLedgerRecord | null> {
    return this.prisma.skillDistribution.findUnique({
      where: { skill_id_idempotency_key: { skill_id: skillId, idempotency_key: idempotencyKey } },
    });
  }

  private originalResult(distribution: DistributionLedgerRecord): DistributionRequestResult {
    if (distribution.status === SkillDistributionStatus.applied) {
      return { outcome: "applied", distribution };
    }
    if (distribution.status === SkillDistributionStatus.failed) {
      return { outcome: "failed", distribution };
    }
    return { outcome: "pending", distribution };
  }

  private async lockTarget(
    tx: Prisma.TransactionClient,
    skillId: string,
    runtime: string,
    ledgerOwnerId: string,
    target: string,
  ): Promise<void> {
    const key = `${skillId}:${runtime}:${ledgerOwnerId}:${target}`;
    await tx.$queryRaw<Array<{ locked: boolean }>>`
      SELECT true AS locked
      FROM pg_advisory_xact_lock(hashtext(${key}))
    `;
  }

  private isUniqueViolation(error: unknown): boolean {
    return (error as { code?: string }).code === "P2002";
  }
}
