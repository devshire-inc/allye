import type { CanonicalSkillPackageInput } from "@/lib/skill-validation";

/** The only active Skills v2 scope vocabulary. */
export const SKILL_SCOPES = ["personal", "team", "organization"] as const
export type SkillScope = (typeof SKILL_SCOPES)[number]
/** Compatibility name for callers; it does not introduce another union. */
export type InternalSkillScope = SkillScope

/** API-owned public lifecycle vocabulary. */
export const SKILL_LIFECYCLE_STATES = ["draft", "in_review", "rejected", "approved", "published", "deprecated", "archived", "revoked"] as const
export type SkillLifecycleState = (typeof SKILL_LIFECYCLE_STATES)[number]
/** Compatibility name for callers; it does not introduce another union. */
export type SkillLifecycleStatus = SkillLifecycleState

/** Persisted revision states accepted by GET /api/skills?lifecycle=. */
export const SKILL_LIST_LIFECYCLE_STATES = ["draft", "in_review", "rejected", "approved", "deprecated", "revoked"] as const
export type SkillListLifecycleStatus = (typeof SKILL_LIST_LIFECYCLE_STATES)[number]

export type SkillCategory =
  | 'frontend' | 'backend' | 'mobile' | 'fullstack'
  | 'devops' | 'infrastructure' | 'architecture' | 'code_review'
  | 'testing' | 'security' | 'documentation' | 'performance' | 'other';

export type SkillSourceType = 'custom' | 'github' | 'skillssh';

export type LifecycleTransition = {
  skill_id: string;
  previous_state: 'published';
  state: 'archived' | 'revoked';
  actor_id: string;
  resource: string;
  reason: string;
  timestamp: string;
};

export interface SourceRelease {
  id: string;
  version: string;
  contentDigest: string;
}

export type SkillSubmissionStatus = 'pending' | 'approved' | 'rejected';

/** Persisted review submission returned by the API. */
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
  scope: 'team' | 'organization';
  content_digest: string;
  content: string;
  submitted_at: string;
  decided_at: string | null;
  decided_by: string | null;
  comment: string | null;
  decision_comment: string | null;
  status: SkillSubmissionStatus;
}

/** Explicit payload for the API submission contract. */
export interface SubmitSkillInput {
  revisionId: string;
  scope: 'team' | 'organization';
  tenantId: string;
  teamId?: string;
  comment?: string;
}

/** Decision values accepted by the API submission decision contract. */
export type SkillDecisionValue = 'approved' | 'rejected';

/** Explicit payload for the API submission decision contract. */
export interface DecideSkillSubmissionInput {
  decision: SkillDecisionValue;
  comment: string;
  version?: string;
}

/** Canonical release transport. `release_id` aliases the immutable SkillRevision.id. */
export type ReleaseHistoryFilters = {
  status?: 'published' | 'approved' | 'deprecated' | 'revoked';
  limit?: number;
  offset?: number;
};

/** Paginated API release history. `data` retains the API's stable order. */
export interface ReleasePageView {
  data: SkillReleaseView[];
  total: number;
  limit: number;
  offset: number;
}

export type CompatibilityState = 'compatible' | 'experimental' | 'incompatible' | 'unsupported' | 'unknown';

/** Read-only API CompatibilityMatrix decision; the App never recalculates it. */
export interface TSkillCompatibility {
  releaseId: string;
  canonicalHash: string;
  runtime: string;
  contractVersion: string;
  state: CompatibilityState;
  allowed: boolean;
  adapter: string | null;
  adapterVersion: string | null;
  limitations: string[];
  code: string | null;
  diagnostic: string;
}

export interface CompatibilityQueryInput {
  releaseId: string;
  canonicalHash: string;
  runtime: string;
  contractVersion: string;
  allowExperimental: boolean;
}

