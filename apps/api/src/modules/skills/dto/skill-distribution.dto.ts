import { ApiProperty } from "@nestjs/swagger";
import { Transform, Type } from "class-transformer";
import {
  IsArray, IsBoolean, IsIn, IsISO8601, IsNotEmpty, IsObject, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength,
  Validate, ValidateNested, ValidationArguments, ValidatorConstraint, ValidatorConstraintInterface,
} from "class-validator";
import type { SkillInputFormat, SkillOutputFormat } from "../canonical-skill/compatibility-matrix.contract.js";

const SHA_256_HEX = /^[a-fA-F0-9]{64}$/;
const SHA_256_LOWER_HEX = /^[a-f0-9]{64}$/;

export const REINSTALL_OBSERVED_STATES = ["missing", "modified"] as const;
export type ReinstallObservedState = typeof REINSTALL_OBSERVED_STATES[number];

/** Explicit reinstall: what the installer observed locally for a target it already installed. */
export interface ReinstallRequest {
  observedLocalState: ReinstallObservedState;
  observedLocalHash?: string;
}

@ValidatorConstraint({ name: "observedLocalHashForState", async: false })
class ObservedLocalHashForStateConstraint implements ValidatorConstraintInterface {
  validate(value: unknown, args: ValidationArguments): boolean {
    const state = (args.object as { observedLocalState?: unknown }).observedLocalState;
    if (state === "modified") return typeof value === "string" && SHA_256_LOWER_HEX.test(value);
    return value === undefined;
  }

  defaultMessage(): string {
    return "observedLocalHash is required for modified as 64 lowercase hex characters and must be omitted for missing";
  }
}

@ValidatorConstraint({ name: "reinstallWithoutBase", async: false })
class ReinstallWithoutBaseConstraint implements ValidatorConstraintInterface {
  validate(_value: unknown, args: ValidationArguments): boolean {
    const body = args.object as { baseReleaseId?: unknown; observedHash?: unknown };
    return body.baseReleaseId === undefined && body.observedHash === undefined;
  }

  defaultMessage(): string {
    return "reinstall cannot be combined with baseReleaseId or observedHash";
  }
}

export class ReinstallRequestDto implements ReinstallRequest {
  @ApiProperty({ enum: REINSTALL_OBSERVED_STATES, description: "What the installer observed locally for the target" })
  @IsIn(REINSTALL_OBSERVED_STATES)
  observedLocalState!: ReinstallObservedState;

  @ApiProperty({ required: false, description: "64 lowercase hex tree hash of the modified local copy; required for modified, rejected for missing" })
  @Validate(ObservedLocalHashForStateConstraint)
  observedLocalHash?: string;
}

export interface RuntimeCompatibilityInput {
  runtime: string;
  runtimeVersion: string;
  requiredCapabilities?: string[];
  inputFormat?: SkillInputFormat;
  outputFormat?: SkillOutputFormat;
  allowExperimental: boolean;
}

export interface CompatibilityQueryInput {
  skillId: string;
  releaseId: string;
  canonicalHash: string;
  runtime: string;
  contractVersion: string;
  requiredCapabilities?: string[];
  inputFormat?: SkillInputFormat;
  outputFormat?: SkillOutputFormat;
  allowExperimental: boolean;
}

export class CompatibilityQueryDto implements CompatibilityQueryInput {
  @ApiProperty({ description: "Immutable canonical release SHA-256 hash" })
  @IsString()
  @Matches(SHA_256_HEX, { message: "canonicalHash must be a SHA-256 hex digest" })
  canonicalHash!: string;

  @ApiProperty({ description: "Runtime evaluated exclusively by the server-side CompatibilityMatrix" })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  runtime!: string;

  @ApiProperty({ description: "Stable runtime contract version evaluated by the API" })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  contractVersion!: string;

