import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from "@nestjs/common";
import { JwtService } from "../../access/jwt/jwt.service.js";
import { SkillDistributionStatus } from "@prisma/client";
import {
  CompleteDistributionInput,
  CompatibilityQueryInput,
  DISTRIBUTION_INSTALL_KINDS,
  DistributionInstallKind,
  ClaudeExportRequest,
  DistributionOperation,
  DistributionResultStatus,
  DistributionRequest,
  DistributionUpdateRequest,
  ReinstallRequest,
  RuntimeCompatibilityInput,
  FailDistributionInput,
  PiPackageEvidence,
  RollbackAudit,
  RollbackRequest,
  RemoveDistributionRequest,
  SkillDistributionResponse,
  toPublicDistributionResultStatus,
} from "./dto/skill-distribution.dto.js";
import {
  DistributionLedgerRecord,
  LEDGER_OWNER_REQUIRED,
  SkillDistributionRepository,
} from "./infrastructure/skill-distribution.repository.js";
import {
  DistributionArtifactEvidence,
  SkillDistributionGateService,
} from "./skill-distribution-gate.service.js";
import { SkillsService, UserContext } from "./skills.service.js";
import { SkillGovernanceAction } from "./governance-authorization.service.js";
import {
  toDistributionEligibilityTransport,
  type DistributionEligibility,
} from "./integrity.service.js";
import { AuditService } from "../audit/audit.service.js";
import {
  safeAuditDiagnostic,
  type SkillAuditOperation,
} from "../audit/types/skill-audit-event.js";

const SHA_256_HEX = /^[a-f0-9]{64}$/i;
const SHA_256_LOWER_HEX = /^[a-f0-9]{64}$/;

/** Runtime contract version whose idempotency keys and targets are scoped and validated (D-19, D-34). */
const SCOPED_RUNTIME_VERSION = "1.1.0";
/** Runtime contract version whose keys stay unscoped; rows recorded without a version count as this one (D-35). */
const LEGACY_RUNTIME_VERSION = "1.0.0";
/** Shown instead of a scoped key to every reader but its creator (AC-26). */
export const HIDDEN_IDEMPOTENCY_KEY = "[hidden]";
/** Client key limit on 1.1.0: the 255-character column minus a 36-character user id and its separator. */
const SCOPED_KEY_MAX_LENGTH = 218;
const SCOPED_TARGET = /^[a-z0-9:_-]{1,200}$/;
/** A user-id shaped prefix: `<uuid>:`. A 1.0.0 key may not impersonate another user's scoped 1.1.0 key (OQ-1). */
const USER_ID_KEY_PREFIX = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):/i;

/**
 * The idempotency key a reader is allowed to see (AC-26, D-35). Rows recorded
 * as NULL or "1.0.0" keep today's stored key for every reader. Any other
 * version stores `<creator id>:<key>`: the creator sees the key as sent and
 * everyone else sees a placeholder, so no user id leaks. The creator comes from
 * the stored prefix, never from `requested_by` (an administrator's rollback row
 * sits on the member's ledger). Unknown versions fail closed.
 */
export function displayIdempotencyKey(
  stored: string,
  runtimeVersion: string | null,
  readerId: string,
): string {
  if (runtimeVersion === null || runtimeVersion === LEGACY_RUNTIME_VERSION) return stored;
  const prefix = `${readerId}:`;
  return stored.startsWith(prefix) ? stored.slice(prefix.length) : HIDDEN_IDEMPOTENCY_KEY;
}

@Injectable()
export class SkillDistributionService {
  private readonly logger = new Logger(SkillDistributionService.name);

  constructor(
    private readonly repository: SkillDistributionRepository,
    private readonly skills: SkillsService,
    private readonly gate: SkillDistributionGateService,
    private readonly jwt?: JwtService,
    @Optional() private readonly auditService?: AuditService,
  ) {}

  /**
   * Read-only API compatibility decision. Consumers receive this projection;
   * they must not reconstruct a matrix or infer policy from legacy metadata.
   */
  async evaluateCompatibility(
    user: UserContext,
    input: CompatibilityQueryInput,
  ) {
    const artifact = await this.skills.readCanonicalArtifact(user, {
      skillId: input.skillId,
      releaseId: input.releaseId,
      canonicalHash: input.canonicalHash,
      requireCurrent: true,
    });
    const decision = this.gate.evaluate({
      request: {
        runtime: input.runtime,
        runtimeVersion: input.contractVersion,
        requiredCapabilities: input.requiredCapabilities,
        inputFormat: input.inputFormat,
        outputFormat: input.outputFormat,
        allowExperimental: input.allowExperimental,
      },
      artifact: {
        packageDigest: artifact.canonical_hash,
        expectedHash: artifact.canonical_hash,
        validationResult: artifact.integrity,
      },
    });
    const evaluation = decision.compatibility;
    return {
      release_id: artifact.release_id,
      canonical_hash: artifact.canonical_hash,
      runtime: input.runtime,
      contract_version: input.contractVersion,
      state: evaluation?.state ?? "unknown",
      adapter_status: evaluation?.adapterStatus ?? "unknown",
      adapter: decision.adapter,
      adapter_version: decision.adapterVersion,
      allowed: decision.allowed,
      code: decision.code,
      diagnostic: decision.diagnostic,
      limitations: decision.allowed ? [] : [decision.diagnostic],
    };
  }

