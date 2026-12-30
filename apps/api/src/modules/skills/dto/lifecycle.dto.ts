import { ConflictException } from "@nestjs/common";
import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { IsEnum, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from "class-validator";
import { CANONICAL_SKILL_SEMVER } from "../skill-revision-version.js";

export enum SkillLifecycleStatus {
  DRAFT = "draft",
  IN_REVIEW = "in_review",
  REJECTED = "rejected",
  APPROVED = "approved",
  DEPRECATED = "deprecated",
  REVOKED = "revoked",
}

/**
 * API lifecycle vocabulary. `published` is the approved/current immutable
 * release; revision persistence continues to use `approved`.
 */
export enum SkillLifecycleState {
  DRAFT = "draft",
  IN_REVIEW = "in_review",
  PUBLISHED = "published",
  REJECTED = "rejected",
  DEPRECATED = "deprecated",
  ARCHIVED = "archived",
  REVOKED = "revoked",
}

export interface LifecycleReasonInput {
  reason: string;
}

export interface LifecycleTransition {
  skill_id: string;
  previous_state: SkillLifecycleState.PUBLISHED;
  state: SkillLifecycleState.ARCHIVED | SkillLifecycleState.REVOKED;
  actor_id: string;
  resource: string;
  reason: string;
  timestamp: Date;
}

export type SkillBlockedCode = "SKILL_ARCHIVED" | "SKILL_REVOKED";

/** Stable blocked-release contract for a canonical SkillRevision lifecycle state. */
export class SkillRevisionBlockedError extends ConflictException {
  readonly revisionId: string;
  readonly state: "deprecated" | "revoked";
  readonly reason: string;

  constructor(revision: { id: string; status: "deprecated" | "revoked"; deprecation_reason?: string | null; revocation_reason?: string | null }) {
    const reason = revision.status === SkillLifecycleStatus.REVOKED
      ? revision.revocation_reason ?? "Release revoked"
      : revision.deprecation_reason ?? "Release deprecated";
    super({ code: revision.status === SkillLifecycleStatus.REVOKED ? "SKILL_REVOKED" : "SKILL_DEPRECATED", revisionId: revision.id, state: revision.status, reason, message: `Skill release is ${revision.status}: ${reason}` });
    this.revisionId = revision.id;
    this.state = revision.status;
    this.reason = reason;
  }
}

export class SkillBlockedError extends ConflictException {
  readonly code: SkillBlockedCode;
  readonly state: SkillLifecycleState.ARCHIVED | SkillLifecycleState.REVOKED;
  readonly reason: string;

  constructor(transition: LifecycleTransition) {
    const code: SkillBlockedCode = transition.state === SkillLifecycleState.REVOKED
      ? "SKILL_REVOKED"
      : "SKILL_ARCHIVED";
    super({
      code,
      state: transition.state,
      reason: transition.reason,
      message: `Skill is ${transition.state}: ${transition.reason}`,
    });
    this.code = code;
    this.state = transition.state;
    this.reason = transition.reason;
  }
}

export class PublishRevisionDto {
  @ApiProperty({ description: "Canonical SkillRevision.id to publish" })
  @IsString()
  @MinLength(1)
  revisionId!: string;

  @ApiProperty({ description: "Canonical SemVer for the immutable release" })
  @IsString()
  @Matches(CANONICAL_SKILL_SEMVER, { message: "version must be canonical SemVer" })
  version!: string;

  @ApiProperty({ description: "Required release changelog", minLength: 1, maxLength: 2000 })
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  changelog!: string;
}

export class LifecycleReasonDto implements LifecycleReasonInput {
  @ApiProperty({ description: "Mandatory administrative lifecycle reason", minLength: 1, maxLength: 2000 })
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  reason!: string;
}

export const ReviewDecision = {
  APPROVE: "approve",
  REJECT: "reject",
} as const;
export type ReviewDecisionAction = "approve" | "reject";
export type ReviewDecisionResult = "approved" | "rejected";
export const SubmissionDecision = {
  APPROVED: "approved",
  REJECTED: "rejected",
} as const;
export type SubmissionDecisionValue = (typeof SubmissionDecision)[keyof typeof SubmissionDecision];
export type DecideSubmissionValue = ReviewDecisionAction | SubmissionDecisionValue;

/**
 * Transport view of the canonical SkillRevision release. `release_id` is an
 * alias for the same SkillRevision.id, never a second release identity.
 */
export interface SkillRevisionRelease {
  release_id: string;
  version: string;
  published_at: Date;
}

export interface ReviewDecision {
  submission_id: string;
  skill_id: string;
  revision_id: string;
  submission: SkillSubmissionView;
  author_id: string;
  decider_id: string;
  decided_at: Date;
  decision: ReviewDecisionAction;
  result: ReviewDecisionResult;
  comment: string;
  release_id: string | null;
  version: string;
  published_at: Date | null;
  release: SkillRevisionRelease | null;
}

export enum SkillSubmissionStatus {
  PENDING = "pending",
  APPROVED = "approved",
  REJECTED = "rejected",
}

export const SUBMITTABLE_SKILL_SCOPES = ["team", "organization"] as const;
export type SubmittableSkillScope = (typeof SUBMITTABLE_SKILL_SCOPES)[number];

export interface SubmitSkillInput {
  revisionId: string;
  scope: SubmittableSkillScope;
  tenantId?: string;
  teamId?: string;
  comment?: string;
}

export interface SkillSubmissionView {
  submission_id: string;
  skill_id: string;
  revision_id: string;
  version: string;
  author_id: string;
  submitter_id: string;
  owner_id: string;
  tenant_id: string;
  team_id: string | null;
  scope: SubmittableSkillScope;
  content_digest: string;
  content: string;
  submitted_at: Date;
  decided_at: Date | null;
  decided_by: string | null;
  comment: string | null;
  decision_comment: string | null;
  status: SkillSubmissionStatus;
  /** Lifecycle of the immutable revision linked to this submission. */
  lifecycle_status?: SkillLifecycleStatus;
}

/** Immutable history projection; release_id is always the canonical SkillRevision.id. */
export interface SkillReleaseHistoryItem {
  release_id: string;
  skill_id: string;
  version: string;
  content_hash: string;
  /** API-owned published-artifact integrity projection; absent only for a legacy release. */
  digest_algorithm?: "sha256" | null;
  canonicalization_version?: string | null;
  calculated_at?: Date | null;
  author_id: string;
  status: SkillLifecycleStatus;
  changelog: string | null;
  created_at: Date;
  published_at: Date | null;
  deprecated_at: Date | null;
  revoked_at: Date | null;
  reason: string | null;
  reason_at: Date | null;
}

export interface SkillReleaseHistoryPage {
  data: SkillReleaseHistoryItem[];
  total: number;
  limit: number;
  offset: number;
}

export class SkillRevisionReleaseResponseDto {
  @ApiProperty({ description: "SkillRevision.id; immutable release identity" })
  release_id!: string;

  @ApiProperty()
  version!: string;

  @ApiProperty({ type: String, format: "date-time" })
  published_at!: Date;
}

export class SkillSubmissionResponseDto {
  @ApiProperty()
  submission_id!: string;

  @ApiProperty()
  skill_id!: string;

  @ApiProperty({ description: "SkillRevision.id; immutable submitted release identity" })
  revision_id!: string;

  @ApiProperty()
  version!: string;

  @ApiProperty({ description: "Historical author of the submitted revision" })
  author_id!: string;

  @ApiProperty()
  submitter_id!: string;

  @ApiProperty({ description: "Owning team or tenant container" })
  owner_id!: string;

  @ApiProperty()
  tenant_id!: string;

  @ApiProperty({ enum: SUBMITTABLE_SKILL_SCOPES })
  scope!: SubmittableSkillScope;

  @ApiProperty({ nullable: true })
  team_id!: string | null;

  @ApiProperty()
  content_digest!: string;

  @ApiProperty()
  content!: string;

  @ApiProperty({ type: String, format: "date-time" })
  submitted_at!: Date;

  @ApiProperty({ type: String, format: "date-time", nullable: true })
  decided_at!: Date | null;

  @ApiProperty({ nullable: true })
  decided_by!: string | null;

  @ApiProperty({ nullable: true })
  comment!: string | null;

  @ApiProperty({ nullable: true })
  decision_comment!: string | null;

  @ApiProperty({ enum: SkillSubmissionStatus })
  status!: SkillSubmissionStatus;

  @ApiProperty({ enum: SkillLifecycleStatus, nullable: true })
  lifecycle_status!: SkillLifecycleStatus | null;
}

export class ReviewDecisionResponseDto {
  @ApiProperty()
  submission_id!: string;

  @ApiProperty()
  skill_id!: string;

  @ApiProperty({ description: "SkillRevision.id; immutable release identity" })
  revision_id!: string;

  @ApiProperty({ type: () => SkillSubmissionResponseDto })
  submission!: SkillSubmissionResponseDto;

  @ApiProperty({ description: "Historical author of the submitted revision" })
  author_id!: string;

  @ApiProperty()
  decider_id!: string;

  @ApiProperty({ type: String, format: "date-time" })
  decided_at!: Date;

  @ApiProperty({ enum: ["approve", "reject"] })
  decision!: ReviewDecisionAction;

  @ApiProperty({ enum: ["approved", "rejected"] })
  result!: ReviewDecisionResult;

  @ApiProperty()
  comment!: string;

  @ApiProperty({ nullable: true, description: "SkillRevision.id when approved; null when rejected" })
  release_id!: string | null;

  @ApiProperty()
  version!: string;

  @ApiProperty({ type: String, format: "date-time", nullable: true })
  published_at!: Date | null;

  @ApiProperty({ type: () => SkillRevisionReleaseResponseDto, nullable: true })
  release!: SkillRevisionReleaseResponseDto | null;
}

export interface DecideSubmissionInput {
  decision: DecideSubmissionValue;
  comment: string;
  version?: string;
}

export class DecideSubmissionDto implements DecideSubmissionInput {
  @ApiProperty({ enum: SubmissionDecision })
  @IsEnum(SubmissionDecision)
  decision!: SubmissionDecisionValue;

  @ApiProperty({ description: "Approval or rejection justification", maxLength: 2000 })
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  comment!: string;

  @ApiPropertyOptional({ description: "Canonical SemVer assigned to the approved revision" })
  @IsOptional()
  @IsString()
  @Matches(CANONICAL_SKILL_SEMVER, { message: "version must be canonical SemVer" })
  @MaxLength(20)
  version?: string;
}

export class SubmitSkillDto implements SubmitSkillInput {
  @ApiProperty({ description: "Immutable SkillRevision.id being submitted" })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  revisionId!: string;

  @ApiProperty({ enum: SUBMITTABLE_SKILL_SCOPES })
  @IsIn(SUBMITTABLE_SKILL_SCOPES)
  scope!: SubmittableSkillScope;

  @ApiPropertyOptional({ description: "Authenticated tenant/container assertion" })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  tenantId?: string;

  @ApiPropertyOptional({ description: "Selected team/container assertion" })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  teamId?: string;

  @ApiPropertyOptional({ description: "Submission or review comment", maxLength: 2000 })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  comment?: string;
}

export class CreateRevisionDto {
  @ApiProperty({ description: "Revision content (Markdown)" })
  @IsString()
  content!: string;

  @ApiPropertyOptional({ maxLength: 80 })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  name?: string;

  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}

export class ReviewRevisionDto {
  @ApiProperty({ enum: ReviewDecision })
  @IsEnum(ReviewDecision)
  decision!: ReviewDecisionAction;

  @ApiPropertyOptional({ description: "Required when rejecting", maxLength: 1000 })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;

  @ApiPropertyOptional({ description: "Canonical SemVer assigned to the approved revision" })
  @IsOptional()
  @IsString()
  @Matches(CANONICAL_SKILL_SEMVER, { message: "version must be canonical SemVer" })
  @MaxLength(20)
  version?: string;
}