/** Public result vocabulary; API persistence retains `applied` only in ledgerStatus. */
export type SkillDistributionStatus = 'pending' | 'succeeded' | 'noop' | 'failed' | 'conflict' | 'blocked';
export type SkillDistributionOperation = 'export' | 'install';
export type SkillDistributionLedgerStatus = 'pending' | 'applied' | 'failed' | null;

export interface DistributionRequestInput {
  releaseId: string;
  runtime: string;
  runtimeVersion: string;
  allowExperimental: boolean;
  target: string;
  idempotencyKey: string;
}
export interface DistributionRemoveInput { releaseId: string; runtime: string; target: string; idempotencyKey: string; }
export interface ClaudeExportInput extends DistributionRequestInput { runtime: 'claude'; }
/** Aggregate is an API result and must never be recalculated by the App. */
export interface MultiRuntimeDistributionResult { items: SkillDistributionView[]; aggregate: SkillDistributionStatus; }

export interface DistributionUpdateInput {
  releaseId: string;
  runtime: string;
  target: string;
  baseReleaseId: string;
  observedHash: string;
  idempotencyKey: string;
  runtimeVersion?: string;
  allowExperimental?: boolean;
}

export interface RollbackInput {
  targetReleaseId: string;
  runtime: string;
  runtimeVersion: string;
  allowExperimental: boolean;
  target: string;
  observedHash: string;
  idempotencyKey: string;
  reason: string;
}

export interface RollbackAuditView {
  actorId: string;
  source: string;
  fromReleaseId: string;
  targetReleaseId: string;
  target: string;
  reason: string | null;
  timestamp: string;
  status: 'pending' | 'applied' | 'failed';
}

/** API-owned logical distribution result; it is never evidence of a local install. */
export interface PiPackageEvidenceView {
  releaseId: string;
  canonicalHash: string;
  packageSource: string;
  packageVersion: string;
  packageManifestDigest: string;
  packageContentDigest: string;
  layoutIdentity: string;
}

export interface RuntimeEvidenceView {
  runtime: string;
  observedHash: string;
  runtimeVersion: string;
  verifiedAt: string;
  /** API-authorized immutable package receipt; present only for Pi success. */
  piPackage?: PiPackageEvidenceView;
}

export interface SkillDistributionView {
  operationId: string | null;
  distributionId: string | null;
  operation: SkillDistributionOperation;
  status: SkillDistributionStatus;
  ledgerStatus: SkillDistributionLedgerStatus;
  skillId: string;
  releaseId: string;
  version?: string;
  previousReleaseId: string | null;
  runtime: string;
  target: string;
  expectedHash: string;
  contentHash: string;
  baseObservedHash: string;
  observedHash: string | null;
  idempotencyKey: string;
  actorId: string;
  origin: string;
  requestedAt: string | null;
  appliedAt: string | null;
  failedAt: string | null;
  failureCode: string | null;
  diagnostic: string | null;
  evidence?: RuntimeEvidenceView;
  audit?: RollbackAuditView;
  policyReason?: string | null;
}

export interface SkillReleaseView {
  /** Canonical API field. `id` is a legacy read compatibility alias only. */
  release_id?: string;
  id?: string;
  skill_id?: string;
  version?: string;
  content_hash?: string;
  /** SHA-256 of the immutable ordered package manifest, not mutable metadata. */
  canonical_hash?: string | null;
  origin?: Record<string, unknown> | null;
  license?: string | null;
  compatibility?: Record<string, unknown> | null;
  container?: { type: string; id: string | null; name?: string };
  status?: SkillLifecycleStatus;
  author_id?: string;
  content?: string;
  changelog?: string | null;
  reason?: string | null;
  created_at?: string;
  published_at?: string | null;
  deprecated_at?: string | null;
  revoked_at?: string | null;
  reason_at?: string | null;
}

/** Creates a draft release snapshot; version assignment happens at publication. */
export interface CreateReleaseInput {
  content: string;
  name?: string;
  description?: string;
}