  async request(
    user: UserContext,
    input: DistributionRequest,
  ): Promise<SkillDistributionResponse> {
    const preflightAuditContext = await this.auditContext(input.skillId);
    let storedKey: string;
    try {
      this.assertReinstallPayload(input);
      storedKey = this.validateScopedInputs(user, input);
    } catch (error) {
      await this.emitDistributionAudit(
        user,
        input,
        preflightAuditContext?.scope,
        "failure",
        input.idempotencyKey,
        input.releaseId,
        undefined,
        error,
        preflightAuditContext?.ownerId,
      );
      throw error;
    }
    let release: Awaited<ReturnType<SkillsService["resolveApprovedRelease"]>>;
    try {
      release = await this.skills.resolveApprovedRelease(
        user,
        input,
        SkillGovernanceAction.INSTALL,
      );
    } catch (error) {
      await this.emitDistributionAudit(
        user,
        input,
        preflightAuditContext?.scope,
        "failure",
        input.idempotencyKey,
        input.releaseId,
        undefined,
        error,
        preflightAuditContext?.ownerId,
      );
      throw error;
    }
    let eligibility: DistributionEligibility;
    try {
      eligibility = await this.skills.assertDistributionIntegrity(
        release.releaseId,
      );
      this.assertDistributionGate(input, release.artifact, eligibility);
    } catch (error) {
      await this.emitDistributionAudit(
        user,
        input,
        preflightAuditContext?.scope,
        "blocked",
        input.idempotencyKey,
        release.releaseId,
        release.packageHash,
        error,
      );
      throw error;
    }
    const {
      observedHash,
      requiredCapabilities: _requiredCapabilities,
      inputFormat: _inputFormat,
      outputFormat: _outputFormat,
      allowExperimental: _allowExperimental,
      reinstall,
      ...request
    } = input;
    const isInitialRequest = !input.baseReleaseId && !input.observedHash;
    if (!isInitialRequest && (!input.baseReleaseId || !input.observedHash)) {
      const error = new BadRequestException(
        "Updates require both baseReleaseId and observedHash",
      );
      await this.emitDistributionAudit(
        user,
        input,
        preflightAuditContext?.scope,
        "failure",
        input.idempotencyKey,
        input.releaseId,
        release.packageHash,
        error,
        preflightAuditContext?.ownerId,
      );
      throw error;
    }
    let result: Awaited<ReturnType<SkillDistributionRepository["request"]>>;
    try {
      result = await this.repository.request({
        ...request,
        runtimeVersion: input.runtimeVersion,
        idempotencyKey: storedKey,
        baseReleaseId: input.baseReleaseId ?? null,
        // D-18: derived only from the payload. A reinstall never carries base fields.
        baseObservedHash: reinstall
          ? reinstall.observedLocalState === "modified"
            ? reinstall.observedLocalHash!
            : release.packageHash
          : isInitialRequest
            ? release.packageHash
            : this.normalizeHash(input.observedHash!),
        expectedHash: release.packageHash,
        actorId: user.userId,
        origin: "api",
        ...(reinstall ? { reinstall: this.reinstallObservation(reinstall) } : {}),
      });
    } catch (error) {
      await this.emitDistributionAudit(
        user,
        input,
        preflightAuditContext?.scope,
        "failure",
        input.idempotencyKey,
        release.releaseId,
        release.packageHash,
        error,
      );
      throw error;
    }

    if (reinstall && result.outcome !== "conflict" && result.reinstallFallback) {
      this.logger.log({
        event: "skill_distribution_reinstall_fallback",
        skillId: input.skillId,
        runtime: input.runtime,
        target: input.target,
        distributionId: result.distribution.id,
        observedLocalState: reinstall.observedLocalState,
        actorId: user.userId,
        correlationId: user.correlationId,
      });
    }
    await this.emitDistributionAudit(
      user,
      input,
      preflightAuditContext?.scope,
      result.outcome === "failed" || result.outcome === "conflict"
        ? "failure"
        : "success",
      result.distribution?.id ?? input.idempotencyKey,
      release.releaseId,
      release.packageHash,
      result.outcome === "conflict" ? result.diagnostic : undefined,
    );
    if (result.outcome === "conflict") {
      if (!result.distribution) {
        return {
          operationId: null,
          distributionId: null,
          operation: "install",
          status: "conflict",
          ledgerStatus: null,
          skillId: input.skillId,
          releaseId: input.releaseId,
          version: release.version,
          previousReleaseId: input.baseReleaseId ?? null,
          runtime: input.runtime,
          target: input.target,
          expectedHash: release.packageHash,
          contentHash: release.packageHash,
          baseObservedHash: input.observedHash
            ? this.normalizeHash(input.observedHash)
            : release.packageHash,
          observedHash: null,
          idempotencyKey: input.idempotencyKey,
          actorId: user.userId,
          origin: "api",
          requestedAt: null,
          appliedAt: null,
          failedAt: null,
          failureCode: null,
          diagnostic: result.diagnostic,
        };
      }
      return this.withReleaseVersion(
        this.toResponse(user.userId, result.distribution, "conflict", result.diagnostic),
        release.version,
      );
    }
    return this.withReleaseVersion(
      this.toResponse(
        user.userId,
        result.distribution,
        this.toPublicResultStatus(result.outcome),
      ),
      release.version,
    );
  }