  @ApiProperty({ required: false, type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  requiredCapabilities?: string[];

  @ApiProperty({ required: false, enum: ["canonical-skill-package", "markdown"] })
  @IsOptional()
  @IsIn(["canonical-skill-package", "markdown"])
  inputFormat?: SkillInputFormat;

  @ApiProperty({ required: false, enum: ["workspace-files", "structured-result"] })
  @IsOptional()
  @IsIn(["workspace-files", "structured-result"])
  outputFormat?: SkillOutputFormat;

  @ApiProperty({ description: "Explicit acknowledgement required for experimental compatibility" })
  @IsBoolean()
  allowExperimental!: boolean;

  // Route parameters are added by the controller, never trusted from a body.
  skillId!: string;
  releaseId!: string;
}

/** A logical distribution request. Omitted base evidence denotes an initial operation, never success. */
export interface DistributionRequest extends RuntimeCompatibilityInput {
  skillId: string;
  releaseId: string;
  target: string;
  idempotencyKey: string;
  baseReleaseId?: string;
  observedHash?: string;
  /** Only the request endpoint accepts it; update, export and base fields are rejected. */
  reinstall?: ReinstallRequest;
}

export interface DistributionUpdateRequest extends DistributionRequest {
  baseReleaseId: string;
  observedHash: string;
}

/** Claude export is a read-only artifact operation, never a physical install. */
export interface ClaudeExportRequest extends DistributionRequest {
  runtime: "claude";
}

/** Safe pre-TEMA-2238 removal boundary: API returns blocked and performs no mutation. */
export type RemoveDistributionRequest = Pick<DistributionRequest, "skillId" | "releaseId" | "runtime" | "target" | "idempotencyKey">;

export class MultiRuntimeDistributionResultsDto {
  @IsArray()
  @IsString({ each: true })
  @MinLength(1, { each: true })
  distributionIds!: string[];
}

export class RemoveDistributionDto implements RemoveDistributionRequest {
  @IsString() @MinLength(1) @MaxLength(100) skillId!: string;
  @IsString() @MinLength(1) @MaxLength(100) releaseId!: string;
  @IsString() @MinLength(1) @MaxLength(100) runtime!: string;
  @IsString() @MinLength(1) @MaxLength(500) target!: string;
  @IsString() @MinLength(1) @MaxLength(255) idempotencyKey!: string;
}

export class DistributionRequestDto implements DistributionRequest {
  @ApiProperty({ description: "Owning skill ID" })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  skillId!: string;

  @ApiProperty({ description: "Canonical approved SkillRevision.id" })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  releaseId!: string;

  @ApiProperty({ description: "Runtime that will execute the operation" })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  runtime!: string;

  @ApiProperty({ description: "Exact runtime version reported by the adapter" })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  runtimeVersion!: string;

  @ApiProperty({ required: false, type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  requiredCapabilities?: string[];

  @ApiProperty({ required: false, enum: ["canonical-skill-package", "markdown"] })
  @IsOptional()
  @IsIn(["canonical-skill-package", "markdown"])
  inputFormat?: SkillInputFormat;

  @ApiProperty({ required: false, enum: ["workspace-files", "structured-result"] })
  @IsOptional()
  @IsIn(["workspace-files", "structured-result"])
  outputFormat?: SkillOutputFormat;

  @ApiProperty({ description: "Explicit acknowledgement required for experimental compatibility" })
  @IsBoolean()
  allowExperimental!: boolean;

  @ApiProperty({ description: "Logical runtime target; never a local write instruction" })
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  target!: string;

  @ApiProperty({ description: "Caller-provided exactly-once request key" })
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  idempotencyKey!: string;

  @ApiProperty({ required: false, type: ReinstallRequestDto, description: "Explicit reinstall of a target the caller already installed (missing or modified locally)" })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => ReinstallRequestDto)
  @Validate(ReinstallWithoutBaseConstraint)
  reinstall?: ReinstallRequestDto;
}

export class ClaudeExportRequestDto extends DistributionRequestDto implements ClaudeExportRequest {
  @ApiProperty({ enum: ["claude"], description: "Claude Code is the only runtime accepted by this export contract" })
  @IsIn(["claude"])
  declare runtime: "claude";
}

export class DistributionUpdateRequestDto implements DistributionUpdateRequest {
  @ApiProperty({ description: "Owning skill ID" })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  skillId!: string;

  @ApiProperty({ description: "Canonical approved SkillRevision.id" })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  releaseId!: string;

  @ApiProperty({ description: "Runtime reporting the update evidence" })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  runtime!: string;

  @ApiProperty({ description: "Exact runtime version evaluated against the server-side CompatibilityMatrix" })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  runtimeVersion!: string;

  @ApiProperty({ required: false, type: [String], description: "Capabilities required from the runtime adapter" })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  requiredCapabilities?: string[];

  @ApiProperty({ required: false, enum: ["canonical-skill-package", "markdown"], description: "Runtime input format required by this distribution" })
  @IsOptional()
  @IsIn(["canonical-skill-package", "markdown"])
  inputFormat?: SkillInputFormat;

  @ApiProperty({ required: false, enum: ["workspace-files", "structured-result"], description: "Runtime output format required by this distribution" })
  @IsOptional()
  @IsIn(["workspace-files", "structured-result"])
  outputFormat?: SkillOutputFormat;

  @ApiProperty({ description: "Explicit acknowledgement required for experimental compatibility or adapter status" })
  @IsBoolean()
  allowExperimental!: boolean;

  @ApiProperty({ description: "Logical runtime target; never a local write instruction" })
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  target!: string;

  @ApiProperty({ description: "Canonical release ID observed before update" })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  baseReleaseId!: string;

  @ApiProperty({ description: "SHA-256 observed by runtime for the base release" })
  @IsString()
  @Matches(SHA_256_HEX, { message: "observedHash must be a SHA-256 hex digest" })
  observedHash!: string;

  @ApiProperty({ description: "Caller-provided exactly-once request key" })
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  idempotencyKey!: string;
}

export interface RollbackRequest extends RuntimeCompatibilityInput {
  /** Names the ledger owner through one of their applied rows on the target (D-33). */
  distributionId?: string;
  /** Names the ledger owner directly (D-33); mutually exclusive with distributionId. */
  requestedBy?: string;
  skillId: string;
  targetReleaseId: string;
  target: string;
  observedHash: string | null;
  idempotencyKey: string;
  reason?: string;
}

export class RollbackRequestDto implements RollbackRequest {
  @ApiProperty({ description: "Owning skill ID" })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  skillId!: string;

  @ApiProperty({ description: "Canonical historical approved SkillRevision.id to restore" })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  targetReleaseId!: string;

  @ApiProperty({ description: "Runtime reporting rollback evidence" })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  runtime!: string;

  @ApiProperty({ description: "Exact runtime version evaluated against the server-side CompatibilityMatrix" })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  runtimeVersion!: string;

  @ApiProperty({ required: false, type: [String], description: "Capabilities required from the runtime adapter" })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  requiredCapabilities?: string[];

  @ApiProperty({ required: false, enum: ["canonical-skill-package", "markdown"], description: "Runtime input format required by this rollback" })
  @IsOptional()
  @IsIn(["canonical-skill-package", "markdown"])
  inputFormat?: SkillInputFormat;

  @ApiProperty({ required: false, enum: ["workspace-files", "structured-result"], description: "Runtime output format required by this rollback" })
  @IsOptional()
  @IsIn(["workspace-files", "structured-result"])
  outputFormat?: SkillOutputFormat;

  @ApiProperty({ description: "Explicit acknowledgement required for experimental compatibility or adapter status" })
  @IsBoolean()
  allowExperimental!: boolean;

  @ApiProperty({ description: "Logical runtime target; never a local write instruction" })
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  target!: string;

  @ApiProperty({ description: "SHA-256 currently observed by the runtime before rollback" })
  @IsString()
  @Matches(SHA_256_HEX, { message: "observedHash must be a SHA-256 hex digest" })
  observedHash!: string;

  @ApiProperty({ description: "Caller-provided exactly-once rollback request key" })
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  idempotencyKey!: string;

  @ApiProperty({ required: false, description: "Optional rollback reason recorded in the immutable audit history" })
  @Transform(({ value }: { value: unknown }) => typeof value === "string" ? value.trim() : value)
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  reason?: string;

  @ApiProperty({ required: false, description: "Ledger owner whose applied row is rolled back; mutually exclusive with distributionId" })
  @IsOptional()
  @IsUUID()
  requestedBy?: string;

  @ApiProperty({ required: false, description: "An applied row on the same skill, runtime and target whose owner's ledger is rolled back; mutually exclusive with requestedBy" })
  @IsOptional()
  @IsUUID()
  distributionId?: string;
}

export interface RollbackAudit {
  actorId: string;
  source: string;
  fromReleaseId: string;
  targetReleaseId: string;
  target: string;
  reason: string | null;
  timestamp: Date;
  status: "pending" | "applied" | "failed";
}

/** Immutable package identity observed after Pi resolves the installed package root. */
export interface PiPackageEvidence {
  releaseId: string;
  canonicalHash: string;
  packageSource: string;
  packageVersion: string;
  packageManifestDigest: string;
  packageContentDigest: string;
  layoutIdentity: string;
}

/**
 * How the runtime installed a release: "directory" is a skill-directory install
 * proven by the tree hash alone; "pi-package" is a real Pi package install and
 * requires a validated Pi package receipt.
 */
export const DISTRIBUTION_INSTALL_KINDS = ["directory", "pi-package"] as const;
export type DistributionInstallKind = typeof DISTRIBUTION_INSTALL_KINDS[number];

export interface RuntimeEvidence {
  observedHash: string;
  runtimeVersion: string;
  verifiedAt: string;
  /** Required only for Pi; persisted in the existing distribution success audit. */
  piPackage?: PiPackageEvidence;
  /** Declared install kind; persisted in the success audit (null when a non-Pi completion omits it). */
  installKind?: DistributionInstallKind;
}

export interface CompleteDistributionInput extends RuntimeEvidence {}

export class CompleteDistributionDto implements CompleteDistributionInput {
  @ApiProperty({ description: "SHA-256 observed by runtime after it applied the requested release" })
  @IsString()
  @Matches(SHA_256_HEX, { message: "observedHash must be a SHA-256 hex digest" })
  observedHash!: string;

  @ApiProperty({ description: "Runtime version observed by the adapter while verifying this result" })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  runtimeVersion!: string;

  @ApiProperty({ description: "ISO-8601 timestamp emitted by the adapter after runtime verification" })
  @IsISO8601({ strict: true })
  verifiedAt!: string;

  @ApiProperty({ required: false, description: "Pi resolved-package receipt, required only when completing a Pi runtime distribution" })
  @IsOptional()
  @IsObject()
  piPackage?: PiPackageEvidence;

  @ApiProperty({
    required: false,
    enum: DISTRIBUTION_INSTALL_KINDS,
    description: "\"directory\" completes any runtime with the tree hash alone and rejects piPackage; \"pi-package\" is valid only for runtime pi and requires piPackage. Absent keeps the previous behaviour (pi requires piPackage).",
  })
  @IsOptional()
  @IsIn(DISTRIBUTION_INSTALL_KINDS)
  installKind?: DistributionInstallKind;
}

export interface FailDistributionInput {
  code: string;
  diagnostic: string;
}

export class FailDistributionDto implements FailDistributionInput {
  @ApiProperty({ description: "Stable runtime failure code" })
  @Transform(({ value }: { value: unknown }) => typeof value === "string" ? value.trim() : value)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  code!: string;

  @ApiProperty({ description: "Runtime failure diagnostic" })
  @Transform(({ value }: { value: unknown }) => typeof value === "string" ? value.trim() : value)
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  diagnostic!: string;
}

export type PersistedDistributionStatus = "pending" | "applied" | "failed";
export type DistributionOperation = "export" | "install";
export type DistributionResultStatus = "pending" | "succeeded" | "noop" | "failed" | "conflict" | "blocked";

/** Public vocabulary for the logical ledger; Prisma's `applied` remains persisted for compatibility. */
export function toPublicDistributionResultStatus(status: PersistedDistributionStatus): DistributionResultStatus {
  return status === "applied" ? "succeeded" : status;
}

export interface SkillDistributionResponse {
  /** Canonical public operation identity; distributionId is the compatibility alias. */
  operationId: string | null;
  distributionId: string | null;
  /** Export delivers an immutable artifact; install is the only physical runtime operation. */
  operation: DistributionOperation;
  status: DistributionResultStatus;
  ledgerStatus: "pending" | "applied" | "failed" | null;
  skillId: string;
  releaseId: string;
  /** Release metadata is attached when the API resolves the requested release. */
  version?: string;
  /** Canonical immutable package identity; aliases expectedHash for consumers. */
  contentHash: string;
  previousReleaseId: string | null;
  runtime: string;
  target: string;
  expectedHash: string;
  baseObservedHash: string;
  observedHash: string | null;
  idempotencyKey: string;
  actorId: string;
  origin: string;
  requestedAt: Date | null;
  appliedAt: Date | null;
  failedAt: Date | null;
  failureCode: string | null;
  diagnostic: string | null;
  /** Present only after adapter/runtime verification; an API request alone never creates it. */
  evidence?: RuntimeEvidence & { runtime: string };
  audit?: RollbackAudit;
}