export interface PublishReleaseInput {
  releaseId: string;
  version: string;
  changelog: string;
}

export interface ReleaseLifecycleInput {
  releaseId: string;
  reason: string;
}

/** Review-decision release projection; release_id is still the canonical revision ID. */
export interface SkillDecisionReleaseView {
  release_id: string;
  version: string;
  published_at: string;
}

/** Recorded review decision with audit trail; release is null when rejected. */
export interface ReviewDecisionView {
  submission_id: string;
  skill_id: string;
  revision_id: string;
  submission: SkillSubmissionView;
  author_id: string;
  decider_id: string;
  decided_at: string;
  decision: 'approve' | 'reject';
  result: SkillDecisionValue;
  comment: string;
  release_id: string | null;
  version: string;
  published_at: string | null;
  release: SkillDecisionReleaseView | null;
}

/** API resource returned by the personal fork contract. */
export type SkillResource = TSkill & {
  scope: 'personal';
  lifecycleStatus: 'draft';
  forkedFrom: { id: string; name?: string };
  sourceRelease: SourceRelease;
  owner: { type: 'personal'; id: string | null; name?: string };
};

/** Variables accepted by the personal-fork mutation; destination is server-owned. */
export interface ForkPersonalInput {
  scope: 'personal';
  sourceReleaseId: string;
  name?: string;
}
export type SkillOriginKind = 'manual' | 'local_file' | 'github' | 'skillssh' | 'legacy_marketplace';
export type WritableSkillOriginKind = Exclude<SkillOriginKind, 'legacy_marketplace'>;

export interface TSkillRevision {
  id: string;
  skillId?: string;
  revisionNumber?: number;
  authorId?: string;
  author?: SkillAuthor;
  name?: string;
  description?: string | null;
  content?: string;
  category?: SkillCategory;
  version?: string;
  status: SkillLifecycleStatus;
  contentDigest?: string | null;
  originKind: SkillOriginKind;
  sourceRepo?: string | null;
  sourcePath?: string | null;
  sourceBranch?: string | null;
  sourceCommit?: string | null;
  sourceUrl?: string | null;
  importedAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
  submittedAt?: string | null;
  reviewedAt?: string | null;
  reviewerId?: string | null;
  rejectionReason?: string | null;
  isCurrent: boolean;
  origin?: {
    kind?: SkillOriginKind;
    repository?: string | null;
    path?: string | null;
    branch?: string | null;
    commit?: string | null;
    url?: string | null;
    contentDigest?: string | null;
  } | null;
}

export interface SkillAuthor {
  id: string;
  name: string;
  avatar?: string;
  verified?: boolean;
}

/** Owner is the scope container; author remains historical metadata. */
export interface SkillOwner {
  type: SkillScope;
  id: string | null;
  name?: string;
}

/** Canonical App projection of the API skill resource. */
export interface TSkill {
  id: string;
  name: string;
  slug: string;
  description?: string;
  content: string;
  scope: SkillScope;
  category: SkillCategory;
  version: string;
  author?: SkillAuthor;
  authorId: string;
  owner?: SkillOwner;
  maintainers?: Array<{ id: string; grant_id?: string; name?: string; email?: string }>;
  capabilities?: SkillCapability;
  teamId?: string;
  tenantId?: string;
  team?: { id: string; name: string } | null;
  tenant?: { id: string; name: string } | null;
  isActive: boolean;
  sourceType: SkillSourceType;
  sourceRepo: string | null;
  sourcePath: string | null;
  sourceCommit: string | null;
  sourceUrl: string | null;
  importedAt: string | null;
  supportedAgents: string[];
  createdAt: string;
  updatedAt: string;
  lifecycleStatus?: SkillLifecycleState;
  revisionId?: string | null;
  approvedRevisionId?: string | null;
  approvedStatus?: SkillLifecycleState | null;
  isCurrent?: boolean;
  canonicalHash?: string | null;
  contentDigest?: string | null;
  originKind?: SkillOriginKind;
  sourceBranch?: string | null;
  origin?: Record<string, unknown> | null;
  compatibility?: Record<string, unknown> | null;
  release?: SkillReleaseView | null;
  sourceRelease?: SourceRelease | null;
  requestId?: string;
  runtimes?: string[];
  supportedRuntimes?: string[];
  revisions?: TSkillRevision[];
  forkedFromId?: string;
  forkedFrom?: { id: string; name: string; owner?: SkillOwner; author?: { id?: string; name: string } };
  /** Legacy presentation fields; never used as installation evidence or public ranking inputs. */
  downloads?: number;
  rating?: number;
  ratingCount?: number;
  forkCount?: number;
  installCount?: number;
  tags?: string[];
  sourceOwner?: SkillOwner;
  sourceAuthor?: Pick<SkillAuthor, 'id' | 'name'>;
  lifecycle?: { status?: SkillLifecycleState; revisionId?: string | null; approvedRevisionId?: string | null; isCurrent?: boolean };
}