  /**
   * Exports a verified Claude package as a logical operation. It deliberately
   * never issues an execution token or records physical success: only the
   * installer completion flow can make an install succeeded.
   */
  async requestClaudeExport(
    user: UserContext,
    input: ClaudeExportRequest,
  ): Promise<
    SkillDistributionResponse & {
      artifact: Awaited<ReturnType<SkillsService["readCanonicalArtifact"]>>;
    }
  > {
    const auditInput = { ...input, operation: "export" as const };
    const preflightAuditContext = await this.auditContext(input.skillId);
    let storedKey: string;
    try {
      if ((input as { reinstall?: unknown }).reinstall !== undefined) {
        throw new BadRequestException(
          "reinstall is only accepted on the distribution request endpoint",
        );
      }
      storedKey = this.validateScopedInputs(user, input);
    } catch (error) {
      await this.emitDistributionAudit(
        user,
        auditInput,
        preflightAuditContext?.scope,
        "failure",
        input.idempotencyKey,
        input.releaseId,
        undefined,
        error,
        preflightAuditContext?.ownerId,
      );
      throw error;
    }
    if (input.runtime !== "claude") {
      const error = new BadRequestException(
        "Claude export requires runtime claude",
      );
      await this.emitDistributionAudit(
        user,
        { skillId: input.skillId, operation: "export" },
        preflightAuditContext?.scope,
        "failure",
        input.idempotencyKey,
        input.releaseId,
        undefined,
        error,
        preflightAuditContext?.ownerId,
      );
      throw error;
    }
    let release: Awaited<ReturnType<SkillsService["resolveApprovedRelease"]>>;
    try {
      // Export is not an install: it keeps today's DISTRIBUTE authority.
      release = await this.skills.resolveApprovedRelease(user, input);
    } catch (error) {
      await this.emitDistributionAudit(
        user,
        auditInput,
        preflightAuditContext?.scope,
        "failure",
        input.idempotencyKey,
        input.releaseId,
        undefined,
        error,
        preflightAuditContext?.ownerId,
      );
      throw error;
    }
    let eligibility: DistributionEligibility;
    try {
      eligibility = await this.skills.assertDistributionIntegrity(
        release.releaseId,
      );
      this.assertDistributionGate(input, release.artifact, eligibility);
    } catch (error) {
      await this.emitDistributionAudit(
        user,
        auditInput,
        preflightAuditContext?.scope,
        "blocked",
        input.idempotencyKey,
        release.releaseId,
        release.packageHash,
        error,
      );
      throw error;
    }
    let result: Awaited<ReturnType<SkillDistributionRepository["request"]>>;
    try {
      result = await this.repository.request({
        skillId: input.skillId,
        releaseId: input.releaseId,
        runtime: input.runtime,
        target: input.target,
        baseReleaseId: null,
        baseObservedHash: release.packageHash,
        expectedHash: release.packageHash,
        idempotencyKey: storedKey,
        actorId: user.userId,
        origin: "api:export",
        runtimeVersion: input.runtimeVersion,
      });
    } catch (error) {
      await this.emitDistributionAudit(
        user,
        auditInput,
        preflightAuditContext?.scope,
        "failure",
        input.idempotencyKey,
        release.releaseId,
        release.packageHash,
        error,
      );
      throw error;
    }
    await this.emitDistributionAudit(
      user,
      auditInput,
      preflightAuditContext?.scope,
      result.outcome === "applied" || result.outcome === "noop"
        ? "blocked"
        : result.outcome === "failed" || result.outcome === "conflict"
          ? "failure"
          : "success",
      result.distribution?.id ?? input.idempotencyKey,
      release.releaseId,
      release.packageHash,
      result.outcome === "conflict" ? result.diagnostic : undefined,
    );
    if (result.outcome === "conflict") {
      throw new ConflictException(result.diagnostic);
    }
    if (result.distribution.origin !== "api:export") {
      throw new ConflictException(
        "Export request cannot reuse a non-export distribution operation",
      );
    }
    const artifact = await this.skills.readCanonicalArtifact(user, {
      skillId: input.skillId,
      releaseId: input.releaseId,
      canonicalHash: release.packageHash,
      requireCurrent: true,
    });
    const response = this.toResponse(
      user.userId,
      result.distribution,
      result.outcome === "applied" || result.outcome === "noop"
        ? "blocked"
        : this.toPublicResultStatus(result.outcome),
      result.outcome === "applied" || result.outcome === "noop"
        ? "Export operations never project physical installation success"
        : null,
    );
    return {
      ...response,
      operation: "export",
      version: release.version,
      contentHash: release.packageHash,
      artifact,
    };
  }

  async requestRollback(
    user: UserContext,
    input: RollbackRequest,
  ): Promise<SkillDistributionResponse> {
    const preflightAuditContext = await this.auditContext(input.skillId);
    let storedKey: string;
    try {
      if (input.requestedBy && input.distributionId) {
        throw new BadRequestException(
          "requestedBy and distributionId cannot be sent together",
        );
      }
      storedKey = this.scopeKey(input.runtimeVersion, user.userId, input.idempotencyKey);
    } catch (error) {
      await this.emitDistributionAudit(
        user,
        input,
        preflightAuditContext?.scope,
        "failure",
        input.idempotencyKey,
        input.targetReleaseId,
        undefined,
        error,
        preflightAuditContext?.ownerId,
      );
      throw error;
    }
    if (!input.observedHash) {
      const error = new BadRequestException(
        "Rollback requires the runtime observed hash for the active release",
      );
      await this.emitDistributionAudit(
        user,
        input,
        preflightAuditContext?.scope,
        "failure",
        input.idempotencyKey,
        input.targetReleaseId,
        undefined,
        error,
        preflightAuditContext?.ownerId,
      );
      throw error;
    }
    let release: Awaited<ReturnType<SkillsService["resolveRollbackRelease"]>>;
    try {
      release = await this.skills.resolveRollbackRelease(user, input);
    } catch (error) {
      await this.emitDistributionAudit(
        user,
        input,
        preflightAuditContext?.scope,
        "failure",
        input.idempotencyKey,
        input.targetReleaseId,
        undefined,
        error,
        preflightAuditContext?.ownerId,
      );
      throw error;
    }
    let eligibility: DistributionEligibility;
    try {
      eligibility = await this.skills.assertDistributionIntegrity(
        release.releaseId,
      );
      this.assertDistributionGate(input, release.artifact, eligibility);
    } catch (error) {
      await this.emitDistributionAudit(
        user,
        input,
        preflightAuditContext?.scope,
        "blocked",
        input.idempotencyKey,
        release.releaseId,
        release.packageHash,
        error,
      );
      throw error;
    }
    let result: Awaited<
      ReturnType<SkillDistributionRepository["requestRollback"]>
    >;
    try {
      // The ledger owner is resolved inside the repository, only after REVOKE
      // was established above: an unauthorized caller learns nothing about ledgers.
      result = await this.repository.requestRollback({
        skillId: input.skillId,
        releaseId: release.releaseId,
        runtime: input.runtime,
        target: input.target,
        baseObservedHash: this.normalizeHash(input.observedHash),
        expectedHash: release.packageHash,
        idempotencyKey: storedKey,
        actorId: user.userId,
        requestedBy: input.requestedBy,
        distributionId: input.distributionId,
        origin: "api:rollback",
        reason: input.reason?.trim() || null,
        runtimeVersion: input.runtimeVersion,
      });
    } catch (error) {
      if (
        error instanceof ConflictException &&
        (error.getResponse() as { code?: string })?.code === LEDGER_OWNER_REQUIRED
      ) {
        this.logger.warn({
          event: "skill_distribution_ledger_owner_required",
          skillId: input.skillId,
          runtime: input.runtime,
          target: input.target,
          actorId: user.userId,
          correlationId: user.correlationId,
        });
      }
      await this.emitDistributionAudit(
        user,
        input,
        preflightAuditContext?.scope,
        "failure",
        input.idempotencyKey,
        release.releaseId,
        release.packageHash,
        error,
      );
      throw error;
    }
    await this.emitDistributionAudit(
      user,
      input,
      preflightAuditContext?.scope,
      result.outcome === "failed" || result.outcome === "conflict"
        ? "failure"
        : "success",
      result.distribution?.id ?? input.idempotencyKey,
      release.releaseId,
      release.packageHash,
      result.outcome === "conflict" ? result.diagnostic : undefined,
    );
    if (result.outcome === "conflict") {
      this.logger.log({
        event: "skill_distribution_rollback_conflict",
        skillId: input.skillId,
        runtime: input.runtime,
        target: input.target,
        requestedBy: input.requestedBy,
        distributionId: input.distributionId,
        actorId: user.userId,
        diagnostic: result.diagnostic,
        correlationId: user.correlationId,
      });
      if (!result.distribution) {
        return {
          operationId: null,
          distributionId: null,
          operation: "install",
          status: "conflict",
          ledgerStatus: null,
          skillId: input.skillId,
          releaseId: release.releaseId,
          previousReleaseId: null,
          runtime: input.runtime,
          target: input.target,
          expectedHash: release.packageHash,
          contentHash: release.packageHash,
          baseObservedHash: this.normalizeHash(input.observedHash),
          observedHash: null,
          idempotencyKey: input.idempotencyKey,
          actorId: user.userId,
          origin: "api:rollback",
          requestedAt: null,
          appliedAt: null,
          failedAt: null,
          failureCode: null,
          diagnostic: result.diagnostic,
        };
      }
      return this.toResponse(
        user.userId,
        result.distribution,
        "conflict",
        result.diagnostic,
      );
    }
    return this.toResponse(
      user.userId,
      result.distribution,
      this.toPublicResultStatus(result.outcome),
      null,
      result.audit,
    );
  }

