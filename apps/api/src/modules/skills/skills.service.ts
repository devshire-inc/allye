import { createHash } from "node:crypto";
import { safeFetch } from "../../common/security/safe-fetch.js";
import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  Optional,
  UnprocessableEntityException,
} from "@nestjs/common";
import {
  ClientModule,
  ModuleAction,
  SkillRevisionStatus,
  SkillScope,
} from "@prisma/client";
import {
  SkillsRepository,
  SkillListItem,
  SkillListOptions,
  type SkillRoomCheck,
} from "./infrastructure/skills.repository.js";
import type { SkillPage } from "./dto/skill-filters.dto.js";
import type { SkillCorrelationResponseDto } from "./dto/skill-correlation.dto.js";
import type {
  DistributionRequest,
  RollbackRequest,
} from "./dto/skill-distribution.dto.js";
import type { DistributionArtifactEvidence } from "./skill-distribution-gate.service.js";
import {
  CreateSkillDto,
  InternalSkillScope,
  SkillCategoryEnum,
  SkillOriginKind,
  SkillSourceType,
  UpdateSkillDto,
  ForkSkillDto,
  ImportSkillDto,
  ImportFileSkillsDto,
} from "./dto/create-skill.dto.js";
import {
  CreateRevisionDto,
  PublishRevisionDto,
  LifecycleReasonInput,
  LifecycleTransition,
  SkillBlockedError,
  SkillRevisionBlockedError,
  SkillLifecycleState,
  DecideSubmissionInput,
  ReviewDecision,
  ReviewRevisionDto,
  SkillLifecycleStatus,
  SubmissionDecision,
  SkillSubmissionStatus,
  SkillSubmissionView,
  SubmitSkillInput,
  SUBMITTABLE_SKILL_SCOPES,
} from "./dto/lifecycle.dto.js";
import { SkillLifecycleRepository } from "./infrastructure/skill-lifecycle.repository.js";
import { SkillDistributionRepository } from "./infrastructure/skill-distribution.repository.js";
import {
  canInstallSkill,
  GovernanceAuthorizationService,
  SkillGovernanceAction,
  skillViewerFromUser,
  type SkillGovernanceResource,
  type SkillViewer,
} from "./governance-authorization.service.js";
import { PLAN_FEATURES } from "../../common/plan-limits/plan-limits.constants.js";
import { answerPlanBusy, PlanLimitsService } from "../../common/plan-limits/plan-limits.service.js";
import { PermissionsService } from "../../access/permissions/permissions.service.js";
import { CanonicalSkillValidator } from "./canonical-skill/canonical-skill.validator.js";
import {
  buildCanonicalRelease,
  buildCanonicalSkillManifest,
  createCanonicalSkillPackageFromContent,
  createLegacyCanonicalSkillPackage,
  type CanonicalSkillPackage,
} from "./canonical-skill/canonical-skill.contract.js";
import { COMPATIBILITY_MATRIX_V1 } from "./canonical-skill/compatibility-matrix.v1.js";
import {
  ownerForSkill,
  resolveSkillScopeTarget,
  SkillOwner,
  SkillScopeActor,
  type SkillScopeTarget,
} from "./skill-scope.js";
import { rejectMarketplace } from "./marketplace-retirement.js";
import {
  toDistributionEligibilityTransport,
  type DistributionEligibility,
} from "./integrity.service.js";
import { AuditService } from "../audit/audit.service.js";
import {
  safeAuditDiagnostic,
  type SkillAuditChannel,
  type SkillAuditEvent,
  type SkillAuditResourceType,
} from "../audit/types/skill-audit-event.js";

// ── GitHub helpers ──────────────────────────────────────────────────────────

function parseGithubRepoUrl(rawUrl: string): {
  owner: string;
  repo: string;
  branch: string | null;
} {
  const url = rawUrl.trim().replace(/\/$/, "");
  const match = url.match(
    /^(?:https?:\/\/)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/tree\/([^/]+))?$/,
  );
  if (!match || [match[1], match[2]].some((n) => n === "." || n === "..")) {
    throw new BadRequestException(
      "Invalid GitHub URL. Expected format: https://github.com/owner/repo",
    );
  }
  return { owner: match[1], repo: match[2], branch: match[3] ?? null };
}

/** One message for a refused or failed `download_url` fetch (ALY-96 D-09). */
const GITHUB_DOWNLOAD_FAILED_MESSAGE = "Failed to fetch GitHub file";
const GITHUB_RAW_HOST = "raw.githubusercontent.com";

/** AC-04: https, exactly raw.githubusercontent.com, no userinfo, port or trailing dot. */
function parseGithubDownloadUrl(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  // An explicit default port (":443") disappears in the parsed URL, so the
  // authority is checked on the raw text as well.
  const authority = raw.replace(/^[a-z]+:\/\//i, "").split(/[/?#]/)[0];
  if (
    url.protocol !== "https:" ||
    url.hostname !== GITHUB_RAW_HOST ||
    url.username ||
    url.password ||
    url.port ||
    authority.includes("@") ||
    authority.includes(":")
  ) {
    return null;
  }
  return url;
}

async function getDefaultBranch(owner: string, repo: string): Promise<string> {
  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}`, {
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!res.ok) {
    throw new BadRequestException(
      `GitHub repository not found or not accessible: ${owner}/${repo}`,
    );
  }
  const data = (await res.json()) as { default_branch: string };
  return data.default_branch;
}

type GithubFileResponse = {
  content?: string;
  encoding?: string;
  download_url?: string;
  html_url?: string;
};

type GithubCommitResponse = Array<{
  sha?: string;
  author?: { login?: string | null } | null;
  commit?: { author?: { name?: string | null } | null } | null;
}>;
type HydratableSkill = NonNullable<
  Awaited<ReturnType<SkillsRepository["create"]>>
>;
type SkillReadRecord = NonNullable<
  Awaited<ReturnType<SkillsRepository["get"]>>
>;
type SkillApprovedRevisionArtifact = {
  package_digest?: string | null;
  validation_result?: unknown;
};
type SkillListResponseItem = SkillListItem & {
  owner?: SkillOwner;
  revision?: { is_current?: boolean; [key: string]: unknown };
};

async function resolveGithubCommit(
  owner: string,
  repo: string,
  path: string,
  branch: string,
): Promise<{ sha: string | null; author?: string }> {
  const endpoint = `https://api.github.com/repos/${owner}/${repo}/commits?path=${encodeURIComponent(path)}&sha=${encodeURIComponent(branch)}&per_page=1`;
  try {
    const res = await fetch(endpoint, {
      headers: { Accept: "application/vnd.github+json" },
    });
    if (!res.ok || typeof res.json !== "function") return { sha: null };
    const commits = (await res.json()) as GithubCommitResponse;
    const commit = commits[0];
    const author =
      commit?.author?.login ?? commit?.commit?.author?.name ?? undefined;
    return { sha: commit?.sha ?? null, ...(author ? { author } : {}) };
  } catch {
    return { sha: null };
  }
}

async function fetchGithubFile(
  owner: string,
  repo: string,
  path: string,
  branch: string,
): Promise<{
  content: string;
  commit: string | null;
  author?: string;
  url: string;
}> {
  const encodedPath = path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const endpoint = `https://api.github.com/repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`;
  const res = await fetch(endpoint, {
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!res.ok) {
    throw new BadRequestException(`Failed to fetch GitHub file: ${res.status}`);
  }
  let data: GithubFileResponse | null = null;
  if (typeof res.json === "function") {
    try {
      data = (await res.json()) as GithubFileResponse;
    } catch {
      // Raw-content responses are supported for older GitHub-compatible mocks
      // and simply do not provide a commit SHA.
    }
  }
  let content: string;
  if (data?.content && data.encoding === "base64") {
    content = Buffer.from(data.content.replace(/\s/g, ""), "base64").toString(
      "utf8",
    );
  } else if (data?.content) {
    content = data.content;
  } else if (data?.download_url) {
    const downloadUrl = parseGithubDownloadUrl(data.download_url);
    if (!downloadUrl) {
      throw new BadRequestException(GITHUB_DOWNLOAD_FAILED_MESSAGE);
    }
    try {
      // Redirects off: a 302 to another host fails closed (D-05).
      content = await safeFetch(downloadUrl.toString(), {
        followRedirects: false,
      });
    } catch {
      throw new BadRequestException(GITHUB_DOWNLOAD_FAILED_MESSAGE);
    }
  } else {
    content = await res.text();
  }
  const resolvedCommit = await resolveGithubCommit(owner, repo, path, branch);
  return {
    content,
    commit: resolvedCommit.sha,
    ...(resolvedCommit.author ? { author: resolvedCommit.author } : {}),
    url:
      data?.html_url ??
      `https://github.com/${owner}/${repo}/blob/${encodeURIComponent(branch)}/${encodedPath}`,
  };
}

async function fetchGithubTree(
  owner: string,
  repo: string,
  branch: string,
): Promise<{ path: string; type: string }[]> {
  const res = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    { headers: { Accept: "application/vnd.github+json" } },
  );
  if (!res.ok) {
    throw new BadRequestException(
      `Failed to fetch repository tree: ${res.status}`,
    );
  }
  const data = (await res.json()) as { tree: { path: string; type: string }[] };
  return data.tree ?? [];
}