export type TSkillRaw = {
  id: string;
  scope: SkillScope;
  category: SkillCategory;
  tenant_id?: string;
  team_id?: string;
  author_id: string;
  author?: {
    id: string;
    name: string;
  };
  name: string;
  slug: string;
  description?: string;
  content: string;
  version: string;
  forked_from_id?: string;
  forked_from?: {
    id: string;
    name: string;
    author?: { name: string };
  };
  downloads: number;
  rating?: number;
  rating_count?: number;
  is_active: boolean;
  source_type: SkillSourceType;
  source_repo: string | null;
  source_path: string | null;
  source_commit: string | null;
  source_url: string | null;
  imported_at: string | null;
  install_count: number;
  fork_count: number;
  supported_agents: string[];
  owner?: { type: SkillScope; id: string | null; name?: string };
  maintainers?: Array<{ id: string; grant_id?: string; name?: string; email?: string }>;
  team?: { id: string; name: string } | null;
  tenant?: { id: string; name: string } | null;
  created_at: string;
  updated_at: string;
  lifecycle_status?: SkillLifecycleStatus;
  revision_id?: string | null;
  approved_revision_id?: string | null;
  approved_status?: SkillLifecycleStatus | null;
  is_current?: boolean;
  content_digest?: string | null;
  origin_kind?: SkillOriginKind;
  source_branch?: string | null;
};

export type PersonalSkillFileInput = {
  path: string;
  content: string;
  name?: string;
  description?: string;
  category?: SkillCategory;
  supported_agents?: string[];
  canonical_package?: CanonicalSkillPackageInput;
};

export type SkillGrantRole = 'editor';
export type SkillGovernanceAction = 'skills:manage';
export type SkillGovernanceCode =
  | 'SKILL_GOVERNANCE_SCOPE'
  | 'SKILL_GOVERNANCE_RESOURCE'
  | 'SKILL_GOVERNANCE_TENANT'
  | 'SKILL_GOVERNANCE_TEAM'
  | 'SKILL_GOVERNANCE_DENIED';

/** Explicit editor grant returned by the `/maintainers` compatibility route. */
export interface SkillGrant {
  id?: string;
  skill_id: string;
  /** API compatibility field; normalized subject_id is canonical for UI. */
  user_id: string;
  subject_id: string;
  container_id: string;
  role: SkillGrantRole;
  /** Elevated management remains API-owned and requires this action. */
  elevated_action: SkillGovernanceAction;
  granted_by?: string;
  granted_at?: string;
  created_at?: string;
  revoked_by?: string | null;
  revoked_at?: string | null;
  code?: SkillGovernanceCode;
}

export type SkillCapability = {
  view?: boolean;
  fork?: boolean;
  edit?: boolean;
  delete?: boolean;
  trash?: boolean;
  toggle?: boolean;
  decide?: boolean;
  manageGrants?: boolean;
  readLifecycleHistory?: boolean;
  createRelease?: boolean;
  publishRelease?: boolean;
  deprecateRelease?: boolean;
  revokeRelease?: boolean;
  export?: boolean;
  distribute?: boolean;
  rollback?: boolean;
};