  /**
   * A physical remove is unsafe until TEMA-2238 supplies the ownership manifest
   * and conflict policy. This result intentionally has no operation row and no
   * runtime effect.
   */
  async remove(
    user: UserContext,
    input: RemoveDistributionRequest,
  ): Promise<SkillDistributionResponse> {
    const auditContext = await this.auditContext(input.skillId);
    try {
      await this.skills.assertDistributionMutationAccess(user, input.skillId);
    } catch (error) {
      await this.emitDistributionAudit(
        user,
        input,
        auditContext?.scope,
        "failure",
        input.idempotencyKey,
        input.releaseId,
        undefined,
        error,
        auditContext?.ownerId,
      );
      throw error;
    }
    await this.emitDistributionAudit(
      user,
      input,
      auditContext?.scope,
      "blocked",
      input.idempotencyKey,
      input.releaseId,
      undefined,
      "Physical removal is blocked by ownership policy",
      auditContext?.ownerId,
    );
    return {
      operationId: null,
      distributionId: null,
      operation: "install",
      status: "blocked",
      ledgerStatus: null,
      skillId: input.skillId,
      releaseId: input.releaseId,
      previousReleaseId: null,
      runtime: input.runtime,
      target: input.target,
      expectedHash: "unavailable",
      contentHash: "unavailable",
      baseObservedHash: "unavailable",
      observedHash: null,
      idempotencyKey: input.idempotencyKey,
      actorId: user.userId,
      origin: "api:remove",
      requestedAt: null,
      appliedAt: null,
      failedAt: null,
      failureCode: "DISTRIBUTION_REMOVE_OWNERSHIP_UNAVAILABLE",
      diagnostic:
        "Physical removal is blocked until an ownership and conflict policy is available; no runtime mutation was performed.",
    };
  }

  async get(
    user: UserContext,
    skillId: string,
    distributionId: string,
  ): Promise<SkillDistributionResponse> {
    const distribution = await this.getReadableDistribution(
      user,
      skillId,
      distributionId,
    );
    return this.toVerifiedResponse(user.userId, distribution);
  }

  /** API-owned multi-runtime projection; no local adapter may hide a failed item. */
  async multiRuntimeResults(
    user: UserContext,
    skillId: string,
    distributionIds: readonly string[],
  ): Promise<{
    items: SkillDistributionResponse[];
    aggregate:
      | "pending"
      | "succeeded"
      | "failed"
      | "noop"
      | "conflict"
      | "blocked";
  }> {
    if (distributionIds.length === 0)
      throw new BadRequestException(
        "At least one distribution operation is required",
      );
    const items = await Promise.all(
      distributionIds.map((distributionId) =>
        this.get(user, skillId, distributionId),
      ),
    );
    const states = new Set(items.map((item) => item.status));
    const aggregate = states.has("failed")
      ? "failed"
      : states.has("blocked")
        ? "blocked"
        : states.has("conflict")
          ? "conflict"
          : states.has("pending")
            ? "pending"
            : items.length > 0 &&
                [...states].every((status) => status === "succeeded")
              ? "succeeded"
              : states.has("noop")
                ? "noop"
                : "conflict";
    return { items, aggregate };
  }

  async executionContext(
    user: UserContext,
    skillId: string,
    distributionId: string,
  ): Promise<{
    operationId: string;
    skillId: string;
    releaseId: string;
    version: string;
    origin: Record<string, unknown> | null;
    runtime: string;
    target: string;
    expectedHash: string;
    expiresAt: string;
    executionToken: string;
  }> {
    const distribution = await this.getOwnDistribution(
      user,
      skillId,
      distributionId,
    );
    await this.skills.assertInstallAccess(user, skillId);
    this.assertPhysicalInstallOperation(distribution);
    if (distribution.status !== SkillDistributionStatus.pending) {
      throw new ConflictException(
        "Execution context can only be issued for a pending distribution",
      );
    }
    const identity = await this.executionArtifactIdentity(user, distribution);
    const issued =
      await this.requireExecutionJwt().signSkillDistributionExecution({
        typ: "skill_distribution_execution",
        actor: user.userId,
        skillId,
        distributionId,
        releaseId: distribution.release_id,
        version: identity.version,
        origin: identity.origin,
        runtime: distribution.runtime,
        target: distribution.target,
        expectedHash: distribution.expected_hash,
      });
    return {
      operationId: distribution.id,
      skillId,
      releaseId: distribution.release_id,
      version: identity.version,
      origin: identity.origin,
      runtime: distribution.runtime,
      target: distribution.target,
      expectedHash: distribution.expected_hash,
      ...issued,
    };
  }