function extractMetadata(
  content: string,
  filePath: string,
): { name: string; description: string | null } {
  // 1. YAML frontmatter
  const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
  if (fmMatch) {
    const fm = fmMatch[1];
    const nameMatch = fm.match(/^name:\s*["']?(.+?)["']?\s*$/m);
    const descMatch = fm.match(/^description:\s*["']?(.+?)["']?\s*$/m);
    if (nameMatch) {
      return {
        name: nameMatch[1].trim(),
        description: descMatch ? descMatch[1].trim() : null,
      };
    }
  }
  // 2. First # heading
  const h1Match = content.match(/^#\s+(.+)/m);
  if (h1Match) {
    return { name: h1Match[1].trim(), description: null };
  }
  // 3. Filename
  const filename = filePath.split("/").pop() ?? filePath;
  const name = filename
    .replace(/\.md$/i, "")
    .replace(/[-_]/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
  return { name, description: null };
}

function nameFromPath(filePath: string): string {
  const filename = filePath.split("/").pop() ?? filePath;
  return filename
    .replace(/\.(md|mdc|markdown|txt)$/i, "")
    .replace(/[-_]/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

const MAX_IMPORTED_CONTENT_BYTES = 1024 * 1024;
const APPROVED_IMPORT_EXTENSIONS = /\.(md|mdc|markdown|txt)$/i;

function validateImportedPath(rawPath: string): string {
  const path = rawPath.trim();
  const segments = path.split(/[\\/]/);
  if (
    !path ||
    path.includes("\0") ||
    path.startsWith("/") ||
    path.startsWith("\\") ||
    segments.includes("..") ||
    /[?#%]/.test(path)
  ) {
    throw new BadRequestException("Import path must be a safe relative path");
  }
  if (!APPROVED_IMPORT_EXTENSIONS.test(path)) {
    throw new BadRequestException(
      "Only approved Markdown skill files may be imported",
    );
  }
  return path.replace(/\\/g, "/");
}

function validateImportedContent(content: string): void {
  const trimmed = content.trim();
  if (!trimmed) {
    throw new BadRequestException("Imported skill content cannot be empty");
  }
  if (Buffer.byteLength(content, "utf8") > MAX_IMPORTED_CONTENT_BYTES) {
    throw new BadRequestException(
      "Imported skill content exceeds the 1 MiB limit",
    );
  }
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(content)) {
    throw new BadRequestException(
      "Imported skill content contains invalid control characters",
    );
  }

  // A leading frontmatter fence is a common SKILL.md contract. Reject an
  // unterminated or structurally empty fence instead of persisting content
  // that cannot be parsed consistently by importers and editors.
  if (/^---(?:\r?\n|$)/.test(trimmed)) {
    const closingFence = trimmed.indexOf("\n---", 4);
    if (closingFence < 0) {
      throw new BadRequestException("Imported skill frontmatter is malformed");
    }
    const frontmatter = trimmed.slice(4, closingFence).trim();
    if (!frontmatter || !/^[A-Za-z][A-Za-z0-9_-]*\s*:/m.test(frontmatter)) {
      throw new BadRequestException("Imported skill frontmatter is malformed");
    }
  }
}

// ───────────────────────────────────────────────────────────────────────────

export type ExportFormat =
  | "cursor"
  | "claude"
  | "copilot"
  | "windsurf"
  | "opencode"
  | "cline"
  | "roo"
  | "amp"
  | "goose"
  | "kiro"
  | "codex"
  | "droid"
  | "gemini"
  | "kilo"
  | "trae"
  | "vscode"
  | "antigravity"
  | "skill_md";

export interface UserContext extends SkillScopeActor {
  teamId: string | null;
  teamIds?: string[];
  /** Correlation values are propagated from the originating channel headers. */
  correlationId?: string;
  requestId?: string;
  channel?: SkillAuditChannel;
  /** Permission projection populated by PermissionsGuard for compatibility. */
  permissions: string[];
}

export interface SkillCapabilities {
  edit: boolean;
  delete: boolean;
  trash: boolean;
  toggle: boolean;
  fork: boolean;
  decide: boolean;
  manageGrants: boolean;
  readLifecycleHistory: boolean;
  createRelease: boolean;
  publishRelease: boolean;
  deprecateRelease: boolean;
  revokeRelease: boolean;
  export: boolean;
  distribute: boolean;
  install: boolean;
  rollback: boolean;
}

type SkillDetailProjection = SkillReadRecord &
  Record<string, unknown> & {
    capabilities: SkillCapabilities;
    owner?: SkillOwner;
    lifecycle_status?: string;
    revision_id?: string | null;
    release?: Record<string, unknown> | null;
  };

export class RollbackPolicyBlockedError extends ForbiddenException {
  constructor() {
    super({
      statusCode: 403,
      code: "SKILL_ROLLBACK_POLICY_BLOCKED",
      message: "Organization policy does not allow rollback for this target",
    });
  }
}

type EditorGrantRecord = {
  user_id: string;
  revoked_at: Date | null;
};

type SkillAuthorizationRecord = {
  id?: string;
  scope: SkillScope | string;
  tenant_id: string | null;
  team_id: string | null;
  author_id: string;
  maintainer_grants?: readonly EditorGrantRecord[];
  maintainerGrants?: readonly EditorGrantRecord[];
};

/** Without an organization there is no plan to check, so nothing can be created (ALY-342 BR-06). */
const organizationRequired = () =>
  new BadRequestException("A current organization is required to create a skill");

@Injectable()
export class SkillsService {
  constructor(
    private readonly repository: SkillsRepository,
    @Optional() private readonly lifecycle?: SkillLifecycleRepository,
    @Optional() private readonly permissions?: PermissionsService,
    @Optional() private readonly governance?: GovernanceAuthorizationService,
    @Optional()
    private readonly canonicalSkillValidator?: CanonicalSkillValidator,
    @Optional()
    private readonly auditService?: AuditService,
    @Optional()
    private readonly distributionRepository?: SkillDistributionRepository,
    @Optional()
    private readonly planLimits?: PlanLimitsService,
  ) {}

  async list(
    user: UserContext,
    options: SkillListOptions,
  ): Promise<SkillPage<SkillListResponseItem>> {
    this.rejectMarketplaceScope(options.scope);
    return this.searchAuthorizedSkills(user, options);
  }

  /**
   * The sole API authorization/lifecycle seam for distribution requests.
   * It resolves only the immutable approved/current SkillRevision identity;
   * distribution adapters never select or authorize releases themselves.
   */
  async resolveApprovedRelease(
    user: UserContext,
    input: DistributionRequest,
    // Request and update pass INSTALL; export (and any legacy caller) keeps
    // today's DISTRIBUTE authority by default.
    action:
      | SkillGovernanceAction.INSTALL
      | SkillGovernanceAction.DISTRIBUTE = SkillGovernanceAction.DISTRIBUTE,
  ): Promise<{
    skillId: string;
    releaseId: string;
    version?: string;
    packageHash: string;
    artifact: DistributionArtifactEvidence;
  }> {
    const skill = await this.getReadableOrNotFound(input.skillId, user);
    this.assertMarketplaceReadOnly(skill);
    if (action === SkillGovernanceAction.INSTALL) {
      // Request and update (D-10): the right to install equals the right to
      // view. No active-team equality, module permission or admin bypass.
      if (!canInstallSkill(skill, skillViewerFromUser(user))) {
        throw this.distributionNotAuthorized(input.releaseId);
      }
    } else {
      try {
        this.assertCanAccessMutation(skill, user);
        await this.assertGovernance(user, skill, action);
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "Distribution authorization was denied";
        const code = message.includes("selected team")
          ? "TEAM_SELECTION_REQUIRED"
          : "DISTRIBUTION_NOT_AUTHORIZED";
        throw this.distributionNotAuthorized(input.releaseId, code, message);
      }
    }

    // Resolve the persisted API eligibility decision before the generic
    // approved/current projection so revoked/draft/risk states keep their
    // canonical envelope and reason codes.
    await this.assertDistributionIntegrity(input.releaseId);

    const release = skill.approved_revision;
    if (
      skill.is_active === false ||
      skill.approved_revision_id !== input.releaseId ||
      release?.id !== input.releaseId ||
      release.status !== SkillRevisionStatus.approved
    ) {
      throw new ConflictException(
        "Release must be the current approved release",
      );
    }
    const artifact = (
      release as typeof release & {
        artifact?: {
          package_digest: string;
          validation_result: { valid?: boolean };
        };
      }
    ).artifact;
    if (
      !artifact?.package_digest ||
      artifact.validation_result?.valid !== true
    ) {
      throw new ConflictException(
        "Current approved release requires a valid canonical artifact",
      );
    }
    return {
      skillId: skill.id,
      releaseId: release.id,
      ...(release.version ? { version: release.version } : {}),
      packageHash: artifact.package_digest,
      artifact: {
        packageDigest: artifact.package_digest,
        expectedHash: artifact.package_digest,
        validationResult: artifact.validation_result,
      },
    };
  }

  /**
   * API-only persisted integrity gate for official distribution operations.
   * It is intentionally evaluated after authorization/release resolution and
   * before a compatibility decision or ledger writer can run.
   */
  async assertDistributionIntegrity(
    releaseId: string,
  ): Promise<DistributionEligibility> {
    this.requireLifecycle();
    const eligibility =
      await this.lifecycle!.evaluateIntegrityEligibility(releaseId);
    const artifact = await this.lifecycle!.getCanonicalArtifact(releaseId);
    if (
      eligibility.canonicalHash &&
      artifact?.package_digest !== eligibility.canonicalHash
    ) {
      throw new ConflictException({
        code: "CANONICAL_HASH_INCONSISTENT",
        ...toDistributionEligibilityTransport({
          ...eligibility,
          eligible: false,
          integrityStatus: "hash_inconsistent",
          reasonCodes: ["CANONICAL_HASH_INCONSISTENT"],
        }),
        message: "Canonical artifact hash does not match persisted integrity",
      });
    }
    if (!eligibility.eligible) {
      throw new ConflictException({
        code: eligibility.reasonCodes[0],
        ...toDistributionEligibilityTransport(eligibility),
        message: "Release integrity is not eligible for official distribution",
      });
    }
    return eligibility;
  }

  /** API-owned immutable package read; adapters never access persistence directly. */
  async readCanonicalArtifact(
    user: UserContext,
    input: {
      skillId: string;
      releaseId: string;
      canonicalHash: string;
      requireCurrent?: boolean;
    },
  ) {
    const skill = await this.getReadableOrNotFound(input.skillId, user);
    const release = skill.approved_revision;
    if (
      input.requireCurrent !== false &&
      (skill.is_active === false ||
        skill.approved_revision_id !== input.releaseId ||
        release?.id !== input.releaseId ||
        release.status !== SkillRevisionStatus.approved)
    )
      throw new ConflictException(
        "Release must be the current approved release",
      );
    this.requireLifecycle();
    const artifact = await this.lifecycle!.readCanonicalArtifact(
      input.skillId,
      input.releaseId,
    );
    if (
      !artifact ||
      artifact.package_digest !== input.canonicalHash ||
      (artifact.validation_result as { valid?: unknown }).valid !== true
    ) {
      throw new ConflictException(
        "Canonical artifact identity or validation is invalid",
      );
    }
    const manifest = artifact.manifest as {
      sha256?: unknown;
      files?: Array<{ path?: unknown; bytes?: unknown; sha256?: unknown }>;
    };
    if (
      manifest.sha256 !== artifact.package_digest ||
      !Array.isArray(manifest.files)
    ) {
      throw new ConflictException("Canonical artifact manifest is invalid");
    }
    const recomputed = buildCanonicalSkillManifest(
      artifact.files.map((file) => ({
        path: file.path,
        bytes: file.content,
        kind: file.kind === "binary" ? "binary" : "file",
      })),
    );
    if (
      recomputed.sha256 !== artifact.package_digest ||
      recomputed.sha256 !== manifest.sha256 ||
      artifact.files.some(
        (file) =>
          file.path.startsWith("/") ||
          file.path
            .split("/")
            .some((part) => !part || part === "." || part === "..") ||
          !["file", "binary"].includes(file.kind),
      )
    ) {
      throw new ConflictException(
        "Canonical artifact aggregate integrity check failed",
      );
    }
    const manifestFiles = new Map(
      manifest.files.map((file) => [file.path, file]),
    );
    for (const file of artifact.files) {
      const manifestFile = manifestFiles.get(file.path);
      if (
        !manifestFile ||
        manifestFile.bytes !== file.byte_length ||
        manifestFile.sha256 !== file.sha256 ||
        createHash("sha256").update(file.content).digest("hex") !== file.sha256
      ) {
        throw new ConflictException(
          "Canonical artifact integrity check failed",
        );
      }
    }
    if (manifestFiles.size !== artifact.files.length)
      throw new ConflictException("Canonical artifact manifest is incomplete");
    if (
      !artifact.revision ||
      artifact.revision.id !== input.releaseId ||
      !artifact.revision.version?.trim()
    ) {
      throw new ConflictException("Canonical artifact release version is unavailable");
    }
    return {
      skill_id: skill.id,
      release_id: input.releaseId,
      version: artifact.revision.version,
      canonical_hash: artifact.package_digest,
      manifest: artifact.manifest,
      files: artifact.files.map((file) => ({
        path: file.path,
        bytes_base64: Buffer.from(file.content).toString("base64"),
        kind: file.kind,
      })),
      origin: artifact.origin,
      license: artifact.license,
      compatibility: artifact.compatibility,
      compatibility_matrix: COMPATIBILITY_MATRIX_V1,
      integrity: { valid: true, package_digest: artifact.package_digest },
    };
  }

  /**
   * Resolves an explicit historical release for rollback. The target is never
   * inferred by an adapter: it must be an approved, same-skill release that is
   * distinct from the current official pointer.
   */
  async resolveRollbackRelease(
    user: UserContext,
    input: RollbackRequest,
  ): Promise<{
    skillId: string;
    releaseId: string;
    packageHash: string;
    artifact: DistributionArtifactEvidence;
  }> {
    await this.assertRollbackAllowed(
      user,
      input.skillId,
      input.runtime,
      input.target,
    );
    this.requireLifecycle();

    const skill = await this.repository.get(input.skillId);
    if (
      !skill ||
      skill.is_active === false ||
      !skill.approved_revision?.id ||
      skill.approved_revision.status !== SkillRevisionStatus.approved
    ) {
      throw new ConflictException(
        "Rollback requires an active skill with a current approved release",
      );
    }
    if (input.targetReleaseId === skill.approved_revision_id) {
      throw new ConflictException(
        "Rollback target must be an approved prior release",
      );
    }

    const targetRelease = await this.lifecycle!.getRollbackRelease(
      input.skillId,
      input.targetReleaseId,
    );
    if (
      !targetRelease ||
      targetRelease.status !== SkillRevisionStatus.approved
    ) {
      throw new ConflictException(
        "Rollback target must be an approved available release",
      );
    }
    const artifact = await this.lifecycle!.getCanonicalArtifact(
      targetRelease.id,
    );
    if (
      !artifact?.package_digest ||
      artifact.validation_result.valid !== true
    ) {
      throw new ConflictException(
        "Rollback release requires a valid canonical artifact",
      );
    }
    return {
      skillId: skill.id,
      releaseId: targetRelease.id,
      packageHash: artifact.package_digest,
      artifact: {
        packageDigest: artifact.package_digest,
        expectedHash: artifact.package_digest,
        validationResult: artifact.validation_result,
      },
    };
  }

  /**
   * Rollback is an elevated organization policy action. The API, not an
   * adapter, evaluates tenant/selected-team/governance constraints and emits a
   * stable policy code when that policy rejects a local target.
   */
  async assertRollbackAllowed(
    user: UserContext,
    skillId: string,
    runtime: string,
    target: string,
  ): Promise<void> {
    if (!runtime.trim() || !target.trim()) {
      throw new BadRequestException("Rollback runtime and target are required");
    }
    const skill = await this.getReadableOrNotFound(skillId, user);
    this.assertMarketplaceReadOnly(skill);
    this.assertCanAccessMutation(skill, user);
    try {
      await this.assertGovernance(user, skill, SkillGovernanceAction.REVOKE);
    } catch (error) {
      if (error instanceof ForbiddenException)
        throw new RollbackPolicyBlockedError();
      throw error;
    }
  }

  /**
   * INSTALL from the authenticated request context (execution context):
   * view access to an active, non-marketplace skill. Marketplace keeps 410.
   */
  async assertInstallAccess(user: UserContext, skillId: string): Promise<void> {
    const skill = await this.getReadableOrNotFound(skillId, user);
    this.assertMarketplaceReadOnly(skill);
    if (!canInstallSkill(skill, skillViewerFromUser(user))) {
      throw this.distributionNotAuthorized(null);
    }
  }

  /**
   * INSTALL re-evaluated from persisted state only (D-15): the skill row plus
   * tenant and team membership. Never reads request tenant/team context, so it
   * works for execution-token callers and catches a requester who lost access.
   */
  async assertInstallAccessFromMembership(
    userId: string,
    skillId: string,
  ): Promise<void> {
    const skill = await this.repository.get(skillId);
    if (!skill) throw new NotFoundException("Skill not found");
    this.assertMarketplaceReadOnly(skill);
    const viewer: SkillViewer = await this.repository.findInstallViewer(
      skill,
      userId,
    );
    if (!canInstallSkill(skill, viewer)) {
      throw this.distributionNotAuthorized(null);
    }
  }

  /**
   * Oversight read (D-11): other users' distribution rows are readable only by
   * a caller who can view the skill and passes today's DISTRIBUTE check.
   */
  async canReadAllDistributions(
    user: UserContext,
    skillId: string,
  ): Promise<boolean> {
    const skill = await this.repository.get(skillId);
    if (!skill || skill.scope === "marketplace") return false;
    if (!this.canView(skill, user)) return false;
    try {
      this.assertCanAccessMutation(skill, user);
      await this.assertGovernance(
        user,
        skill,
        SkillGovernanceAction.DISTRIBUTE,
      );
      return true;
    } catch {
      return false;
    }
  }

  private distributionNotAuthorized(
    releaseId: string | null,
    code: "DISTRIBUTION_NOT_AUTHORIZED" | "TEAM_SELECTION_REQUIRED" = "DISTRIBUTION_NOT_AUTHORIZED",
    message = "Distribution authorization was denied",
  ): ConflictException {
    return new ConflictException({
      code,
      release_id: releaseId,
      canonical_hash: null,
      eligible: false,
      integrity_status: "release_not_authorized",
      reason_codes: [code],
      findings: [],
      message,
    });
  }

  /** Reuses the same server-side mutation authority for remove operations. */
  async assertDistributionMutationAccess(
    user: UserContext,
    skillId: string,
  ): Promise<void> {
    const skill = await this.getReadableOrNotFound(skillId, user);
    this.assertMarketplaceReadOnly(skill);
    this.assertCanAccessMutation(skill, user);
    await this.assertGovernance(
      user,
      skill,
      SkillGovernanceAction.DISTRIBUTE,
    );
  }

  async searchAuthorizedSkills(
    user: UserContext,
    options: SkillListOptions,
  ): Promise<SkillPage<SkillListResponseItem>> {
    const effectiveOptions = {
      ...options,
      limit: Math.max(1, Math.min(100, options.limit)),
      offset: Math.max(0, options.offset),
      officialOnly: options.officialOnly ?? true,
    };
    const page = await this.repository.list(
      user.userId,
      user.tenantId,
      this.authorizedTeamIds(user),
      effectiveOptions,
    );
    const data: SkillListResponseItem[] = page.data.map(
      (skill: SkillListItem) =>
        Object.prototype.hasOwnProperty.call(skill, "maintainer_grants")
          ? this.serializeSkill(skill, effectiveOptions.officialOnly === true)
          : this.withLifecycle(skill, effectiveOptions.officialOnly === true),
    );
    return {
      data,
      total: page.total,
      limit: effectiveOptions.limit,
      offset: effectiveOptions.offset,
    };
  }

  async get(id: string, user: UserContext) {
    const skill = await this.getReadableSkillRecord(id, user);
    return this.projectSkillDetail(skill, user);
  }

  /** Server-side authorization policy used by the ID detail endpoint. */
  async canReadSkill(id: string, user: UserContext): Promise<boolean> {
    const skill = await this.repository.get(id);
    return Boolean(
      skill &&
        skill.scope !== SkillScope.marketplace &&
        this.canReadWorkspaceSkillRecord(skill, user),
    );
  }

  async listMaintainers(id: string, user: UserContext) {
    await this.getReadableOrNotFound(id, user);
    return this.repository.listMaintainerGrants(id);
  }

  async listMaintainerGrantAudits(id: string, user: UserContext) {
    const skill = await this.getReadableOrNotFound(id, user);
    if (!(await this.canManageMaintainers(skill, user))) {
      throw new ForbiddenException(
        "You do not have permission to view maintainer audit history: missing right to manage maintainers",
      );
    }
    return this.repository.listMaintainerGrantAudits(id);
  }

  async canMaintain(id: string, user: UserContext): Promise<boolean> {
    const skill = await this.repository.get(id);
    return Boolean(
      skill &&
        this.canView(skill, user) &&
        (await this.canMaintainSkill(skill, user)),
    );
  }

  async grantMaintainer(
    id: string,
    user: UserContext,
    maintainerUserId: string,
  ) {
    const skill = await this.getSkillForMaintainerMutation(id, user);
    await this.assertGovernance(user, skill, SkillGovernanceAction.ARCHIVE);
    if (skill.scope === SkillScope.personal) {
      throw new BadRequestException(
        "Personal skills do not accept shared maintainer grants",
      );
    }
    if (
      !(await this.repository.isMaintainerTargetValid(skill, maintainerUserId))
    ) {
      throw new BadRequestException(
        "Maintainer must belong to the skill scope container",
      );
    }
    return this.repository.grantMaintainer(id, maintainerUserId, user.userId);
  }

  async revokeMaintainer(
    id: string,
    user: UserContext,
    maintainerUserId: string,
  ) {
    const skill = await this.getSkillForMaintainerMutation(id, user);
    await this.assertGovernance(user, skill, SkillGovernanceAction.REVOKE);
    if (skill.scope === SkillScope.personal) {
      throw new BadRequestException(
        "Personal skills do not accept shared maintainer grants",
      );
    }
    return this.repository.revokeMaintainer(id, maintainerUserId, user.userId);
  }

  async getLifecycle(
    id: string,
    user: UserContext,
  ): Promise<LifecycleTransition | null> {
    const skill = await this.repository.get(id);
    if (!skill || !this.canView(skill, user))
      throw new NotFoundException("Skill not found");
    if (!(await this.canReadLifecycleHistory(skill, user))) {
      throw new ForbiddenException("Explicit lifecycle authority is required");
    }
    return this.repository.getLifecycleTransition(id);
  }

  async archive(
    id: string,
    user: UserContext,
    input: LifecycleReasonInput,
  ): Promise<LifecycleTransition> {
    return this.transitionLifecycle(
      id,
      user,
      input,
      SkillLifecycleState.ARCHIVED,
    );
  }

  async revoke(
    id: string,
    user: UserContext,
    input: LifecycleReasonInput,
  ): Promise<LifecycleTransition> {
    return this.transitionLifecycle(
      id,
      user,
      input,
      SkillLifecycleState.REVOKED,
    );
  }

  /** Revision-scoped lifecycle aliases preserve SkillRevision.id as release identity. */
  async deprecateRevision(
    skillId: string,
    revisionId: string,
    user: UserContext,
    input: LifecycleReasonInput,
  ) {
    return this.transitionRevisionLifecycle(
      skillId,
      revisionId,
      user,
      input,
      SkillLifecycleStatus.DEPRECATED,
    );
  }

  async revokeRevision(
    skillId: string,
    revisionId: string,
    user: UserContext,
    input: LifecycleReasonInput,
  ) {
    return this.transitionRevisionLifecycle(
      skillId,
      revisionId,
      user,
      input,
      SkillLifecycleStatus.REVOKED,
    );
  }

  private async transitionRevisionLifecycle(
    skillId: string,
    revisionId: string,
    user: UserContext,
    input: LifecycleReasonInput,
    state: SkillLifecycleStatus.DEPRECATED | SkillLifecycleStatus.REVOKED,
  ) {
    this.requireLifecycle();
    const reason = input?.reason?.trim();
    if (!reason)
      throw new UnprocessableEntityException(
        "A non-empty lifecycle reason is required",
      );
    const skill = await this.getReadableOrNotFound(skillId, user);
    this.assertMarketplaceReadOnly(skill);
    this.assertCanAccessMutation(skill, user);
    await this.assertGovernance(
      user,
      skill,
      state === SkillLifecycleStatus.REVOKED
        ? SkillGovernanceAction.REVOKE
        : SkillGovernanceAction.ARCHIVE,
    );
    try {
      const transitioned = await this.lifecycle!.transitionRevisionLifecycle(
        skillId,
        revisionId,
        user.userId,
        state,
        reason,
      );
      await this.emitSkillAudit(user, {
        resourceType: "skill_revision",
        resourceId: revisionId,
        action: state === SkillLifecycleStatus.REVOKED ? "revoke" : "update",
        scope: skill.scope as "personal" | "team" | "organization",
        result: "success",
        releaseId: revisionId,
        reason,
      });
      return transitioned;
    } catch (error) {
      await this.emitSkillAudit(user, {
        resourceType: "skill_revision",
        resourceId: revisionId,
        action: state === SkillLifecycleStatus.REVOKED ? "revoke" : "update",
        scope: skill.scope as "personal" | "team" | "organization",
        result: "failure",
        releaseId: revisionId,
        reason,
      });
      this.rethrowLifecycleError(error);
    }
  }

  private async assertCurrentRevision(
    skillId: string,
    revisionId: string,
  ): Promise<void> {
    const skill = await this.repository.get(skillId);
    if (
      !skill ||
      skill.approved_revision_id !== revisionId ||
      skill.approved_revision?.id !== revisionId
    ) {
      throw new ConflictException(
        "Revision must be the current approved release",
      );
    }
  }

  private async transitionLifecycle(
    id: string,
    user: UserContext,
    input: LifecycleReasonInput,
    state: SkillLifecycleState.ARCHIVED | SkillLifecycleState.REVOKED,
  ): Promise<LifecycleTransition> {
    const reason = input?.reason?.trim();
    if (!reason) {
      throw new UnprocessableEntityException(
        "A non-empty lifecycle reason is required",
      );
    }
    if (!this.governance) {
      throw new BadRequestException(
        "Governance authorization is not available",
      );
    }

    const skill = await this.getReadableOrNotFound(id, user);
    try {
      this.assertMarketplaceReadOnly(skill);
      this.assertCanAccessMutation(skill, user);
      if (skill.is_active === false) {
        throw new ConflictException(
          "Only published skills can be archived or revoked",
        );
      }

      await this.assertGovernance(
        user,
        skill,
        state === SkillLifecycleState.ARCHIVED
          ? SkillGovernanceAction.ARCHIVE
          : SkillGovernanceAction.REVOKE,
      );
      const digest = await this.canonicalDigestForRevision(
        skill.approved_revision_id ?? undefined,
      );
      const transitioned = await this.repository.transitionLifecycle(
        id,
        user.userId,
        state,
        reason,
        user.tenantId,
      );
      await this.emitSkillAudit(user, {
        resourceType: "skill",
        resourceId: id,
        action: state === SkillLifecycleState.REVOKED ? "revoke" : "update",
        scope: skill.scope as "personal" | "team" | "organization",
        result: "success",
        releaseId: skill.approved_revision_id ?? undefined,
        digest,
        reason,
      });
      return transitioned;
    } catch (error) {
      // Do not create an actor-owned personal failure row containing a foreign
      // resource ID. Authorization failures are intentionally non-disclosing.
      if (!(error instanceof ForbiddenException)) {
        await this.emitSkillAudit(user, {
          resourceType: "skill",
          resourceId: id,
          action: state === SkillLifecycleState.REVOKED ? "revoke" : "update",
          scope: skill.scope as "personal" | "team" | "organization",
          result: "failure",
          ownerId: ownerForSkill(skill).id ?? undefined,
          releaseId: skill.approved_revision_id ?? undefined,
          digest: await this.canonicalDigestForRevision(
            skill.approved_revision_id ?? undefined,
          ),
          reason: safeAuditDiagnostic(error, "SKILL_LIFECYCLE_FAILED"),
        });
      }
      throw error;
    }
  }

  private canonicalPackage(
    packageInput: CanonicalSkillPackage | undefined,
    name: string,
    description: string | null | undefined,
    content: string,
    authoritativeOrigin?: Record<string, unknown>,
  ): CanonicalSkillPackage {
    // Client origin is never audit authority. An importer may attach only
    // provenance it resolved itself; otherwise the optional field is absent.
    const validator =
      this.canonicalSkillValidator ?? new CanonicalSkillValidator();
    const fromContent = packageInput
      ? undefined
      : createCanonicalSkillPackageFromContent(content);
    const clientSafePackage = packageInput
      ? (() => {
          const { origin: _clientOrigin, ...safePackage } = packageInput;
          return safePackage;
        })()
      : // Content that already is a valid canonical SKILL.md must not be
        // wrapped again: synthesizing a frontmatter block on top of it
        // duplicates the header. Frontmatter-like but invalid content still
        // falls back to legacy wrapping so its original bytes are preserved.
        fromContent && validator.validate(fromContent).valid
        ? fromContent
        : createLegacyCanonicalSkillPackage(name, description, content);
    const canonicalPackage = authoritativeOrigin
      ? { ...clientSafePackage, origin: authoritativeOrigin }
      : clientSafePackage;
    // The service boundary is the persistence gate. Never accept a package
    // because a test/module omitted DI: validation is deterministic and local.
    const result = validator.validate(canonicalPackage);
    if (!result.valid)
      throw new UnprocessableEntityException({
        code: "CANONICAL_SKILL_INVALID",
        issues: result.issues,
      });
    return canonicalPackage;
  }

  private canonicalRootContent(
    canonicalPackage: CanonicalSkillPackage,
  ): string {
    const root = canonicalPackage.files.find(
      (file) => file.path === "SKILL.md",
    );
    if (!root || typeof root.bytes !== "string")
      throw new UnprocessableEntityException(
        "Canonical package requires UTF-8 SKILL.md",
      );
    return root.bytes.replace(/\r\n?/g, "\n");
  }

  async create(user: UserContext, dto: CreateSkillDto) {
    this.rejectMarketplaceScope(dto.scope);
    this.assertWritableOrigin(dto.origin_kind);
    // Normal/manual creates have no server-resolved external source. Discard
    // client provenance and preserve optional artifact metadata as absent.
    dto.canonical_package = this.canonicalPackage(
      dto.canonical_package,
      dto.name,
      dto.description,
      dto.content,
    );
    dto.content = this.canonicalRootContent(dto.canonical_package);
    const target = resolveSkillScopeTarget(this.scopeActor(user), dto);
    try {
      await this.assertCanCreateTarget(target, user);
    } catch (error) {
      await this.emitSkillAudit(user, {
        resourceType: "skill",
        resourceId: dto.slug ?? dto.name,
        action: "create",
        scope: target.scope as "personal" | "team" | "organization",
        result: "failure",
        reason: safeAuditDiagnostic(error, "SKILL_AUTHORIZATION_FAILED"),
      });
      throw error;
    }

    let created: Awaited<ReturnType<SkillsRepository["create"]>>;
    try {
      created = await answerPlanBusy(() =>
        this.repository.create(user.userId, target, dto, this.roomFor(user)),
      );
    } catch (error) {
      await this.emitSkillAudit(user, {
        resourceType: "skill",
        resourceId: dto.slug ?? dto.name,
        action: "create",
        scope: target.scope as "personal" | "team" | "organization",
        result: "failure",
        reason: safeAuditDiagnostic(error, "SKILL_CREATE_FAILED"),
      });
      throw error;
    }
    if (created?.id) {
      const draft = await this.latestRevisionAudit(created.id);
      await this.emitSkillAudit(user, {
        resourceType: "skill",
        resourceId: created.id,
        action: "create",
        scope: target.scope as "personal" | "team" | "organization",
        result: "success",
        releaseId: draft.revisionId,
        digest: draft.digest,
      });
    }
    if (this.lifecycle && created?.id) {
      const hydrated = await this.repository.get(created.id);
      return hydrated ? this.serializeHydratedSkill(hydrated) : created;
    }
    return created &&
      Object.prototype.hasOwnProperty.call(created, "maintainer_grants")
      ? this.serializeSkill(created)
      : created;
  }

  async createRevision(id: string, user: UserContext, dto: CreateRevisionDto) {
    this.requireLifecycle();
    const skill = await this.getReadableOrNotFound(id, user);
    let mutationStarted = false;
    try {
      this.assertMarketplaceReadOnly(skill);
      this.assertCanAccessMutation(skill, user);
      await this.assertGovernance(user, skill, SkillGovernanceAction.DRAFT);
      this.assertCurrentReleaseWritable(skill);
      mutationStarted = true;
      const revision = await this.lifecycle!.createRevision(
        id,
        user.userId,
        dto,
      );
      const digest = await this.canonicalDigestForRevision(revision.id);
      await this.emitSkillAudit(user, {
        resourceType: "skill_revision",
        resourceId: revision.id,
        action: "create",
        scope: skill.scope as "personal" | "team" | "organization",
        result: "success",
        releaseId: revision.id,
        digest,
      });
      return revision;
    } catch (error) {
      await this.emitSkillFailure(
        user,
        skill,
        "skill_revision",
        id,
        "create",
        error,
      );
      if (mutationStarted) this.rethrowLifecycleError(error);
      throw error;
    }
  }

  async publishRevision(
    id: string,
    user: UserContext,
    dto: PublishRevisionDto,
  ) {
    this.requireLifecycle();
    const skill = await this.getReadableOrNotFound(id, user);
    let mutationStarted = false;
    try {
      this.assertMarketplaceReadOnly(skill);
      this.assertCanAccessMutation(skill, user);
      await this.assertGovernance(user, skill, SkillGovernanceAction.PUBLISH);
      this.assertCurrentReleaseWritable(skill);
      mutationStarted = true;
      const published = await this.lifecycle!.publishRevision(
        id,
        dto.revisionId,
        user.userId,
        dto,
      );
      const digest = await this.canonicalDigestForRevision(dto.revisionId);
      await this.emitSkillAudit(user, {
        resourceType: "skill_revision",
        resourceId: dto.revisionId,
        action: "publish",
        scope: skill.scope as "personal" | "team" | "organization",
        result: "success",
        releaseId: dto.revisionId,
        digest,
        justification: dto.changelog,
      });
      return published;
    } catch (error) {
      await this.emitSkillFailure(
        user,
        skill,
        "skill_revision",
        dto.revisionId,
        "publish",
        error,
        dto.revisionId,
      );
      if (mutationStarted) this.rethrowLifecycleError(error);
      throw error;
    }
  }

  async listRevisions(id: string, user: UserContext) {
    this.requireLifecycle();
    await this.assertSkillReadable(id, user);
    return this.lifecycle!.listRevisions(id);
  }

  /** Release history has its own read boundary: inaccessible and missing skills
   * deliberately produce the same response, and revision lookup is skill-scoped. */
  async listReleaseHistory(
    id: string,
    user: UserContext,
    options: { status?: SkillLifecycleStatus; limit: number; offset: number },
  ) {
    this.requireLifecycle();
    await this.assertReleaseHistoryReadable(id, user);
    return this.lifecycle!.listReleaseHistory(id, options);
  }

  async getReleaseHistoryItem(
    id: string,
    releaseId: string,
    user: UserContext,
  ) {
    this.requireLifecycle();
    await this.assertReleaseHistoryReadable(id, user);
    const release = await this.lifecycle!.getReleaseHistoryItem(id, releaseId);
    if (!release) throw new NotFoundException("Release not found");
    return release;
  }

  async submitRevision(skillId: string, revisionId: string, user: UserContext) {
    this.requireLifecycle();
    const revision = await this.lifecycle!.getRevision(revisionId);
    if (!revision || revision.skill_id !== skillId)
      throw new NotFoundException("Revision not found");
    const skill = await this.getReadableOrNotFound(skillId, user);
    try {
      this.assertMarketplaceReadOnly(skill);
      if (skill.scope !== "team" && skill.scope !== "organization") {
        throw new BadRequestException(
          "Only team or organization skills can be submitted",
        );
      }
      this.assertCanAccessMutation(skill, user);
      await this.assertGovernance(user, skill, SkillGovernanceAction.SUBMIT);
      this.assertCurrentReleaseWritable(skill);
    } catch (error) {
      await this.emitSkillFailure(
        user,
        skill,
        "skill_revision",
        revisionId,
        "submit",
        error,
        revisionId,
      );
      throw error;
    }

    // Keep the legacy route as a compatibility adapter. Persistence remains
    // exclusively in submitForReview after its matching container validation.
    return this.submitForReview(skillId, user, {
      revisionId,
      scope: skill.scope,
      tenantId: skill.tenant_id ?? undefined,
      teamId: skill.team_id ?? undefined,
    });
  }

  async submitForReview(
    skillId: string,
    user: UserContext,
    input: SubmitSkillInput,
  ): Promise<SkillSubmissionView> {
    this.requireLifecycle();
    if (
      !input?.revisionId?.trim() ||
      !input.scope ||
      !SUBMITTABLE_SKILL_SCOPES.includes(input.scope)
    ) {
      throw new BadRequestException(
        "revisionId and a team or organization scope are required",
      );
    }
    if (!input.tenantId) {
      throw new BadRequestException(
        "tenantId is required for an internal submission",
      );
    }
    if (input.scope === "team" && !input.teamId) {
      throw new BadRequestException("teamId is required for a team submission");
    }
    if (input.scope === "organization" && input.teamId) {
      throw new BadRequestException(
        "Organization submissions cannot target a team",
      );
    }

    const skill = await this.getReadableOrNotFound(skillId, user);
    let mutationStarted = false;
    try {
      this.assertMarketplaceReadOnly(skill);
      if (skill.scope === SkillScope.personal) {
        throw new BadRequestException(
          "Personal skills cannot be submitted for internal publication",
        );
      }
      if (
        skill.scope !== input.scope ||
        skill.tenant_id !== input.tenantId ||
        skill.team_id !== (input.teamId ?? null)
      ) {
        throw new BadRequestException(
          "Submission container does not match the skill",
        );
      }
      if (skill.is_active === false) {
        throw new ConflictException(
          "Archived or revoked skills cannot be submitted",
        );
      }

      this.assertCanAccessMutation(skill, user);
      await this.assertGovernance(user, skill, SkillGovernanceAction.SUBMIT);
      this.assertCurrentReleaseWritable(skill);

      mutationStarted = true;
      const submission = await this.lifecycle!.createSubmission(
        skillId,
        input.revisionId,
        user.userId,
        {
          ownerId: input.scope === "team" ? input.teamId! : input.tenantId,
          tenantId: input.tenantId,
          teamId: input.teamId ?? null,
          scope: input.scope,
          comment: input.comment,
        },
      );
      await this.emitSkillAudit(user, {
        resourceType: "skill_submission",
        resourceId: submission.submission_id,
        action: "submit",
        scope: input.scope,
        result: "success",
        releaseId: input.revisionId,
        justification: input.comment,
      });
      return submission;
    } catch (error) {
      await this.emitSkillFailure(
        user,
        skill,
        "skill_submission",
        input.revisionId,
        "submit",
        error,
        input.revisionId,
      );
      if (mutationStarted) this.rethrowLifecycleError(error);
      throw error;
    }
  }

  async getSubmission(
    skillId: string,
    user: UserContext,
    submissionId: string,
  ): Promise<SkillSubmissionView> {
    this.requireLifecycle();
    if (!submissionId?.trim())
      throw new BadRequestException("submissionId is required");
    const skill = await this.repository.get(skillId);
    const submission = skill
      ? await this.lifecycle!.getSubmission(skillId, submissionId)
      : null;
    if (
      !skill ||
      !submission ||
      !(await this.canReadSubmission(skill, submission, user))
    ) {
      // Do not reveal whether the skill or submission exists to an unauthorized actor.
      throw new NotFoundException("Submission not found");
    }
    return submission;
  }

  async decideSubmission(
    submissionId: string,
    user: UserContext,
    input: DecideSubmissionInput,
  ): Promise<ReviewDecision> {
    this.requireLifecycle();
    if (!submissionId?.trim())
      throw new BadRequestException("submissionId is required");
    const normalizedDecision =
      input?.decision === ReviewDecision.APPROVE ||
      input?.decision === SubmissionDecision.APPROVED
        ? ReviewDecision.APPROVE
        : input?.decision === ReviewDecision.REJECT ||
            input?.decision === SubmissionDecision.REJECTED
          ? ReviewDecision.REJECT
          : null;
    if (!normalizedDecision) {
      throw new UnprocessableEntityException(
        "A valid approved or rejected decision is required",
      );
    }
    const comment = input?.comment?.trim();
    if (!comment)
      throw new UnprocessableEntityException(
        "A non-empty decision comment is required",
      );
    if (!this.governance)
      throw new BadRequestException(
        "Governance authorization is not available",
      );

    const submission = await this.lifecycle!.getSubmissionById(submissionId);
    if (!submission) throw new NotFoundException("Submission not found");
    const skill = await this.repository.get(submission.skill_id);
    if (!skill || !this.canView(skill, user))
      throw new NotFoundException("Submission not found");

    let mutationStarted = false;
    try {
      await this.assertGovernance(user, skill, SkillGovernanceAction.APPROVE);
      if (
        submission.status !== SkillSubmissionStatus.PENDING ||
        (submission.lifecycle_status &&
          submission.lifecycle_status !== SkillLifecycleStatus.IN_REVIEW)
      ) {
        throw new ConflictException(
          "Only in_review submissions can be decided",
        );
      }
      this.assertCurrentReleaseWritable(skill);

      mutationStarted = true;
      const decision = await this.lifecycle!.decideSubmission(
        submissionId,
        user.userId,
        {
          ...input,
          decision: normalizedDecision,
          comment,
        },
      );
      const digest = await this.canonicalDigestForRevision(
        submission.revision_id,
      );
      await this.emitSkillAudit(user, {
        resourceType: "skill_submission",
        resourceId: submissionId,
        action:
          normalizedDecision === ReviewDecision.APPROVE ? "approve" : "reject",
        scope: skill.scope as "personal" | "team" | "organization",
        result: "success",
        releaseId: decision.release_id ?? submission.revision_id,
        digest,
        justification: comment,
      });
      return decision;
    } catch (error) {
      await this.emitSkillFailure(
        user,
        skill,
        "skill_submission",
        submissionId,
        normalizedDecision === ReviewDecision.APPROVE ? "approve" : "reject",
        error,
        submission.revision_id,
      );
      if (mutationStarted) this.rethrowLifecycleError(error);
      throw error;
    }
  }

  async getSubmissionDecision(
    skillId: string,
    submissionId: string,
    user: UserContext,
  ): Promise<ReviewDecision> {
    const submission = await this.getSubmission(skillId, user, submissionId);
    if (
      submission.status === SkillSubmissionStatus.PENDING ||
      !submission.decided_at ||
      !submission.decided_by
    ) {
      throw new NotFoundException("Decision not found");
    }

    const approved = submission.status === SkillSubmissionStatus.APPROVED;
    const release = approved
      ? {
          release_id: submission.revision_id,
          version: submission.version,
          published_at: submission.decided_at,
        }
      : null;
    return {
      submission_id: submission.submission_id,
      skill_id: submission.skill_id,
      revision_id: submission.revision_id,
      submission,
      author_id: submission.author_id,
      decider_id: submission.decided_by,
      decided_at: submission.decided_at,
      decision: approved ? ReviewDecision.APPROVE : ReviewDecision.REJECT,
      result: approved ? "approved" : "rejected",
      comment: submission.decision_comment ?? submission.comment ?? "",
      release_id: release?.release_id ?? null,
      version: submission.version,
      published_at: release?.published_at ?? null,
      release,
    };
  }

  async reviewRevision(
    skillId: string,
    revisionId: string,
    user: UserContext,
    dto: ReviewRevisionDto,
  ) {
    this.requireLifecycle();
    const revision = await this.lifecycle!.getRevision(revisionId);
    if (!revision || revision.skill_id !== skillId)
      throw new NotFoundException("Revision not found");
    const skill = await this.getReadableOrNotFound(skillId, user);
    let submission: Awaited<
      ReturnType<SkillLifecycleRepository["getPendingSubmissionForRevision"]>
    >;
    try {
      this.assertMarketplaceReadOnly(skill);
      await this.assertGovernance(user, skill, SkillGovernanceAction.APPROVE);
      this.assertCurrentReleaseWritable(skill);
      submission = await this.lifecycle!.getPendingSubmissionForRevision(
        skillId,
        revisionId,
      );
      if (!submission) {
        throw new ConflictException(
          "Only an in_review submission can be decided",
        );
      }
    } catch (error) {
      await this.emitSkillFailure(
        user,
        skill,
        "skill_submission",
        revisionId,
        dto.decision === ReviewDecision.REJECT ? "reject" : "approve",
        error,
        revisionId,
      );
      throw error;
    }
    return this.decideSubmission(submission.submission_id, user, {
      decision:
        dto.decision === ReviewDecision.REJECT
          ? ReviewDecision.REJECT
          : ReviewDecision.APPROVE,
      comment: dto.reason ?? "",
      version: dto.version,
    });
  }

  async reopenRevision(skillId: string, revisionId: string, user: UserContext) {
    this.requireLifecycle();
    const revision = await this.lifecycle!.getRevision(revisionId);
    if (!revision || revision.skill_id !== skillId)
      throw new NotFoundException("Revision not found");
    const skill = await this.getReadableOrNotFound(skillId, user);
    let mutationStarted = false;
    try {
      this.assertMarketplaceReadOnly(skill);
      this.assertCanAccessMutation(skill, user);
      await this.assertGovernance(user, skill, SkillGovernanceAction.DRAFT);
      this.assertCurrentReleaseWritable(skill);
      mutationStarted = true;
      const reopened = await this.lifecycle!.reopenRevision(
        skillId,
        revisionId,
        user.userId,
      );
      await this.emitSkillAudit(user, {
        resourceType: "skill_revision",
        resourceId: reopened.id,
        action: "create",
        scope: skill.scope as "personal" | "team" | "organization",
        result: "success",
        releaseId: reopened.id,
        digest: await this.canonicalDigestForRevision(reopened.id),
      });
      return reopened;
    } catch (error) {
      await this.emitSkillFailure(
        user,
        skill,
        "skill_revision",
        revisionId,
        "create",
        error,
        revisionId,
      );
      if (mutationStarted) this.rethrowLifecycleError(error);
      throw error;
    }
  }

  async restoreRevision(
    skillId: string,
    revisionId: string,
    user: UserContext,
  ) {
    this.requireLifecycle();
    const skill = await this.getReadableOrNotFound(skillId, user);
    let mutationStarted = false;
    try {
      this.assertMarketplaceReadOnly(skill);
      this.assertCanAccessMutation(skill, user);
      await this.assertGovernance(user, skill, SkillGovernanceAction.EDIT);
      this.assertCurrentReleaseWritable(skill);
      mutationStarted = true;
      const restored = await this.lifecycle!.restoreRevision(
        skillId,
        revisionId,
        user.userId,
      );
      await this.emitSkillAudit(user, {
        resourceType: "skill_revision",
        resourceId: restored.id,
        action: "create",
        scope: skill.scope as "personal" | "team" | "organization",
        result: "success",
        releaseId: restored.id,
        digest: await this.canonicalDigestForRevision(restored.id),
      });
      const hydrated = await this.repository.get(skillId);
      if (!hydrated) throw new NotFoundException("Skill not found");
      return this.projectSkillDetail(hydrated, user);
    } catch (error) {
      await this.emitSkillFailure(
        user,
        skill,
        "skill_revision",
        revisionId,
        "create",
        error,
        revisionId,
      );
      if (mutationStarted) this.rethrowLifecycleError(error);
      throw error;
    }
  }

  async update(id: string, user: UserContext, dto: UpdateSkillDto) {
    this.assertWritableOrigin(dto.origin_kind);
    const skill = await this.getReadableOrNotFound(id, user);

    this.assertMarketplaceReadOnly(skill);
    if (dto.is_active !== undefined) {
      throw new BadRequestException(
        "Use archive or revoke with a mandatory reason; lifecycle cannot be toggled by content updates",
      );
    }
    this.assertCanAccessMutation(skill, user);
    await this.assertGovernance(user, skill, SkillGovernanceAction.EDIT);
    this.assertCurrentReleaseWritable(skill);

    const artifactFieldsChanged = [
      dto.content,
      dto.name,
      dto.description,
      dto.category,
      dto.source_type,
      dto.source_repo,
      dto.source_path,
      dto.source_commit,
      dto.source_url,
      dto.supported_agents,
      dto.origin_kind,
      dto.source_branch,
    ].some((value) => value !== undefined);
    if (
      this.lifecycle &&
      artifactFieldsChanged &&
      (await this.lifecycle.hasLifecycleArtifacts(id))
    ) {
      try {
        await this.lifecycle.updateSkillWithDraft(id, user.userId, dto);
        const draft = await this.latestRevisionAudit(id);
        await this.emitSkillAudit(user, {
          resourceType: "skill_revision",
          resourceId: draft.revisionId ?? id,
          action: "update",
          scope: skill.scope as "personal" | "team" | "organization",
          result: "success",
          releaseId: draft.revisionId,
          digest: draft.digest,
        });
      } catch (error) {
        await this.emitSkillAudit(user, {
          resourceType: "skill",
          resourceId: id,
          action: "update",
          scope: skill.scope as "personal" | "team" | "organization",
          result: "failure",
          reason: safeAuditDiagnostic(error, "SKILL_DRAFT_UPDATE_FAILED"),
        });
        this.rethrowLifecycleError(error);
      }
      const hydrated = await this.repository.get(id);
      if (!hydrated) throw new NotFoundException("Skill not found");
      return this.projectSkillDetail(hydrated, user);
    }

    const updated = await this.repository.update(id, dto);
    await this.emitSkillAudit(user, {
      resourceType: "skill",
      resourceId: id,
      action: "update",
      scope: skill.scope as "personal" | "team" | "organization",
      result: "success",
      releaseId: skill.approved_revision_id ?? undefined,
    });
    return this.projectSkillDetail(updated, user);
  }

  async delete(id: string, user: UserContext) {
    const skill = await this.getReadableOrNotFound(id, user);

    this.assertMarketplaceReadOnly(skill);
    this.assertCanAccessMutation(skill, user);
    await this.assertGovernance(user, skill, SkillGovernanceAction.DELETE);
    this.assertCurrentReleaseWritable(skill);
    return this.repository.discardDraft(id);
  }

  async trash(id: string, user: UserContext) {
    const skill = await this.getReadableOrNotFound(id, user);
    this.assertMarketplaceReadOnly(skill);
    this.assertCanAccessMutation(skill, user);
    await this.assertGovernance(user, skill, SkillGovernanceAction.TRASH);
    return this.repository.trashLibraryItem(id, user.userId, {
      tenantId: user.tenantId,
      scope: skill.scope as "personal" | "team" | "organization",
      ownerId: ownerForSkill(skill).id ?? undefined,
      ...(skill.scope === SkillScope.team && skill.team_id
        ? { teamId: skill.team_id }
        : {}),
      channel: user.channel,
      correlationId: user.correlationId,
      requestId: user.requestId,
    });
  }

  async fork(id: string, user: UserContext, dto: ForkSkillDto) {
    this.rejectMarketplaceScope(dto.scope);
    if (!dto.source_release_id?.trim()) {
      throw new BadRequestException("source_release_id is required");
    }
    if (dto.scope !== InternalSkillScope.PERSONAL) {
      throw new BadRequestException("Only personal forks are supported");
    }

    const skill = await this.getReadableOrNotFound(id, user);
    if (skill.scope === SkillScope.marketplace) {
      throw new ForbiddenException("Marketplace skills are not forkable");
    }
    // A fork must name the exact approved/current revision. This check runs
    // before namespace resolution or repository creation to avoid side effects
    // and to avoid treating the mutable Skill row as a release identity.
    const sourceRelease = skill.approved_revision;
    if (
      !skill.is_active ||
      skill.approved_revision_id !== dto.source_release_id ||
      sourceRelease?.id !== dto.source_release_id ||
      sourceRelease.status !== SkillRevisionStatus.approved
    ) {
      throw new ConflictException(
        "Source release must be the current approved release",
      );
    }

    const target = resolveSkillScopeTarget(this.scopeActor(user), dto);
    await this.assertCanCreateTarget(target, user);

    const created = await answerPlanBusy(() =>
      this.repository.fork(id, user.userId, target, dto, this.roomFor(user)),
    );
    if (created?.id) {
      const hydrated = await this.repository.get(created.id);
      return hydrated ? this.serializeHydratedSkill(hydrated) : created;
    }
    return created;
  }

  async rate(id: string, user: UserContext, rating: number) {
    if (rating < 1 || rating > 5) {
      throw new BadRequestException("Rating must be between 1 and 5");
    }
    const skill = await this.getReadableOrNotFound(id, user);
    this.assertMarketplaceReadOnly(skill);
    this.assertCanAccessMutation(skill, user);
    return this.repository.rateSkill(id, user.userId, rating);
  }

  async getUserRating(id: string, user: UserContext) {
    const skill = await this.getReadableOrNotFound(id, user);
    this.assertMarketplaceReadOnly(skill);
    const skillRating = await this.repository.getUserRating(id, user.userId);
    return { rating: skillRating?.rating ?? null };
  }

  async export(
    id: string,
    format: ExportFormat,
    user: UserContext,
  ): Promise<string> {
    const skill = await this.getOfficialSkill(id, user);
    return this.formatForExport(
      skill.name,
      skill.description,
      skill.content,
      format,
    );
  }

  async exportMerged(
    user: UserContext,
    format: ExportFormat,
    officialOnly = true,
  ): Promise<string> {
    const page = await this.list(user, {
      limit: 100,
      offset: 0,
      includeContent: true,
      officialOnly,
    });

    const mergedContent = page.data
      .map((s: any) => `# ${s.name}\n\n${s.content}`)
      .join("\n\n---\n\n");

    return this.formatForExport(
      "Merged Skills",
      "Merged export",
      mergedContent,
      format,
    );
  }

  async listGithubFiles(url: string) {
    const { owner, repo, branch } = parseGithubRepoUrl(url);
    const defaultBranch = branch ?? (await getDefaultBranch(owner, repo));
    const tree = await fetchGithubTree(owner, repo, defaultBranch);
    const files = tree
      .filter((f) => f.type === "blob" && f.path.endsWith(".md"))
      .slice(0, 100)
      .map((f) => ({ path: f.path, name: nameFromPath(f.path) }));
    if (files.length === 0) {
      throw new BadRequestException("No .md files found in repository");
    }
    return { repo: `${owner}/${repo}`, branch: defaultBranch, files };
  }

  async importFromGithub(user: UserContext, dto: ImportSkillDto) {
    this.rejectMarketplaceScope(dto.scope);
    const scope = dto.scope ?? InternalSkillScope.PERSONAL;
    const target = resolveSkillScopeTarget(this.scopeActor(user), { scope });
    try {
      await this.assertCanCreateTarget(target, user);
    } catch (error) {
      await this.emitSkillAudit(user, {
        resourceType: "skill",
        resourceId: "github-import",
        action: "create",
        scope: target.scope,
        result: "failure",
        reason: safeAuditDiagnostic(error, "SKILL_IMPORT_AUTHORIZATION_FAILED"),
        ownerId: target.ownerId,
      });
      throw error;
    }

    if (!dto.paths || !dto.paths.length) {
      const error = new BadRequestException("No files selected for import");
      await this.emitSkillAudit(user, {
        resourceType: "skill",
        resourceId: "github-import",
        action: "create",
        scope: target.scope,
        result: "failure",
        reason: "SKILL_IMPORT_INPUT_INVALID",
        ownerId: target.ownerId,
      });
      throw error;
    }
    const paths = dto.paths.map(validateImportedPath);
    if (new Set(paths).size !== paths.length) {
      throw new BadRequestException("Import paths must be unique");
    }

    const { owner, repo, branch } = parseGithubRepoUrl(dto.url);
    let resolvedBranch: string;
    let inputs: CreateSkillDto[];
    try {
      resolvedBranch =
        dto.source_branch ?? branch ?? (await getDefaultBranch(owner, repo));
      inputs = await Promise.all(
        paths.map(async (path) => {
          const githubFile = await fetchGithubFile(
            owner,
            repo,
            path,
            resolvedBranch,
          );
          validateImportedContent(githubFile.content);
          const { name, description } = extractMetadata(
            githubFile.content,
            path,
          );
          const canonical_package = this.canonicalPackage(
            undefined,
            name,
            description,
            githubFile.content,
            {
              repository: `${owner}/${repo}`,
              path,
              ...(githubFile.commit ? { commit: githubFile.commit } : {}),
              ...(githubFile.author ? { author: githubFile.author } : {}),
              url: githubFile.url,
            },
          );
          return {
            name,
            description: description ?? undefined,
            content: this.canonicalRootContent(canonical_package),
            canonical_package,
            scope,
            category: SkillCategoryEnum.OTHER,
            source_type: SkillSourceType.GITHUB,
            origin_kind: SkillOriginKind.GITHUB,
            source_repo: `${owner}/${repo}`,
            source_path: path,
            source_branch: resolvedBranch,
            source_commit: githubFile.commit ?? undefined,
            source_url: githubFile.url,
          };
        }),
      );
    } catch (error) {
      await this.emitSkillAudit(user, {
        resourceType: "skill",
        resourceId: `github-import:${owner}/${repo}`,
        action: "create",
        scope: target.scope as "personal" | "team" | "organization",
        result: "failure",
        reason: safeAuditDiagnostic(error, "SKILL_GITHUB_IMPORT_FAILED"),
      });
      throw error;
    }

    let created: HydratableSkill[];
    try {
      created = await this.storeImported(user, target, inputs);
    } catch (error) {
      await this.emitSkillAudit(user, {
        resourceType: "skill",
        resourceId: `github-import:${owner}/${repo}`,
        action: "create",
        scope: target.scope as "personal" | "team" | "organization",
        result: "failure",
        reason: safeAuditDiagnostic(error, "SKILL_GITHUB_IMPORT_FAILED"),
      });
      throw error;
    }
    await this.auditImportedSkills(user, target.scope, created);
    return this.hydrateImportedSkills(created);
  }

  async importFromFile(user: UserContext, dto: ImportFileSkillsDto) {
    if (!dto.files?.length) {
      const error = new BadRequestException("No files selected for import");
      await this.emitSkillAudit(user, {
        resourceType: "skill",
        resourceId: "file-import",
        action: "create",
        scope: "personal",
        result: "failure",
        reason: "SKILL_IMPORT_INPUT_INVALID",
        ownerId: user.userId,
      });
      throw error;
    }
    const target = resolveSkillScopeTarget(this.scopeActor(user), {
      scope: InternalSkillScope.PERSONAL,
    });
    try {
      await this.assertCanCreateTarget(target, user);
    } catch (error) {
      await this.emitSkillAudit(user, {
        resourceType: "skill",
        resourceId: "file-import",
        action: "create",
        scope: target.scope,
        result: "failure",
        reason: safeAuditDiagnostic(error, "SKILL_IMPORT_AUTHORIZATION_FAILED"),
        ownerId: target.ownerId,
      });
      throw error;
    }
    let inputs: CreateSkillDto[];
    try {
      inputs = dto.files.map((file) => {
        const path = validateImportedPath(file.path);
        validateImportedContent(file.content);
        const metadata = extractMetadata(file.content, path);
        const name = file.name?.trim() || metadata.name;
        const description =
          file.description?.trim() || metadata.description || undefined;
        const canonical_package = this.canonicalPackage(
          file.canonical_package,
          name,
          description,
          file.content,
        );
        return {
          name,
          description,
          content: this.canonicalRootContent(canonical_package),
          scope: InternalSkillScope.PERSONAL,
          category: file.category ?? SkillCategoryEnum.OTHER,
          supported_agents: file.supported_agents ?? [],
          source_type: SkillSourceType.CUSTOM,
          origin_kind: SkillOriginKind.LOCAL_FILE,
          source_path: path,
          source_url: `file://${path}`,
          canonical_package,
        };
      });
    } catch (error) {
      await this.emitSkillAudit(user, {
        resourceType: "skill",
        resourceId: "file-import",
        action: "create",
        scope: target.scope as "personal" | "team" | "organization",
        result: "failure",
        reason: safeAuditDiagnostic(error, "SKILL_FILE_IMPORT_FAILED"),
      });
      throw error;
    }

    let created: HydratableSkill[];
    try {
      created = await this.storeImported(user, target, inputs);
    } catch (error) {
      await this.emitSkillAudit(user, {
        resourceType: "skill",
        resourceId: "file-import",
        action: "create",
        scope: target.scope as "personal" | "team" | "organization",
        result: "failure",
        reason: safeAuditDiagnostic(error, "SKILL_FILE_IMPORT_FAILED"),
      });
      throw error;
    }
    await this.auditImportedSkills(user, target.scope, created);
    return this.hydrateImportedSkills(created);
  }

  /** Stores the whole import or nothing (ALY-342 BR-06). */
  private storeImported(
    user: UserContext,
    target: SkillScopeTarget,
    inputs: CreateSkillDto[],
  ): Promise<HydratableSkill[]> {
    const room = this.roomFor(user);
    return answerPlanBusy(async () =>
      inputs.length === 1
        ? [await this.repository.create(user.userId, target, inputs[0], room)]
        : await this.repository.createMany(user.userId, target, inputs, room),
    );
  }

  private async auditImportedSkills(
    user: UserContext,
    scope: "personal" | "team" | "organization",
    created: HydratableSkill[],
  ) {
    for (const skill of created.filter(Boolean)) {
      if (!skill.id) continue;
      const draft = await this.latestRevisionAudit(skill.id);
      await this.emitSkillAudit(user, {
        resourceType: "skill",
        resourceId: skill.id,
        action: "create",
        scope,
        result: "success",
        releaseId: draft.revisionId,
        digest: draft.digest,
      });
    }
  }

  private async hydrateImportedSkills(created: HydratableSkill[]) {
    return Promise.all(
      created.filter(Boolean).map(async (skill) => {
        if (!skill.id) return skill;
        const hydrated = await this.repository.get(skill.id);
        return hydrated ? this.withLifecycle(hydrated) : skill;
      }),
    );
  }

  private formatForExport(
    name: string,
    description: string | null,
    content: string,
    format: ExportFormat,
  ): string {
    switch (format) {
      case "cursor":
        return `---\ndescription: ${description ?? ""}\nalwaysApply: true\n---\n\n${content}`;
      case "claude":
        return `# CLAUDE.md\n\n${content}`;
      case "copilot":
        return `# GitHub Copilot Instructions\n\n${content}`;
      case "windsurf":
        return `# Windsurf Rules\n\n${content}`;
      case "opencode":
        return `# AGENTS.md\n\n${content}`;
      case "cline":
        return `# Cline Rules\n\n${content}`;
      case "roo":
        return `# Roo Code Rules\n\n${content}`;
      case "skill_md":
        return `---\nname: ${name}\ndescription: ${description ?? ""}\n---\n\n${content}`;
      case "amp":
        return `# Amp Instructions\n\n${content}`;
      case "goose":
        return `# Goose Instructions\n\n${content}`;
      case "kiro":
        return `# Kiro Instructions\n\n${content}`;
      case "codex":
        return `# Codex Instructions\n\n${content}`;
      case "droid":
        return `# Droid Instructions\n\n${content}`;
      case "gemini":
        return `# Gemini Instructions\n\n${content}`;
      case "kilo":
        return `# Kilo Instructions\n\n${content}`;
      case "trae":
        return `# Trae Instructions\n\n${content}`;
      case "vscode":
        return `# Vscode Instructions\n\n${content}`;
      case "antigravity":
        return `# Antigravity Instructions\n\n${content}`;
      default:
        return content;
    }
  }

  async resolveSkill(user: UserContext, slug: string) {
    const candidates = await this.repository.findCandidates(
      slug,
      user.userId,
      user.tenantId,
      this.authorizedTeamIds(user),
    );
    const lifecycleFinder = (
      this.repository as unknown as {
        findLifecycleCandidates?: (
          slug: string,
          userId: string,
          tenantId: string | null,
          teamIds: string[],
        ) => ReturnType<SkillsRepository["findCandidates"]>;
      }
    ).findLifecycleCandidates;
    const lifecycleCandidates = lifecycleFinder
      ? await lifecycleFinder.call(
          this.repository,
          slug,
          user.userId,
          user.tenantId,
          this.authorizedTeamIds(user),
        )
      : candidates;
    const internalCandidates = candidates.filter(
      (candidate: any) => candidate.scope !== SkillScope.marketplace,
    );
    const teamCandidates = internalCandidates.filter(
      (candidate: any) => candidate.scope === SkillScope.team,
    );
    const organizationCandidates = internalCandidates.filter(
      (candidate: any) => candidate.scope === SkillScope.organization,
    );
    const personalCandidates = internalCandidates.filter(
      (candidate: any) => candidate.scope === SkillScope.personal,
    );

    const activeTeamId = this.activeTeamId(user);
    const selectedTeamCandidates = activeTeamId
      ? teamCandidates.filter(
          (candidate: any) => candidate.team_id === activeTeamId,
        )
      : [];
    const duplicateSelectedTeam = selectedTeamCandidates.length > 1;

    const blockedAt = async (candidate: any): Promise<void> => {
      const revisionState = candidate?.approved_revision?.status;
      if (
        revisionState === SkillLifecycleStatus.REVOKED ||
        revisionState === SkillLifecycleStatus.DEPRECATED
      ) {
        throw new SkillRevisionBlockedError(
          candidate.approved_revision as {
            id: string;
            status: "deprecated" | "revoked";
            deprecation_reason?: string | null;
            revocation_reason?: string | null;
          },
        );
      }
      if (candidate?.is_active !== false) return;
      const transition = await this.repository.getLifecycleTransition(
        candidate.id,
      );
      if (transition?.state === SkillLifecycleState.REVOKED)
        throw new SkillBlockedError(transition);
    };
    const lifecycleTeamCandidates = lifecycleCandidates.filter(
      (candidate: any) =>
        candidate.scope === SkillScope.team &&
        candidate.team_id === activeTeamId,
    );
    const lifecycleOrganizationCandidates = lifecycleCandidates.filter(
      (candidate: any) => candidate.scope === SkillScope.organization,
    );
    const lifecyclePersonalCandidates = lifecycleCandidates.filter(
      (candidate: any) => candidate.scope === SkillScope.personal,
    );
    if (lifecycleTeamCandidates.length === 1) {
      await blockedAt(lifecycleTeamCandidates[0]);
    } else if (
      lifecycleTeamCandidates.length === 0 &&
      lifecycleOrganizationCandidates.length === 1
    ) {
      await blockedAt(lifecycleOrganizationCandidates[0]);
    } else if (
      lifecycleTeamCandidates.length === 0 &&
      lifecycleOrganizationCandidates.length === 0 &&
      lifecyclePersonalCandidates.length === 1
    ) {
      await blockedAt(lifecyclePersonalCandidates[0]);
    }

    let selected: any | undefined;
    let conflict = duplicateSelectedTeam;
    if (!conflict) {
      if (selectedTeamCandidates.length === 1) {
        selected = selectedTeamCandidates[0];
      } else if (teamCandidates.length > 0) {
        conflict = true;
      } else if (organizationCandidates.length === 1) {
        selected = organizationCandidates[0];
      } else if (organizationCandidates.length > 1) {
        conflict = true;
      } else if (personalCandidates.length === 1) {
        selected = personalCandidates[0];
      } else if (personalCandidates.length > 1) {
        conflict = true;
      }
    }

    const rule = selected
      ? selected.scope === SkillScope.team
        ? "team > organization > personal"
        : selected.scope === SkillScope.organization
          ? "organization > personal"
          : "personal"
      : "team > organization > personal";

    return {
      selected: selected ? this.serializeSkill(selected, true) : null,
      candidates: internalCandidates.map((candidate: any) =>
        this.serializeSkill(candidate, true),
      ),
      scope: selected?.scope ?? null,
      owner: selected ? ownerForSkill(selected) : null,
      rule,
      reason: selected
        ? `Selected ${selected.scope} skill by canonical precedence`
        : conflict
          ? "Multiple candidates require an explicit team or choice"
          : "No authorized skill candidate found",
      conflict,
    };
  }

  /**
   * Server-derived presentation capabilities. Every boolean mirrors an API
   * authorization/lifecycle boundary; mutation endpoints still re-evaluate it.
   */
  private async withCapabilities(
    serialized: SkillReadRecord & Record<string, unknown>,
    skill: SkillReadRecord,
    user: UserContext,
  ): Promise<SkillDetailProjection> {
    const latestStatus = skill.revisions?.[0]?.status;
    const approvedStatus = skill.approved_revision?.status;
    const approvedCurrent = Boolean(
      skill.approved_revision_id &&
        skill.approved_revision?.id === skill.approved_revision_id &&
        approvedStatus === SkillLifecycleStatus.APPROVED,
    );
    const writableCurrent =
      approvedStatus !== SkillLifecycleStatus.DEPRECATED &&
      approvedStatus !== SkillLifecycleStatus.REVOKED;
    const actionResults = new Map<
      SkillGovernanceAction,
      Promise<boolean>
    >();
    const canAction = (
      action: SkillGovernanceAction,
      lifecycleAllowed = true,
    ): Promise<boolean> => {
      if (!lifecycleAllowed) return Promise.resolve(false);
      const cached = actionResults.get(action);
      if (cached) return cached;
      const result = (async () => {
        try {
          this.assertMarketplaceReadOnly(skill);
          this.assertCanAccessMutation(skill, user);
          await this.assertGovernance(user, skill, action);
          return true;
        } catch {
          return false;
        }
      })();
      actionResults.set(action, result);
      return result;
    };

    const edit = await canAction(
      SkillGovernanceAction.EDIT,
      writableCurrent,
    );
    const canDiscard =
      (await canAction(SkillGovernanceAction.DELETE, writableCurrent)) &&
      typeof this.repository.canDiscardDraft === "function" &&
      (await this.repository.canDiscardDraft(skill.id));
    const canTrash = await canAction(SkillGovernanceAction.TRASH);
    const deprecateRelease = await canAction(
      SkillGovernanceAction.ARCHIVE,
      approvedCurrent,
    );
    const revokeRelease = await canAction(
      SkillGovernanceAction.REVOKE,
      approvedCurrent,
    );
    const approvedArtifact =
      skill.approved_revision && "artifact" in skill.approved_revision
        ? (skill.approved_revision.artifact as
            | SkillApprovedRevisionArtifact
            | null
            | undefined)
        : undefined;
    const validationResult = approvedArtifact?.validation_result;
    const validApprovedArtifact = Boolean(
      approvedCurrent &&
        approvedArtifact?.package_digest &&
        validationResult &&
        typeof validationResult === "object" &&
        "valid" in validationResult &&
        validationResult.valid === true,
    );
    const capabilities: SkillCapabilities = {
      edit,
      delete: canDiscard,
      trash: canTrash,
      toggle: deprecateRelease,
      fork: approvedCurrent,
      decide: await canAction(
        SkillGovernanceAction.APPROVE,
        latestStatus === SkillLifecycleStatus.IN_REVIEW,
      ),
      manageGrants:
        skill.scope === SkillScope.personal
          ? false
          : await this.canManageMaintainers(skill, user),
      readLifecycleHistory: await this.canReadLifecycleHistory(skill, user),
      createRelease:
        Boolean(this.lifecycle) &&
        await canAction(SkillGovernanceAction.DRAFT, writableCurrent),
      publishRelease: await canAction(
        SkillGovernanceAction.PUBLISH,
        Boolean(
          this.lifecycle &&
            writableCurrent &&
            latestStatus === SkillLifecycleStatus.DRAFT,
        ),
      ),
      deprecateRelease,
      revokeRelease,
      export: approvedCurrent,
      distribute: Boolean(
        this.lifecycle &&
        validApprovedArtifact &&
        await canAction(SkillGovernanceAction.DISTRIBUTE),
      ),
      // Same pure predicate as the request/update gate (AC-21, D-10).
      install: canInstallSkill(skill, skillViewerFromUser(user)),
      rollback: Boolean(
        this.lifecycle &&
          this.distributionRepository &&
          approvedCurrent &&
          revokeRelease,
      ),
    };
    return { ...serialized, capabilities };
  }

  private async projectSkillDetail(
    skill: SkillReadRecord,
    user: UserContext,
  ): Promise<SkillDetailProjection> {
    return this.withCapabilities(this.serializeHydratedSkill(skill), skill, user);
  }

  private serializeHydratedSkill(
    skill: SkillReadRecord,
    officialOnly = false,
  ): SkillReadRecord & Record<string, unknown> {
    if (Object.prototype.hasOwnProperty.call(skill, "maintainer_grants")) {
      return this.serializeSkill(skill, officialOnly);
    }
    return {
      ...this.withLifecycle(skill, officialOnly),
      owner: ownerForSkill(skill),
      maintainers: [],
    };
  }

  private serializeSkill(skill: any, officialOnly = false) {
    const maintainers = (
      skill.maintainer_grants ??
      skill.maintainerGrants ??
      []
    ).map((grant: any) => ({
      id: grant.user_id,
      grant_id: grant.id,
      name: grant.user?.name,
      email: grant.user?.email,
      granted_by: grant.granted_by,
      granted_at: grant.created_at,
    }));
    return {
      ...this.withLifecycle(skill, officialOnly),
      owner: ownerForSkill(skill),
      maintainers,
    };
  }

  /**
   * A copy names its source skill and release. When the team of the source is deleted only the source id is answered
   * (ALY-361 BR-04). The deletion date that the repository reads for this never leaves the service.
   */
  private withoutClosedSource(skill: any): any {
    if (!skill?.forked_from && !skill?.forked_from_revision) return skill;
    const { team, ...source } = skill.forked_from ?? {};
    const { skill: owner, ...release } = skill.forked_from_revision ?? {};
    if (team?.deleted_at || owner?.team?.deleted_at) {
      return { ...skill, forked_from: null, forked_from_revision: null, forked_from_revision_id: null };
    }
    return {
      ...skill,
      ...(skill.forked_from && { forked_from: source }),
      ...(skill.forked_from_revision && { forked_from_revision: release }),
    };
  }

  private withLifecycle(stored: any, officialOnly = false): any {
    const skill = this.withoutClosedSource(stored);
    // Marketplace is a legacy read-only surface. Preserve its stored payload
    // when no approved/current pointer exists; never manufacture lifecycle
    // metadata or select a draft revision for that compatibility path.
    const hasApprovedCurrent = Boolean(
      skill?.approved_revision_id &&
        skill.approved_revision?.id === skill.approved_revision_id &&
        skill.approved_revision.status === SkillRevisionStatus.approved,
    );
    if (skill?.scope === SkillScope.marketplace && !hasApprovedCurrent) {
      return skill;
    }
    if (!skill || (!skill.revisions && !skill.approved_revision)) return skill;
    const approvedRevision = skill.approved_revision ?? null;
    const latestRevision = skill.revisions?.[0] ?? null;
    const revision =
      (officialOnly ? approvedRevision : null) ??
      latestRevision ??
      approvedRevision;
    const origin = revision
      ? {
          type: revision.origin_kind,
          kind: revision.origin_kind,
          repository: revision.source_repo,
          path: revision.source_path,
          branch: revision.source_branch,
          commit: revision.source_commit,
          url: revision.source_url,
          importedAt: revision.imported_at,
          contentDigest: revision.content_digest,
        }
      : null;
    const isCurrent = Boolean(
      revision &&
        revision.id === skill.approved_revision_id &&
        revision.status === SkillRevisionStatus.approved,
    );
    return {
      ...skill,
      ...(revision
        ? {
            name: revision.name,
            description: revision.description,
            content: revision.content,
            ...(!officialOnly
              ? {
                  version: revision.version,
                  category: revision.category,
                  supported_agents: revision.supported_agents,
                  updated_at:
                    revision.updated_at ??
                    revision.created_at ??
                    skill.updated_at,
                }
              : {}),
          }
        : {}),
      lifecycle_status: revision?.status ?? "draft",
      lifecycle: {
        status: revision?.status ?? "draft",
        revisionId: revision?.id ?? null,
        approvedRevisionId: skill.approved_revision_id ?? null,
        isCurrent,
      },
      approved_status: approvedRevision?.status ?? null,
      approved_revision_id: skill.approved_revision_id ?? null,
      revision_id: revision?.id ?? null,
      // The approved/current revision is authoritative for official
      // compatibility; legacy Skill columns are only the fallback for rows
      // without lifecycle data.
      supportedAgents:
        revision?.supported_agents ?? skill.supported_agents ?? [],
      release: hasApprovedCurrent
        ? {
            ...buildCanonicalRelease({
              revisionId: approvedRevision.id,
              version: approvedRevision.version,
              canonicalHash: approvedRevision.artifact?.package_digest,
              origin: approvedRevision.artifact?.origin as
                | Record<string, unknown>
                | null
                | undefined,
              license: approvedRevision.artifact?.license,
              compatibility: approvedRevision.artifact?.compatibility as
                | Record<string, unknown>
                | null
                | undefined,
              container: ownerForSkill(skill),
            }),
            // Compatibility aliases preserve consumers while release_id remains canonical.
            id: approvedRevision.id,
            revisionId: approvedRevision.id,
            status: approvedRevision.status,
          }
        : null,
      is_current: isCurrent,
      revision: revision
        ? {
            ...revision,
            revision_id: revision.id,
            lifecycle_status: revision.status,
            origin,
            is_current: isCurrent,
          }
        : null,
      approved_revision: approvedRevision,
      // Kept as a compatibility field, but only true for the approved revision
      // actually returned by this response. Draft workspace rows are never official.
      is_official: isCurrent,
      origin,
      forkedFrom: skill.forked_from
        ? {
            id: skill.forked_from.id,
            name: skill.forked_from.name,
            owner: ownerForSkill(skill.forked_from),
          }
        : skill.forked_from_id
          ? { id: skill.forked_from_id }
          : null,
      sourceRelease: skill.forked_from_revision
        ? {
            id: skill.forked_from_revision.id,
            version: skill.forked_from_revision.version,
            contentDigest: skill.forked_from_revision.content_digest,
          }
        : null,
    };
  }

  private async getReadableSkillRecord(
    id: string,
    user: UserContext,
  ): Promise<SkillReadRecord> {
    const skill = await this.repository.get(id);
    if (!skill) throw new NotFoundException("Skill not found");
    this.rejectMarketplaceScope(skill.scope);
    if (!this.canView(skill, user)) {
      throw new NotFoundException("Skill not found");
    }
    if (skill.is_active === false) {
      const transition = await this.repository.getLifecycleTransition(id);
      if (transition) throw new SkillBlockedError(transition);
      throw new NotFoundException("Skill not found");
    }
    if (
      skill.approved_revision?.status === SkillLifecycleStatus.REVOKED ||
      skill.approved_revision?.status === SkillLifecycleStatus.DEPRECATED
    ) {
      throw new SkillRevisionBlockedError(
        skill.approved_revision as typeof skill.approved_revision & {
          status: "deprecated" | "revoked";
        },
      );
    }
    return skill;
  }

  private async getOfficialSkill(id: string, user: UserContext) {
    const skill = await this.getReadableSkillRecord(id, user);
    if (!this.canReadOfficialSkillRecord(skill, user)) {
      throw new NotFoundException("Skill not found");
    }
    return skill.approved_revision!;
  }

  private authorizedTeamIds(user: UserContext): string[] {
    // authorizedTeamIds is the server-authenticated read projection. Keep the
    // older teamIds field as a compatibility fallback for auth contexts that do
    // not expose the explicit projection yet; never let the active team alone
    // hide other authorized teams from library reads.
    if (user.authorizedTeamIds !== undefined) return user.authorizedTeamIds;
    if (user.teamIds !== undefined) return user.teamIds;
    return user.teamId ? [user.teamId] : [];
  }

  private activeTeamId(user: UserContext): string | null {
    if (user.activeTeamId !== undefined) return user.activeTeamId;
    if (!user.teamId) return null;
    return user.teamIds === undefined || user.teamIds.includes(user.teamId)
      ? user.teamId
      : null;
  }

  private scopeActor(user: UserContext) {
    return {
      ...user,
      activeTeamId: this.activeTeamId(user),
      authorizedTeamIds: user.authorizedTeamIds ?? this.authorizedTeamIds(user),
    };
  }

  private assertCanAccessMutation(skill: any, user: UserContext): void {
    if (skill.is_active === false) {
      throw new ConflictException("Inactive skills cannot be mutated");
    }
    if (skill.scope !== SkillScope.team) return;
    const activeTeamId = this.activeTeamId(user);
    if (!activeTeamId || activeTeamId !== skill.team_id) {
      throw new BadRequestException(
        "A selected team matching the skill is required for team writes",
      );
    }
  }

  async assertSkillReadable(id: string, user: UserContext): Promise<void> {
    await this.getReadableOrNotFound(id, user);
  }

  /**
   * Single read gate for "can this caller see the skill". A missing skill and
   * an unreadable one return the same 404 body (no id echo, one lookup), so a
   * leaked id cannot be probed for existence (ALY-223 BR-01, D-01). 403 is only
   * for rights checked after this gate passes.
   */
  async getReadableOrNotFound(id: string, user: UserContext) {
    const skill = await this.repository.get(id);
    if (!skill || !this.canView(skill, user)) {
      throw new NotFoundException("Skill not found");
    }
    return skill;
  }

  private async assertReleaseHistoryReadable(
    id: string,
    user: UserContext,
  ): Promise<void> {
    const skill = await this.repository.get(id);
    // History is an authorized resource read, not a lifecycle-management read.
    // A 404 for either condition prevents membership/scope existence disclosure.
    if (!skill || skill.is_active === false || !this.canView(skill, user)) {
      throw new NotFoundException("Skill not found");
    }
  }

  async assertSkillsReadable(ids: string[], user: UserContext): Promise<void> {
    const skills = await Promise.all(ids.map((id) => this.repository.get(id)));
    // All-or-nothing: any missing or unreadable id yields the same 404.
    if (skills.some((skill) => !skill || !this.canView(skill, user))) {
      throw new NotFoundException("Skill not found");
    }
  }

  /** Remove relations whose other endpoint would disclose an unreadable skill. */
  async filterReadableCorrelations(
    rows: SkillCorrelationResponseDto[],
    user: UserContext,
  ): Promise<SkillCorrelationResponseDto[]> {
    const ids = [
      ...new Set(rows.flatMap((row) => [row.skillAId, row.skillBId])),
    ];
    const skills = await Promise.all(ids.map((id) => this.repository.get(id)));
    const readable = new Map(
      ids.map((id, index) => [
        id,
        skills[index] && this.canView(skills[index], user),
      ]),
    );
    return rows.filter(
      (row) => readable.get(row.skillAId) && readable.get(row.skillBId),
    );
  }

  /** Correlation mutation is an explicit resource grant, not team membership. */
  async assertCorrelationAccess(
    ids: string[],
    user: UserContext,
  ): Promise<void> {
    const skills = await Promise.all(ids.map((id) => this.repository.get(id)));
    // View gate for every id first: any missing or unreadable id is the same 404.
    if (skills.some((skill) => !skill || !this.canView(skill, user))) {
      throw new NotFoundException("Skill not found");
    }
    for (const skill of skills) {
      if (!skill) throw new NotFoundException("Skill not found");
      this.assertMarketplaceReadOnly(skill);
      this.assertCanAccessMutation(skill, user);
      await this.assertGovernance(user, skill, SkillGovernanceAction.DELETE);
    }
  }

  private requireLifecycle(): void {
    if (!this.lifecycle) {
      throw new BadRequestException("Skill lifecycle is not available");
    }
  }

  private rethrowLifecycleError(error: unknown): never {
    if ((error as { code?: string })?.code === "P2002") {
      throw new ConflictException(
        "A skill revision with this version already exists; retry the request",
      );
    }
    const message =
      error instanceof Error
        ? error.message
        : "Skill lifecycle operation failed";
    if (/not found/i.test(message)) throw new NotFoundException(message);
    if (/permission|authorized/i.test(message))
      throw new ForbiddenException(message);
    if (
      /already|invalid|reason|required|only|in_review|decided|digest|approved/i.test(
        message,
      )
    ) {
      throw new ConflictException(message);
    }
    throw new BadRequestException(message);
  }

  private async canReview(skill: any, user: UserContext): Promise<boolean> {
    return this.canMaintainSkill(skill, user);
  }

  /** A deliberately blocked current release cannot be republished, drafted over, or deleted. */
  private assertCurrentReleaseWritable(skill: any): void {
    const status = skill.approved_revision?.status;
    if (
      status === SkillLifecycleStatus.DEPRECATED ||
      status === SkillLifecycleStatus.REVOKED
    ) {
      throw new ConflictException(
        "Deprecated or revoked SkillRevision releases are immutable",
      );
    }
  }

  private rejectMarketplaceScope(scope: unknown): void {
    if (scope === "marketplace") rejectMarketplace();
  }

  private assertMarketplaceReadOnly(skill: any): void {
    this.rejectMarketplaceScope(skill.scope);
  }

  private assertWritableOrigin(origin: SkillOriginKind | undefined): void {
    if (origin === SkillOriginKind.LEGACY_MARKETPLACE) {
      throw new BadRequestException(
        "Legacy marketplace provenance is read-only",
      );
    }
  }

  private async canMutateCorrelation(
    skill: SkillAuthorizationRecord,
    user: UserContext,
  ): Promise<boolean> {
    return this.canManageDestructiveSharedResource(skill, user);
  }

  private async canReadSubmission(
    skill: SkillReadRecord,
    submission: SkillSubmissionView,
    user: UserContext,
  ): Promise<boolean> {
    if (
      (skill.scope !== SkillScope.team &&
        skill.scope !== SkillScope.organization) ||
      skill.tenant_id !== user.tenantId
    ) {
      return false;
    }
    if (
      skill.scope === SkillScope.team &&
      this.activeTeamId(user) !== skill.team_id
    ) {
      return false;
    }
    if (submission.submitter_id === user.userId) return true;
    return this.canMaintainSkill(skill, user);
  }

  private canView(skill: any, user: UserContext): boolean {
    // Every read surface funnels through this API-owned retirement boundary.
    // It must run before a caller can receive skill, release, grant, relation,
    // memory-link, or rating data from a historical public row.
    this.rejectMarketplaceScope(skill.scope);

    if (skill.scope === SkillScope.personal) {
      return skill.author_id === user.userId;
    }

    if (skill.scope === SkillScope.organization) {
      return user.tenantId === skill.tenant_id;
    }

    if (skill.scope === SkillScope.team) {
      return (
        user.tenantId === skill.tenant_id &&
        this.authorizedTeamIds(user).includes(skill.team_id)
      );
    }

    return false;
  }

  private canReadWorkspaceSkillRecord(
    skill: SkillReadRecord,
    user: UserContext,
  ): boolean {
    return skill.is_active !== false && this.canView(skill, user);
  }

  private canReadOfficialSkillRecord(
    skill: SkillReadRecord,
    user: UserContext,
  ): boolean {
    if (!this.canReadWorkspaceSkillRecord(skill, user)) return false;
    return Boolean(
      skill.approved_revision_id &&
        skill.approved_revision?.id === skill.approved_revision_id &&
        skill.approved_revision.status === SkillRevisionStatus.approved,
    );
  }

  /** The exact check of the skill limit, for the transaction that stores the skills (ALY-342 BR-12). */
  private roomFor(user: UserContext): SkillRoomCheck {
    const { tenantId } = user;
    if (!tenantId) throw organizationRequired();
    return async (tx, increment) => {
      if (!this.planLimits) throw new Error("PlanLimitsService is required to create a skill");
      await this.planLimits.assertRoom(tx, { tenantId, feature: PLAN_FEATURES.MAX_SKILLS, increment });
    };
  }

  /**
   * Create authority is scoped to the selected persisted container. Its owner,
   * skills:insert, or skills:manage may create; membership and client-projected
   * permission arrays never authorize a write.
   */
  private async assertCanCreateTarget(
    target: {
      scope: SkillScope;
      tenantId: string | null;
      teamId: string | null;
    },
    user: UserContext,
  ): Promise<void> {
    if (!user.tenantId) throw organizationRequired();
    await this.assertGovernance(
      user,
      {
        scope: target.scope,
        tenant_id: target.tenantId,
        team_id: target.teamId,
        // The caller becomes author only after the container create policy passes.
        author_id: user.userId,
      },
      SkillGovernanceAction.CREATE,
    );
  }

  private async assertGovernance(
    user: UserContext,
    resource: SkillGovernanceResource,
    action: SkillGovernanceAction,
  ): Promise<void> {
    if (this.governance && typeof this.governance.assert === "function") {
      await this.governance.assert(user, resource, action);
      return;
    }
    // Legacy unit seams may only expose the prior lifecycle/decision adapters.
    // Production injects the evaluator; fallback still evaluates centrally.
    if (
      this.governance &&
      action === SkillGovernanceAction.APPROVE &&
      typeof this.governance.assertCanDecide === "function"
    ) {
      await this.governance.assertCanDecide(resource, user);
      return;
    }
    if (
      this.governance &&
      (action === SkillGovernanceAction.ARCHIVE ||
        action === SkillGovernanceAction.REVOKE) &&
      typeof this.governance.assertCanManageLifecycle === "function"
    ) {
      await this.governance.assertCanManageLifecycle(resource, user);
      return;
    }
    await new GovernanceAuthorizationService(
      this.repository,
      this.permissions,
    ).assert(user, resource, action);
  }

  private async canMaintainSkill(
    skill: SkillAuthorizationRecord,
    user: UserContext,
  ): Promise<boolean> {
    if (skill.scope === SkillScope.personal) {
      return skill.author_id === user.userId;
    }
    if (
      skill.scope === SkillScope.marketplace ||
      skill.tenant_id !== user.tenantId
    ) {
      return false;
    }
    if (
      skill.scope === SkillScope.team &&
      this.activeTeamId(user) !== skill.team_id
    ) {
      return false;
    }
    if (
      await this.repository.isSkillContainerOwner(
        skill,
        user.userId,
        user.tenantId,
        this.activeTeamId(user),
      )
    ) {
      return true;
    }
    return this.hasActiveEditorGrant(skill, user.userId);
  }

  /** Owner/admin history reads may span authorized teams; writes remain selected-team only. */
  private async canReadLifecycleHistory(
    skill: SkillAuthorizationRecord,
    user: UserContext,
  ): Promise<boolean> {
    if (
      skill.scope === SkillScope.personal ||
      skill.scope === SkillScope.marketplace ||
      skill.tenant_id !== user.tenantId
    )
      return false;
    if (
      skill.scope === SkillScope.team &&
      (!skill.team_id || !this.authorizedTeamIds(user).includes(skill.team_id))
    )
      return false;
    if (await this.isSkillAdmin(user)) return true;
    if (
      await this.repository.isSkillContainerOwner(
        skill,
        user.userId,
        user.tenantId,
        skill.team_id ?? null,
      )
    )
      return true;
    return this.hasActiveEditorGrant(skill, user.userId);
  }

  /** /maintainers is a compatibility route for grants of the editor capability. */
  private async canManageMaintainers(
    skill: SkillAuthorizationRecord,
    user: UserContext,
  ): Promise<boolean> {
    if (
      skill.scope === SkillScope.personal ||
      skill.scope === SkillScope.marketplace ||
      skill.tenant_id !== user.tenantId
    ) {
      return false;
    }
    if (
      skill.scope === SkillScope.team &&
      this.activeTeamId(user) !== skill.team_id
    ) {
      return false;
    }
    return this.isSkillAdmin(user);
  }

  private async hasActiveEditorGrant(
    skill: SkillAuthorizationRecord,
    userId: string,
  ): Promise<boolean> {
    if (
      skill.id &&
      typeof this.repository.findActiveEditorGrant === "function"
    ) {
      return Boolean(
        await this.repository.findActiveEditorGrant(skill.id, userId),
      );
    }
    // Compatibility fallback for unit seams and already-hydrated read models.
    return (skill.maintainer_grants ?? skill.maintainerGrants ?? []).some(
      (grant) => grant.user_id === userId && grant.revoked_at == null,
    );
  }

  /** Editors are draft-only; hard delete and correlations require owner/manage. */
  private async canManageDestructiveSharedResource(
    skill: SkillAuthorizationRecord,
    user: UserContext,
  ): Promise<boolean> {
    if (skill.scope === SkillScope.personal)
      return skill.author_id === user.userId;
    if (
      skill.scope === SkillScope.marketplace ||
      skill.tenant_id !== user.tenantId
    )
      return false;
    if (
      skill.scope === SkillScope.team &&
      this.activeTeamId(user) !== skill.team_id
    )
      return false;
    return (
      (await this.isSkillAdmin(user)) ||
      (await this.repository.isSkillContainerOwner(
        skill,
        user.userId,
        user.tenantId,
        this.activeTeamId(user),
      ))
    );
  }

  private async emitSkillFailure(
    user: UserContext,
    skill: SkillAuthorizationRecord,
    resourceType: SkillAuditEvent["resourceType"],
    resourceId: string,
    action: SkillAuditEvent["action"],
    error: unknown,
    releaseId?: string,
  ): Promise<void> {
    // Authorization failures are intentionally non-disclosing. Other target-
    // known failures are attributed to the target container, never the actor.
    if (
      error instanceof ForbiddenException ||
      (skill.scope === "personal" && skill.author_id !== user.userId)
    )
      return;
    await this.emitSkillAudit(user, {
      resourceType,
      resourceId,
      action,
      scope: skill.scope as "personal" | "team" | "organization",
      result: "failure",
      ownerId: ownerForSkill(skill).id ?? undefined,
      releaseId,
      reason: safeAuditDiagnostic(error, "SKILL_OPERATION_FAILED"),
    });
  }

  private async emitSkillAudit(
    user: UserContext,
    input: Omit<
      SkillAuditEvent,
      | "actorId"
      | "timestamp"
      | "channel"
      | "correlationId"
      | "requestId"
      | "tenantId"
      | "scope"
    > & { scope: SkillAuditEvent["scope"] },
  ): Promise<void> {
    if (!this.auditService) return;
    const correlationId = user.correlationId ?? `api:skill:${input.resourceId}`;
    const requestId = user.requestId ?? correlationId;
    try {
      await this.auditService.recordSkillAuditEvent({
        ...input,
        actorId: user.userId,
        timestamp: new Date().toISOString(),
        channel: user.channel ?? "api",
        correlationId,
        requestId,
        tenantId: user.tenantId ?? undefined,
        ownerId:
          input.ownerId ??
          (input.scope === "personal"
            ? user.userId
            : input.scope === "team"
              ? (user.activeTeamId ?? user.teamId ?? undefined)
              : (user.tenantId ?? undefined)),
        ...(input.scope === "team" && (user.activeTeamId ?? user.teamId)
          ? { teamId: user.activeTeamId ?? user.teamId ?? undefined }
          : {}),
      });
    } catch {
      // Audit is diagnostic/best-effort. Never replace a successful result or
      // convert an API authorization/integrity block into success.
    }
  }

  private async canonicalDigestForRevision(
    revisionId: string | undefined,
  ): Promise<string | undefined> {
    if (!revisionId || !this.lifecycle) return undefined;
    try {
      const artifact = await this.lifecycle.getCanonicalArtifact(revisionId);
      return artifact?.package_digest;
    } catch {
      return undefined;
    }
  }

  private async latestRevisionAudit(
    skillId: string,
  ): Promise<{ revisionId?: string; digest?: string }> {
    if (!this.lifecycle) return {};
    const lifecycleWithHistory = this.lifecycle as SkillLifecycleRepository & {
      listRevisions?: (
        id: string,
      ) => Promise<readonly Record<string, unknown>[]>;
    };
    if (typeof lifecycleWithHistory.listRevisions !== "function") return {};
    try {
      const revisions = await lifecycleWithHistory.listRevisions(skillId);
      const latest = revisions[0];
      const revisionId =
        typeof latest?.release_id === "string"
          ? latest.release_id
          : typeof latest?.revision_id === "string"
            ? latest.revision_id
            : undefined;
      return {
        revisionId,
        digest: await this.canonicalDigestForRevision(revisionId),
      };
    } catch {
      return {};
    }
  }

  async getSkillAuditContext(skillId: string) {
    const skill = await this.repository.get(skillId);
    if (!skill || !["personal", "team", "organization"].includes(skill.scope))
      return null;
    const ownerId =
      skill.scope === "personal"
        ? skill.author_id
        : skill.scope === "team"
          ? skill.team_id
          : skill.tenant_id;
    return {
      scope: skill.scope as "personal" | "team" | "organization",
      ownerId: ownerId ?? undefined,
      tenantId: skill.tenant_id,
      teamId: skill.team_id,
    };
  }

  /** Resolve a manual audit target through the API-owned Skill containers. */
  async resolveSkillAuditTarget(
    resourceType: string,
    resourceId: string | undefined,
    actor: {
      userId: string;
      tenantId?: string | null;
      teamId?: string | null;
      teamIds?: string[];
    },
  ) {
    if (!resourceId?.trim()) return null;
    try {
      let skillId = resourceId;
      let releaseId: string | undefined;
      let digest: string | undefined;
      if (resourceType === "skill_revision") {
        const revision = this.lifecycle
          ? await this.lifecycle.getRevision(resourceId)
          : null;
        skillId = revision?.skill_id ?? "";
        releaseId = revision?.id;
        digest = await this.canonicalDigestForRevision(releaseId);
      } else if (resourceType === "skill_submission") {
        const submission = this.lifecycle
          ? await this.lifecycle.getSubmissionById(resourceId)
          : null;
        skillId = submission?.skill_id ?? "";
        releaseId = submission?.revision_id;
        digest = await this.canonicalDigestForRevision(releaseId);
      } else if (resourceType === "skill_distribution") {
        const distribution = this.distributionRepository
          ? await this.distributionRepository.findById(resourceId)
          : null;
        skillId = distribution?.skill_id ?? "";
        releaseId = distribution?.release_id;
        digest = distribution?.expected_hash;
      } else if (resourceType !== "skill") {
        return null;
      }
      const skill = skillId ? await this.repository.get(skillId) : null;
      if (!skill || !["personal", "team", "organization"].includes(skill.scope))
        return null;
      if (resourceType === "skill") {
        releaseId = skill.approved_revision_id ?? undefined;
        digest = await this.canonicalDigestForRevision(releaseId);
      }
      if (skill.scope === "personal" && skill.author_id !== actor.userId)
        return null;
      if (skill.tenant_id && skill.tenant_id !== (actor.tenantId ?? null))
        return null;
      if (skill.scope === "team") {
        const authorizedTeams =
          actor.teamIds ?? (actor.teamId ? [actor.teamId] : []);
        if (
          !actor.teamId ||
          actor.teamId !== skill.team_id ||
          !authorizedTeams.includes(skill.team_id)
        )
          return null;
      }
      const owner = ownerForSkill(skill);
      return {
        scope: skill.scope as "personal" | "team" | "organization",
        ownerId: owner.id ?? undefined,
        tenantId: skill.tenant_id,
        teamId: skill.scope === "team" ? skill.team_id : null,
        releaseId,
        digest,
      };
    } catch {
      return null;
    }
  }

  private async isSkillAdmin(user: UserContext): Promise<boolean> {
    if (!this.permissions || !user.tenantId) return false;
    return this.permissions.hasPermission(
      user.userId,
      user.tenantId,
      ClientModule.skills,
      ModuleAction.manage,
    );
  }

  private async getSkillForMaintainerMutation(id: string, user: UserContext) {
    const skill = await this.getReadableOrNotFound(id, user);
    this.assertMarketplaceReadOnly(skill);
    this.assertCanAccessMutation(skill, user);
    if (!(await this.canManageMaintainers(skill, user))) {
      throw new ForbiddenException(
        "You do not have permission to manage maintainers: missing right to manage maintainers",
      );
    }
    return skill;
  }
}