export type SkillOrderBy = 'updated_at';

export type InternalSkillFilters = {
  scope?: InternalSkillScope;
  category?: SkillCategory;
  ownerId?: string;
  /** Compatibility alias accepted by MCP/legacy consumers; serialized as ownerId. */
  owner?: string;
  /** Selected team (ALY-156); the API narrows only the team branch, personal and organization skills stay. */
  team_id?: string;
  lifecycle?: SkillListLifecycleStatus;
  runtime?: string;
  query?: string;
  limit: number;
  offset: number;
  orderBy?: SkillOrderBy;
  officialOnly?: boolean;
};

/** Normalized authorized resource consumed by the internal library views. */
export type SkillResourceView = TSkill;

export type SkillPage = {
  data: SkillResourceView[];
  total: number;
  limit: number;
  offset: number;
  /** Diagnostic metadata from the API envelope; never a client-generated ID. */
  requestId?: string;
};

export type TSkillCreate = {
  scope: InternalSkillScope;
  category: SkillCategory;
  name: string;
  slug?: string;
  description?: string;
  content: string;
  origin_kind?: WritableSkillOriginKind;
  source_type?: SkillSourceType;
  source_repo?: string;
  source_path?: string;
  source_branch?: string;
  source_commit?: string;
  source_url?: string;
  canonical_package?: CanonicalSkillPackageInput;
};

export type TSkillUpdate = {
  name?: string;
  description?: string;
  content?: string;
  category?: SkillCategory;
  is_active?: boolean;
};

export interface TrashSkillResult {
  id: string;
  is_active: false;
}

export type TSkillFork = {
  scope: InternalSkillScope;
  name?: string;
  /** Explicit namespace key used to recover from a server 409 collision. */
  slug?: string;
};

export type TSkillImport = {
  url: string;
  scope?: InternalSkillScope;
  paths: string[];
  source_branch?: string;
};

export type TGithubFile = {
  path: string;
  name: string;
};

export type TGithubFileList = {
  repo: string;
  branch: string;
  files: TGithubFile[];
};

export const EXPORT_FORMATS = ["cursor", "claude", "copilot", "windsurf", "opencode", "codex", "gemini"] as const
export type ExportFormat = (typeof EXPORT_FORMATS)[number]

/** UI metadata is indexed by the canonical export catalog, never a second format list. */
const EXPORT_FORMAT_PRESENTATION: Record<ExportFormat, { label: string; file: string }> = {
  cursor: { label: "Cursor", file: ".cursor/rules/*.mdc" },
  claude: { label: "Claude Code", file: "CLAUDE.md" },
  copilot: { label: "GitHub Copilot", file: ".github/copilot-instructions.md" },
  windsurf: { label: "Windsurf", file: ".windsurfrules" },
  opencode: { label: "OpenCode", file: "AGENTS.md" },
  codex: { label: "Codex", file: "AGENTS.md" },
  gemini: { label: "Gemini", file: ".gemini/rules.md" },
}
export const SKILL_EXPORT_FORMAT_OPTIONS = EXPORT_FORMATS.map((value) => ({ value, ...EXPORT_FORMAT_PRESENTATION[value] }))

export type TSkillFilter = InternalSkillFilters

export type TSkillStats = {
  total: number;
  personal: number;
  team: number;
  organization: number;
};

export type TSkillData = SkillPage & {
  /** Legacy list facade; the authorized API contract is SkillPage.data. */
  skills: TSkill[];
  stats: TSkillStats;
  filters: TSkillFilter;
};

export const DEFAULT_SKILL_FILTERS: TSkillFilter = {
  limit: 50,
  offset: 0,
  officialOnly: false,
};