  async preflight(
    user: UserContext,
    skillId: string,
    distributionId: string,
    authorizationHeader?: string,
  ): Promise<{
    operationId: string;
    status: "pending";
    skillId: string;
    releaseId: string;
    version: string;
    origin: Record<string, unknown> | null;
    runtime: string;
    target: string;
    expectedHash: string;
  }> {
    const claims =
      await this.requireExecutionJwt().verifySkillDistributionExecutionBearer(
        authorizationHeader,
      );
    if (!claims)
      throw new UnauthorizedException(
        "Distribution preflight requires an execution token",
      );
    const distribution = await this.getAuthorizedExecutionDistribution(
      user,
      skillId,
      distributionId,
      authorizationHeader,
    );
    this.assertPhysicalInstallOperation(distribution);
    return {
      operationId: distribution.id,
      status: "pending",
      skillId: distribution.skill_id,
      releaseId: distribution.release_id,
      version: claims.version,
      origin: claims.origin,
      runtime: distribution.runtime,
      target: distribution.target,
      expectedHash: distribution.expected_hash,
    };
  }

  async complete(
    user: UserContext,
    skillId: string,
    distributionId: string,
    input: CompleteDistributionInput,
    authorizationHeader?: string,
  ): Promise<SkillDistributionResponse> {
    let distribution: DistributionLedgerRecord;
    const preflightAuditContext = await this.auditContext(skillId);
    try {
      distribution = await this.getAuthorizedExecutionDistribution(
        user,
        skillId,
        distributionId,
        authorizationHeader,
      );
      this.assertPhysicalInstallOperation(distribution);
    } catch (error) {
      await this.emitDistributionAudit(
        user,
        { skillId },
        preflightAuditContext?.scope,
        "failure",
        distributionId,
        undefined,
        undefined,
        error,
        preflightAuditContext?.ownerId,
      );
      throw error;
    }
    let observedHash: string;
    let piPackage: PiPackageEvidence | undefined;
    let completionEvidence: {
      runtimeVersion: string;
      verifiedAt: string;
      piPackage?: PiPackageEvidence;
      installKind?: DistributionInstallKind;
    };
    try {
      observedHash = this.normalizeHash(input.observedHash);
      const runtimeVersion = input.runtimeVersion?.trim();
      const verifiedAt = new Date(input.verifiedAt);
      if (!runtimeVersion || Number.isNaN(verifiedAt.valueOf())) {
        throw new BadRequestException(
          "Completion requires adapter runtimeVersion and a valid verifiedAt timestamp",
        );
      }
      if (distribution.expected_hash !== observedHash) {
        throw new ConflictException(
          "Observed runtime hash does not match the expected release hash",
        );
      }
      piPackage = this.validatePiPackageEvidence(distribution, input);
      const installKind = this.effectiveInstallKind(distribution, input);
      completionEvidence = {
        runtimeVersion,
        verifiedAt: verifiedAt.toISOString(),
        ...(piPackage ? { piPackage } : {}),
        ...(installKind ? { installKind } : {}),
      };
    } catch (error) {
      await this.emitDistributionAudit(
        user,
        { skillId },
        preflightAuditContext?.scope,
        "failure",
        distributionId,
        distribution.release_id,
        distribution.expected_hash,
        error,
        preflightAuditContext?.ownerId,
      );
      throw error;
    }
    const auditContext =
      preflightAuditContext ?? (await this.auditContext(skillId));
    try {
      const completed = await this.repository.complete(
        distributionId,
        observedHash,
        user.userId,
        completionEvidence,
      );
      const evidence = await this.repository.findEvidence(distributionId);
      if (
        !evidence ||
        evidence.runtime !== completed.runtime ||
        evidence.releaseId !== completed.release_id ||
        evidence.observedHash !== observedHash ||
        evidence.runtimeVersion !== completionEvidence.runtimeVersion ||
        evidence.verifiedAt !== completionEvidence.verifiedAt ||
        (piPackage &&
          JSON.stringify(evidence.piPackage) !== JSON.stringify(piPackage)) ||
        (evidence.installKind === "directory") !==
          (completionEvidence.installKind === "directory")
      ) {
        throw new ConflictException(
          "Distribution success evidence is missing or differs from the durable runtime record",
        );
      }
      await this.emitDistributionAudit(
        user,
        { skillId },
        auditContext?.scope,
        "success",
        distributionId,
        completed.release_id,
        observedHash,
        undefined,
        auditContext?.ownerId,
      );
      return this.toResponse(user.userId, completed, "succeeded", null, undefined, evidence);
    } catch (error) {
      await this.emitDistributionAudit(
        user,
        { skillId },
        auditContext?.scope,
        "failure",
        distributionId,
        distribution.release_id,
        distribution.expected_hash,
        error,
        auditContext?.ownerId,
      );
      throw error;
    }
  }

  async fail(
    user: UserContext,
    skillId: string,
    distributionId: string,
    input: FailDistributionInput,
    authorizationHeader?: string,
  ): Promise<SkillDistributionResponse> {
    let distribution: DistributionLedgerRecord;
    const auditContext = await this.auditContext(skillId);
    try {
      distribution = await this.getAuthorizedExecutionDistribution(
        user,
        skillId,
        distributionId,
        authorizationHeader,
      );
      this.assertPhysicalInstallOperation(distribution);
    } catch (error) {
      await this.emitDistributionAudit(
        user,
        { skillId },
        auditContext?.scope,
        "failure",
        distributionId,
        undefined,
        undefined,
        error,
        auditContext?.ownerId,
      );
      throw error;
    }
    try {
      const failed = await this.repository.fail(
        distributionId,
        input.code.trim(),
        input.diagnostic.trim(),
        user.userId,
      );
      await this.emitDistributionAudit(
        user,
        { skillId },
        auditContext?.scope,
        "failure",
        distributionId,
        failed.release_id,
        failed.expected_hash,
        input.diagnostic,
        auditContext?.ownerId,
      );
      return this.toResponse(user.userId, failed, "failed");
    } catch (error) {
      await this.emitDistributionAudit(
        user,
        { skillId },
        auditContext?.scope,
        "failure",
        distributionId,
        distribution.release_id,
        distribution.expected_hash,
        error,
        auditContext?.ownerId,
      );
      throw error;
    }
  }

  /** Shared authoritative evaluator for update and rollback; never consults legacy agent metadata. */
  private assertDistributionGate(
    input: RuntimeCompatibilityInput,
    artifact: DistributionArtifactEvidence,
    eligibility: DistributionEligibility,
  ): void {
    const decision = this.gate.evaluate({
      request: {
        runtime: input.runtime,
        runtimeVersion: input.runtimeVersion,
        requiredCapabilities: input.requiredCapabilities,
        inputFormat: input.inputFormat,
        outputFormat: input.outputFormat,
        allowExperimental: input.allowExperimental,
      },
      artifact,
    });
    if (!decision.allowed) {
      throw new ConflictException({
        code: "RUNTIME_INCOMPATIBLE",
        runtime_code: decision.code,
        ...toDistributionEligibilityTransport(eligibility),
        eligible: false,
        reason_codes: ["RUNTIME_INCOMPATIBLE"],
        message: decision.diagnostic,
      });
    }
  }

  /**
   * The install kind recorded in the success audit: the declared kind, or
   * "pi-package" for a Pi completion that omits it (it carries a validated
   * receipt), or none for a non-Pi completion that omits it.
   */
  private effectiveInstallKind(
    distribution: DistributionLedgerRecord,
    input: CompleteDistributionInput,
  ): DistributionInstallKind | undefined {
    if (input.installKind) return input.installKind;
    return distribution.runtime === "pi" ? "pi-package" : undefined;
  }

  private validatePiPackageEvidence(
    distribution: DistributionLedgerRecord,
    input: CompleteDistributionInput,
  ) {
    const receipt = input.piPackage;
    const installKind = input.installKind ?? null;
    if (
      installKind !== null &&
      !DISTRIBUTION_INSTALL_KINDS.includes(installKind)
    ) {
      throw new BadRequestException(
        "installKind must be \"directory\" or \"pi-package\"",
      );
    }
    if (installKind === "directory") {
      if (receipt)
        throw new BadRequestException(
          "A directory install completes with the tree hash alone and must not carry a Pi package receipt",
        );
      return undefined;
    }
    if (installKind === "pi-package" && distribution.runtime !== "pi") {
      throw new BadRequestException(
        "installKind \"pi-package\" is valid only for a Pi runtime distribution",
      );
    }
    if (distribution.runtime !== "pi") {
      if (receipt)
        throw new BadRequestException(
          "Pi package evidence is valid only for a Pi runtime distribution",
        );
      return undefined;
    }
    if (!receipt)
      throw new BadRequestException(
        "Pi completion requires a resolved package receipt",
      );
    const keys = [
      "releaseId",
      "canonicalHash",
      "packageSource",
      "packageVersion",
      "packageManifestDigest",
      "packageContentDigest",
      "layoutIdentity",
    ];
    if (Object.keys(receipt).some((key) => !keys.includes(key))) {
      throw new BadRequestException(
        "Pi package receipt contains unsupported mutable host metadata",
      );
    }
    if (
      typeof receipt.releaseId !== "string" ||
      typeof receipt.canonicalHash !== "string" ||
      typeof receipt.packageSource !== "string" ||
      typeof receipt.packageVersion !== "string" ||
      typeof receipt.packageManifestDigest !== "string" ||
      typeof receipt.packageContentDigest !== "string" ||
      typeof receipt.layoutIdentity !== "string" ||
      receipt.releaseId !== distribution.release_id ||
      receipt.canonicalHash.toLowerCase() !== distribution.expected_hash ||
      !receipt.packageSource.trim() ||
      !receipt.packageVersion.trim() ||
      !receipt.layoutIdentity.trim() ||
      !SHA_256_HEX.test(receipt.canonicalHash) ||
      !SHA_256_HEX.test(receipt.packageManifestDigest) ||
      !SHA_256_HEX.test(receipt.packageContentDigest)
    ) {
      throw new ConflictException(
        "Pi package receipt does not match the authorized runtime release context",
      );
    }
    return receipt;
  }

  /**
   * GET and results (D-11): the caller's own rows, plus every row of the skill
   * for a caller who can view it and passes today's DISTRIBUTE check. Any other
   * row answers exactly like a missing one.
   */
  private async getReadableDistribution(
    user: UserContext,
    skillId: string,
    distributionId: string,
  ): Promise<DistributionLedgerRecord> {
    const distribution = await this.repository.findById(distributionId);
    if (!distribution || distribution.skill_id !== skillId) {
      throw new NotFoundException("Skill distribution not found");
    }
    if (distribution.requested_by === user.userId) return distribution;
    if (await this.skills.canReadAllDistributions(user, skillId)) {
      return distribution;
    }
    this.warnRequesterMismatch(user, skillId, distributionId, "read");
    throw new NotFoundException("Skill distribution not found");
  }

  /**
   * Execution-context, preflight, complete and fail act only on the caller's
   * own rows, for every role (BR-03, D-11). Another user's row answers exactly
   * like a missing one.
   */
  private async getOwnDistribution(
    user: UserContext,
    skillId: string,
    distributionId: string,
  ): Promise<DistributionLedgerRecord> {
    const distribution = await this.repository.findById(distributionId);
    if (!distribution || distribution.skill_id !== skillId) {
      throw new NotFoundException("Skill distribution not found");
    }
    if (distribution.requested_by !== user.userId) {
      this.warnRequesterMismatch(user, skillId, distributionId, "execute");
      throw new NotFoundException("Skill distribution not found");
    }
    return distribution;
  }

  private async getAuthorizedExecutionDistribution(
    user: UserContext,
    skillId: string,
    distributionId: string,
    authorizationHeader?: string,
  ): Promise<DistributionLedgerRecord> {
    const executionClaims = authorizationHeader
      ? await this.requireExecutionJwt().verifySkillDistributionExecutionBearer(
          authorizationHeader,
        )
      : null;
    const distribution = await this.getOwnDistribution(
      user,
      skillId,
      distributionId,
    );
    this.assertPhysicalInstallOperation(distribution);
    if (executionClaims) {
      // The token is bound to exactly one pending ledger row of its actor.
      if (
        executionClaims.actor !== user.userId ||
        executionClaims.skillId !== skillId ||
        executionClaims.distributionId !== distributionId ||
        executionClaims.releaseId !== distribution.release_id ||
        executionClaims.runtime !== distribution.runtime ||
        executionClaims.target !== distribution.target ||
        executionClaims.expectedHash !== distribution.expected_hash ||
        distribution.requested_by !== executionClaims.actor
      ) {
        throw new ForbiddenException(
          "Execution token does not match the pending distribution context",
        );
      }
      if (distribution.status !== SkillDistributionStatus.pending) {
        throw new ConflictException(
          "Execution token cannot transition a non-pending distribution",
        );
      }
    }
    // D-15: re-evaluate INSTALL from persisted membership on both the token
    // and tokenless paths; token requests carry no tenant or team context.
    try {
      await this.skills.assertInstallAccessFromMembership(user.userId, skillId);
    } catch (error) {
      this.logger.warn({
        event: "skill_distribution_install_denied",
        skillId,
        distributionId,
        actorId: user.userId,
        correlationId: user.correlationId,
      });
      throw error;
    }
    return distribution;
  }

  private warnRequesterMismatch(
    user: UserContext,
    skillId: string,
    distributionId: string,
    access: "read" | "execute",
  ): void {
    this.logger.warn({
      event: "skill_distribution_requested_by_mismatch",
      access,
      skillId,
      distributionId,
      actorId: user.userId,
      correlationId: user.correlationId,
    });
  }

  private async executionArtifactIdentity(
    user: UserContext,
    distribution: DistributionLedgerRecord,
  ): Promise<{ version: string; origin: Record<string, unknown> | null }> {
    const artifact = await this.skills.readCanonicalArtifact(user, {
      skillId: distribution.skill_id,
      releaseId: distribution.release_id,
      canonicalHash: distribution.expected_hash,
      requireCurrent: false,
    });
    if (
      artifact.skill_id !== distribution.skill_id ||
      artifact.release_id !== distribution.release_id ||
      artifact.canonical_hash !== distribution.expected_hash ||
      !artifact.version.trim() ||
      !(
        artifact.origin === null ||
        (typeof artifact.origin === "object" && !Array.isArray(artifact.origin))
      )
    ) {
      throw new ConflictException(
        "Canonical artifact identity is unavailable for execution context",
      );
    }
    return { version: artifact.version, origin: artifact.origin };
  }

  private assertPhysicalInstallOperation(
    distribution: DistributionLedgerRecord,
  ): void {
    if (distribution.origin === "api:export") {
      throw new ConflictException(
        "Export operations cannot be executed or completed as physical installations",
      );
    }
  }

  private requireExecutionJwt(): JwtService {
    if (!this.jwt)
      throw new ConflictException(
        "Distribution execution tokens are not configured",
      );
    return this.jwt;
  }

  private async toVerifiedResponse(
    callerId: string,
    distribution: DistributionLedgerRecord,
  ): Promise<SkillDistributionResponse> {
    if (distribution.origin === "api:export") {
      return this.toResponse(
        callerId,
        distribution,
        "blocked",
        "Export operations never project physical installation success",
      );
    }
    const evidence = await this.repository.findEvidence(distribution.id);
    if (distribution.status === "applied") {
      if (
        !evidence ||
        evidence.runtime !== distribution.runtime ||
        evidence.releaseId !== distribution.release_id ||
        evidence.observedHash !== distribution.observed_hash ||
        !evidence.runtimeVersion ||
        !evidence.verifiedAt ||
        (distribution.runtime === "pi" &&
          !evidence.piPackage &&
          evidence.installKind !== "directory")
      ) {
        return this.toResponse(
          callerId,
          distribution,
          "conflict",
          "Applied ledger entry has no durable runtime evidence bound to the ledger; success is not projected",
        );
      }
      return this.toResponse(
        callerId,
        distribution,
        "succeeded",
        null,
        undefined,
        evidence,
      );
    }
    return this.toResponse(
      callerId,
      distribution,
      this.toPublicResultStatus(distribution.status),
      null,
      undefined,
      evidence,
    );
  }

  private toResponse(
    readerId: string,
    distribution: DistributionLedgerRecord,
    status: DistributionResultStatus,
    diagnostic: string | null = null,
    audit?: RollbackAudit,
    evidence?: SkillDistributionResponse["evidence"],
  ): SkillDistributionResponse {
    return {
      operationId: distribution.id,
      distributionId: distribution.id,
      operation: this.operationForOrigin(distribution.origin),
      status,
      ledgerStatus: this.ledgerStatus(distribution.status),
      skillId: distribution.skill_id,
      releaseId: distribution.release_id,
      previousReleaseId: distribution.previous_release_id,
      runtime: distribution.runtime,
      target: distribution.target,
      expectedHash: distribution.expected_hash,
      contentHash: distribution.expected_hash,
      baseObservedHash: distribution.base_observed_hash,
      observedHash: distribution.observed_hash,
      idempotencyKey: displayIdempotencyKey(distribution.idempotency_key, distribution.runtime_version, readerId),
      actorId: distribution.requested_by,
      origin: distribution.origin,
      requestedAt: distribution.requested_at,
      appliedAt: distribution.applied_at,
      failedAt: distribution.failed_at,
      failureCode: distribution.failure_code,
      diagnostic: diagnostic ?? distribution.failure_diagnostic,
      ...(evidence ? { evidence } : {}),
      ...(audit ? { audit } : {}),
    };
  }

  private withReleaseVersion(
    response: SkillDistributionResponse,
    version?: string,
  ): SkillDistributionResponse {
    return version ? { ...response, version } : response;
  }

  private operationForOrigin(origin: string): DistributionOperation {
    return origin === "api:export" ? "export" : "install";
  }

  private ledgerStatus(
    status: SkillDistributionStatus,
  ): "pending" | "applied" | "failed" {
    return status;
  }

  private toPublicResultStatus(
    status: "pending" | "applied" | "failed" | "noop",
  ): DistributionResultStatus {
    return status === "noop"
      ? status
      : toPublicDistributionResultStatus(status);
  }

  private async auditContext(skillId: string) {
    if (!this.auditService) return null;
    const getContext = (
      this.skills as SkillsService & {
        getSkillAuditContext?: SkillsService["getSkillAuditContext"];
      }
    ).getSkillAuditContext;
    if (typeof getContext !== "function") return null;
    try {
      return await getContext.call(this.skills, skillId);
    } catch {
      // Diagnostic context is optional. Never make it a prerequisite for the
      // original authorization, eligibility or distribution operation.
      return null;
    }
  }

  private async emitDistributionAudit(
    user: UserContext,
    input: Pick<DistributionRequest, "skillId"> & {
      operation?: SkillAuditOperation;
    },
    scope: "personal" | "team" | "organization" | undefined,
    result: "success" | "failure" | "blocked",
    resourceId: string,
    releaseId: string | undefined,
    digest: string | undefined,
    diagnostic?: unknown,
    ownerId?: string,
  ): Promise<void> {
    if (!this.auditService || !scope) return;
    const correlationId =
      user.correlationId ?? `api:distribution:${input.skillId}`;
    const requestId = user.requestId ?? correlationId;
    const reason =
      diagnostic === undefined
        ? undefined
        : safeAuditDiagnostic(
            diagnostic,
            result === "blocked"
              ? "SKILL_DISTRIBUTION_BLOCKED"
              : "SKILL_DISTRIBUTION_FAILED",
          );
    try {
      await this.auditService.recordSkillAuditEvent({
        actorId: user.userId,
        resourceType: "skill_distribution",
        resourceId,
        action: result === "blocked" ? "block" : "distribute",
        operation: input.operation ?? "install",
        timestamp: new Date().toISOString(),
        scope,
        result,
        channel: user.channel ?? "api",
        correlationId,
        requestId,
        releaseId,
        ...(digest ? { digest } : {}),
        tenantId: user.tenantId ?? undefined,
        ownerId:
          ownerId ??
          (scope === "personal"
            ? user.userId
            : scope === "team"
              ? (user.activeTeamId ?? user.teamId ?? undefined)
              : (user.tenantId ?? undefined)),
        ...(scope === "team" && (user.activeTeamId ?? user.teamId)
          ? { teamId: user.activeTeamId ?? user.teamId ?? undefined }
          : {}),
        ...(reason ? { reason } : {}),
      });
    } catch {
      // Audit emission is non-critical and must not change distribution state.
    }
  }

  /**
   * 1.1.0 keys are stored as `<caller>:<key>` (D-34); 1.0.0 keeps today's
   * unscoped keys, but may not forge another user's scoped key (OQ-1).
   */
  private scopeKey(runtimeVersion: string, callerId: string, key: string): string {
    if (runtimeVersion === SCOPED_RUNTIME_VERSION) {
      if (key.length > SCOPED_KEY_MAX_LENGTH) {
        throw new BadRequestException(
          `idempotencyKey must have at most ${SCOPED_KEY_MAX_LENGTH} characters for runtimeVersion ${SCOPED_RUNTIME_VERSION}`,
        );
      }
      return `${callerId}:${key}`;
    }
    const prefix = USER_ID_KEY_PREFIX.exec(key)?.[1];
    if (prefix && prefix.toLowerCase() !== callerId.toLowerCase()) {
      throw new BadRequestException(
        "idempotencyKey must not start with another user's id",
      );
    }
    return key;
  }

  private validateScopedInputs(
    user: UserContext,
    input: Pick<DistributionRequest, "skillId" | "runtimeVersion" | "target" | "idempotencyKey">,
  ): string {
    if (
      input.runtimeVersion === SCOPED_RUNTIME_VERSION &&
      !SCOPED_TARGET.test(input.target)
    ) {
      this.logger.warn({
        event: "skill_distribution_target_rejected",
        skillId: input.skillId,
        runtimeVersion: input.runtimeVersion,
        actorId: user.userId,
        correlationId: user.correlationId,
      });
      throw new BadRequestException(
        "target must match ^[a-z0-9:_-]{1,200}$ for runtimeVersion 1.1.0",
      );
    }
    return this.scopeKey(input.runtimeVersion, user.userId, input.idempotencyKey);
  }

  private assertReinstallPayload(input: DistributionRequest): void {
    const reinstall = input.reinstall;
    if (!reinstall) return;
    if (input.baseReleaseId || input.observedHash) {
      throw new BadRequestException(
        "reinstall cannot be combined with baseReleaseId or observedHash",
      );
    }
    const hash = reinstall.observedLocalHash;
    const valid =
      reinstall.observedLocalState === "modified"
        ? typeof hash === "string" && SHA_256_LOWER_HEX.test(hash)
        : reinstall.observedLocalState === "missing" && hash === undefined;
    if (!valid) {
      throw new BadRequestException(
        "observedLocalHash is required for modified as 64 lowercase hex characters and must be omitted for missing",
      );
    }
  }

  private reinstallObservation(reinstall: ReinstallRequest) {
    return {
      observedLocalState: reinstall.observedLocalState,
      ...(reinstall.observedLocalHash
        ? { observedLocalHash: reinstall.observedLocalHash }
        : {}),
    };
  }

  private normalizeHash(hash: string): string {
    return hash.toLowerCase();
  }
}
