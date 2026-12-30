import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import {
  Prisma,
  SkillCategory as PrismaSkillCategory,
  SkillOriginKind as PrismaSkillOriginKind,
  SkillRevisionStatus as PrismaSkillRevisionStatus,
  SkillSubmissionStatus as PrismaSkillSubmissionStatus,
} from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";
import {
  DecideSubmissionInput,
  ReviewDecision,
  ReviewDecisionResult,
  SkillLifecycleStatus,
  SkillSubmissionStatus,
  SkillSubmissionView,
  SubmissionDecision,
  SubmittableSkillScope,
} from "../dto/lifecycle.dto.js";
import { assertTransition } from "../skill-lifecycle.js";
import { CanonicalSkillValidator } from "../canonical-skill/canonical-skill.validator.js";
import { buildCanonicalRelease, buildCanonicalSkillManifest, createCanonicalSkillArtifact, createLegacyCanonicalSkillPackage, type CanonicalSkillPackage } from "../canonical-skill/canonical-skill.contract.js";
import { IntegrityService, type SkillRiskFinding } from "../integrity.service.js";
import { ownerForSkill } from "../skill-scope.js";
import {
  assertCanonicalSkillSemVer,
  isCanonicalSkillSemVer,
  nextSkillRevisionVersion,
} from "../skill-revision-version.js";

export { isCanonicalSkillSemVer, nextSkillRevisionVersion } from "../skill-revision-version.js";

export function canonicalizeSkillContent(content: string): string {
  return content.replace(/\r\n?/g, "\n");
}

export function calculateSkillDigest(content: string): string {
  return createHash("sha256")
    .update(canonicalizeSkillContent(content), "utf8")
    .digest("hex");
}

type PersistedRevision = Pick<Prisma.SkillRevisionGetPayload<{}>, "id" | "name" | "description" | "content" | "content_digest" | "origin_kind" | "source_url" | "supported_agents">;

function toJson(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function copyCanonicalResources(
  artifact: { files: ReadonlyArray<{ path: string; content: Uint8Array; kind: string }> } | null | undefined,
): CanonicalSkillPackage["files"] {
  return artifact?.files
    .filter((file) => file.path !== "SKILL.md")
    .map((file) => ({ path: file.path, bytes: new Uint8Array(file.content), kind: file.kind as "file" | "symlink" | "binary" })) ?? [];
}

type ArtifactSnapshot = {
  files: ReadonlyArray<{ path: string; content: Uint8Array; kind: string }>;
  license?: string | null;
  origin?: Prisma.JsonValue | null;
  compatibility?: Prisma.JsonValue | null;
};

function copyCanonicalPackageFiles(
  files: ArtifactSnapshot["files"],
): CanonicalSkillPackage["files"] {
  return files.map((file) => ({
    path: file.path,
    // SKILL.md is the canonical UTF-8 document contract. Resources remain
    // byte-for-byte buffers so binary assets are never decoded or corrupted.
    bytes:
      file.path === "SKILL.md"
        ? Buffer.from(file.content).toString("utf8")
        : new Uint8Array(file.content),
    kind: file.kind as "file" | "symlink" | "binary",
  }));
}

function packageWithPreservedResources(
  name: string,
  description: string | null | undefined,
  content: string,
  artifact: ArtifactSnapshot | null | undefined,
): CanonicalSkillPackage {
  const root = content.startsWith("---\n")
    ? { path: "SKILL.md", bytes: canonicalizeSkillContent(content) }
    : createLegacyCanonicalSkillPackage(name, description, content).files[0];
  return {
    contractVersion: "1.0", files: [root, ...copyCanonicalResources(artifact)],
    license: artifact?.license ?? undefined,
    origin: (artifact?.origin as Record<string, unknown> | null | undefined) ?? undefined,
    compatibility: (artifact?.compatibility as Record<string, unknown> | null | undefined) ?? undefined,
  };
}

function rootSkillContent(input: CanonicalSkillPackage): string {
  const root = input.files.find((file) => file.path === "SKILL.md");
  if (!root || typeof root.bytes !== "string") throw new Error("Canonical package must contain UTF-8 SKILL.md");
  return root.bytes;
}

async function persistCanonicalArtifact(tx: Prisma.TransactionClient, revision: PersistedRevision, canonicalPackage?: CanonicalSkillPackage) {
  const input = canonicalPackage ?? createLegacyCanonicalSkillPackage(revision.name, revision.description, revision.content);
  const rootContent = rootSkillContent(input);
  if (canonicalizeSkillContent(rootContent) !== canonicalizeSkillContent(revision.content) || calculateSkillDigest(rootContent) !== revision.content_digest) {
    throw new Error("Canonical SKILL.md must match immutable SkillRevision content and content digest");
  }
  const validator = new CanonicalSkillValidator();
  const validation = validator.validate(input);
  if (!validation.valid) throw new Error("Canonical skill package validation failed before persistence");
  // Provenance, license and compatibility are optional package metadata.
  // Keep absence explicit: revision source columns remain historical fields,
  // never invented artifact metadata or a substitute release identity.
  const artifact = createCanonicalSkillArtifact(revision.id, input, validation, {
    origin: input.origin,
    license: input.license,
    compatibility: input.compatibility,
  });
  const manifestByPath = new Map(artifact.manifest.files.map((file) => [file.path, file]));
  await tx.skillRevisionArtifact.create({ data: {
    revision_id: artifact.revisionId, package_digest: artifact.packageDigest,
    manifest: toJson(artifact.manifest), origin: artifact.origin ? toJson(artifact.origin) : undefined,
    license: artifact.license ?? undefined, compatibility: artifact.compatibility ? toJson(artifact.compatibility) : undefined, validation_result: toJson(artifact.validation),
    files: { create: input.files.map((file) => {
      const path = file.path.replaceAll("\\", "/");
      const bytes = typeof file.bytes === "string" ? Buffer.from(file.bytes, "utf8") : Buffer.from(file.bytes);
      const manifest = manifestByPath.get(path);
      if (!manifest) throw new Error(`Canonical manifest entry missing for ${path}`);
      return { path, content: bytes, byte_length: bytes.byteLength, sha256: manifest.sha256, kind: file.kind ?? "file" };
    }) },
  }});
}

type IntegrityPublicationTransaction = {
  skillRevisionArtifact: Pick<Prisma.TransactionClient["skillRevisionArtifact"], "findUnique">;
  skillRevisionIntegrity: Pick<Prisma.TransactionClient["skillRevisionIntegrity"], "create">;
};

export async function persistPublishedIntegrity(
  tx: IntegrityPublicationTransaction,
  revisionId: string,
  calculatedAt = new Date(),
) {
  const artifact = await tx.skillRevisionArtifact.findUnique({
    where: { revision_id: revisionId },
    select: { package_digest: true },
  });
  if (!artifact) throw new Error("Published SkillRevision requires a canonical artifact");
  const integrity = new IntegrityService().forPublication(revisionId, artifact.package_digest, calculatedAt);
  return tx.skillRevisionIntegrity.create({
    data: {
      revision_id: integrity.revisionId,
      digest_algorithm: integrity.digestAlgorithm,
      canonical_hash: integrity.canonicalHash,
      canonicalization_version: integrity.canonicalizationVersion,
      canonical_skill_contract_version: "1.0",
      calculated_at: integrity.calculatedAt,
    },
  });
}

export function compareSemVer(left: string, right: string): number {
  const parse = (value: string) => {
    const [withoutBuild] = value.split("+", 1);
    const separator = withoutBuild.indexOf("-");
    const core = separator < 0 ? withoutBuild : withoutBuild.slice(0, separator);
    const prerelease = separator < 0 ? undefined : withoutBuild.slice(separator + 1);
    return { core: core.split(".").map(Number), prerelease: prerelease?.split(".") ?? [] };
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index++) {
    const difference = a.core[index] - b.core[index];
    if (difference) return difference;
  }
  if (!a.prerelease.length || !b.prerelease.length) return a.prerelease.length ? -1 : b.prerelease.length ? 1 : 0;
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index++) {
    if (a.prerelease[index] === undefined) return -1;
    if (b.prerelease[index] === undefined) return 1;
    if (a.prerelease[index] === b.prerelease[index]) continue;
    const aNumber = /^\d+$/.test(a.prerelease[index]);
    const bNumber = /^\d+$/.test(b.prerelease[index]);
    if (aNumber && bNumber) return Number(a.prerelease[index]) - Number(b.prerelease[index]);
    if (aNumber !== bNumber) return aNumber ? -1 : 1;
    return a.prerelease[index] < b.prerelease[index] ? -1 : 1;
  }
  return 0;
}

async function assertPersistedCanonicalArtifact(
  tx: Prisma.TransactionClient,
  revision: Pick<PersistedRevision, "id" | "content" | "content_digest">,
): Promise<void> {
  const artifact = await tx.skillRevisionArtifact.findUnique({
    where: { revision_id: revision.id },
    include: { files: { orderBy: { path: "asc" } } },
  });
  if (!artifact || !(artifact.validation_result as { valid?: unknown }).valid) {
    throw new Error("A valid canonical artifact is required for this SkillRevision");
  }
  const files: CanonicalSkillPackage["files"] = artifact.files.map((file) => ({
    path: file.path, bytes: new Uint8Array(file.content), kind: file.kind as "file" | "symlink" | "binary",
  }));
  const manifest = buildCanonicalSkillManifest(files);
  const root = files.find((file) => file.path === "SKILL.md");
  const rootContent = root ? Buffer.from(root.bytes).toString("utf8") : null;
  const directMatch = rootContent === revision.content && calculateSkillDigest(revision.content) === revision.content_digest;
  // Backfilled legacy revisions retain their historical body snapshot/digest.
  // Their immutable artifact is validated against the deterministic canonical
  // root derived from that body, never by rewriting a published revision.
  const legacyMatch = rootContent === rootSkillContent(
    createLegacyCanonicalSkillPackage((revision as PersistedRevision).name, (revision as PersistedRevision).description, revision.content),
  ) && calculateSkillDigest(revision.content) === revision.content_digest;
  if (!root || (!directMatch && !legacyMatch) || manifest.sha256 !== artifact.package_digest) {
    throw new Error("Persisted canonical artifact does not match immutable SkillRevision");
  }
}

function assertRevisionDigest(revision: { id: string; content: string; content_digest: string }): void {
  if ((typeof revision.content === "string" && typeof revision.content_digest === "string") &&
      (canonicalizeSkillContent(revision.content) !== revision.content ||
      calculateSkillDigest(revision.content) !== revision.content_digest)) {
    throw new Error(`Skill revision ${revision.id} content digest does not match canonical content`);
  }
}


type SkillRevisionWithSkill = Prisma.SkillRevisionGetPayload<{ include: { skill: true } }>;
type SkillSubmissionRecord = Prisma.SkillSubmissionGetPayload<{}>;
type SkillSubmissionWithRevision = Prisma.SkillSubmissionGetPayload<{ include: { revision: true } }>;
type SkillSubmissionForDecision = Prisma.SkillSubmissionGetPayload<{
  include: { revision: true; skill: { include: { approved_revision: true } } };
}>;

@Injectable()
export class SkillLifecycleRepository {
  constructor(private readonly prisma: PrismaService) {}

  async createInitialRevision(
    tx: any,
    skill: any,
    authorId: string,
    origin: Record<string, unknown> = {},
  ) {
    const canonicalPackage = origin.canonical_package as CanonicalSkillPackage | undefined
      ?? createLegacyCanonicalSkillPackage(skill.name, skill.description, skill.content ?? "");
    const content = canonicalizeSkillContent(rootSkillContent(canonicalPackage));
    const calculatedDigest = calculateSkillDigest(content);
    // Imported/forked legacy rows may carry a body-only digest. The new
    // immutable revision is the canonical root snapshot, so its digest is
    // always derived from that root rather than inheriting stale provenance.
    const revisionData = {
        skill_id: skill.id,
        revision_number: 1,
        name: skill.name,
        description: skill.description,
        content,
        category: skill.category,
        version: assertCanonicalSkillSemVer(skill.version ?? "1.0.0"),
        supported_agents: skill.supported_agents ?? [],
        status: SkillLifecycleStatus.DRAFT,
        content_digest: calculatedDigest,
        origin_kind: origin.origin_kind ?? "manual",
        source_repo: origin.source_repo ?? null,
        source_path: origin.source_path ?? null,
        source_branch: origin.source_branch ?? null,
        source_commit: origin.source_commit ?? null,
        source_url: origin.source_url ?? null,
        imported_at: origin.imported_at ?? null,
        created_by: authorId,
      };
    const revision = await tx.skillRevision.create({ data: revisionData });
    const persistedRevision = { ...revisionData, id: revision.id };
    await persistCanonicalArtifact(tx, persistedRevision as unknown as PersistedRevision, canonicalPackage);
    return revision;
  }

  async getRevision(id: string) {
    const revision = await this.prisma.skillRevision.findUnique({
      where: { id },
      include: { skill: true },
    });
    if (revision) assertRevisionDigest(revision);
    return revision;
  }

  async listRevisions(skillId: string) {
    const skill = await this.prisma.skill.findUnique({
      where: { id: skillId },
      select: { approved_revision_id: true },
    });
    const revisions = await this.prisma.skillRevision.findMany({
      where: { skill_id: skillId },
      orderBy: { revision_number: "desc" },
    });
    return revisions.map((revision: any) => {
      assertRevisionDigest(revision);
      return {
        ...revision,
        release_id: revision.id,
        revision_id: revision.id,
        ...(revision.created_by ? { author_id: revision.created_by } : {}),
        lifecycle_status: revision.status,
        is_current: revision.id === skill?.approved_revision_id && revision.status === SkillLifecycleStatus.APPROVED,
      };
    });
  }

  /**
   * Immutable release history uses the canonical SkillRevision identity.  The
   * explicit two-column order is stable even when revisions share a timestamp.
   */
  async listReleaseHistory(
    skillId: string,
    options: { status?: SkillLifecycleStatus; limit: number; offset: number },
  ) {
    const where: Prisma.SkillRevisionWhereInput = {
      skill_id: skillId,
      // Draft/review/rejected snapshots are workspace artifacts, never releases.
      status: options.status ?? { in: [SkillLifecycleStatus.APPROVED, SkillLifecycleStatus.DEPRECATED, SkillLifecycleStatus.REVOKED] },
    };
    const [total, revisions] = await Promise.all([
      this.prisma.skillRevision.count({ where }),
      this.prisma.skillRevision.findMany({
        where,
        orderBy: [{ created_at: "desc" }, { id: "desc" }],
        skip: options.offset,
        take: options.limit,
        include: {
          artifact: { select: { package_digest: true, origin: true, license: true, compatibility: true } },
          integrity: { select: { digest_algorithm: true, canonical_hash: true, canonicalization_version: true, calculated_at: true } },
          skill: { select: { scope: true, author_id: true, tenant_id: true, team_id: true } },
        },
      }),
    ]);
    return {
      data: revisions.map((revision: any) => this.toReleaseHistoryItem(revision)),
      total,
      limit: options.limit,
      offset: options.offset,
    };
  }

  async getReleaseHistoryItem(skillId: string, releaseId: string) {
    const revision = await this.prisma.skillRevision.findFirst({
      where: { id: releaseId, skill_id: skillId, status: { in: [SkillLifecycleStatus.APPROVED, SkillLifecycleStatus.DEPRECATED, SkillLifecycleStatus.REVOKED] } },
      include: {
        artifact: { select: { package_digest: true, origin: true, license: true, compatibility: true } },
        integrity: { select: { digest_algorithm: true, canonical_hash: true, canonicalization_version: true, calculated_at: true } },
        skill: { select: { scope: true, author_id: true, tenant_id: true, team_id: true } },
      },
    });
    return revision ? this.toReleaseHistoryItem(revision) : null;
  }

  /** Exact immutable rollback target; revoked/deprecated/draft rows never qualify. */
  async getRollbackRelease(skillId: string, releaseId: string) {
    return this.prisma.skillRevision.findFirst({
      where: { id: releaseId, skill_id: skillId, status: SkillLifecycleStatus.APPROVED },
    });
  }

  private toReleaseHistoryItem(revision: any) {
    assertRevisionDigest(revision);
    const status = revision.status as SkillLifecycleStatus;
    const reason = status === SkillLifecycleStatus.REVOKED
      ? revision.revocation_reason ?? null
      : status === SkillLifecycleStatus.DEPRECATED
        ? revision.deprecation_reason ?? null
        : null;
    const reasonAt = status === SkillLifecycleStatus.REVOKED
      ? revision.revoked_at ?? null
      : status === SkillLifecycleStatus.DEPRECATED
        ? revision.deprecated_at ?? null
        : null;
    const artifact = revision.artifact as {
      package_digest: string;
      origin: Prisma.JsonValue | null;
      license: string | null;
      compatibility: Prisma.JsonValue | null;
    } | null | undefined;
    return {
      ...buildCanonicalRelease({
        revisionId: revision.id,
        version: revision.version,
        canonicalHash: artifact?.package_digest,
        origin: artifact?.origin as Record<string, unknown> | null | undefined,
        license: artifact?.license,
        compatibility: artifact?.compatibility as Record<string, unknown> | null | undefined,
        container: revision.skill ? ownerForSkill(revision.skill) : null,
      }),
      skill_id: revision.skill_id,
      content_hash: revision.content_digest,
      author_id: revision.created_by,
      status,
      changelog: revision.changelog ?? null,
      created_at: revision.created_at,
      published_at: revision.reviewed_at ?? null,
      deprecated_at: revision.deprecated_at ?? null,
      revoked_at: revision.revoked_at ?? null,
      reason,
      reason_at: reasonAt,
      digest_algorithm: revision.integrity?.digest_algorithm ?? null,
      canonicalization_version: revision.integrity?.canonicalization_version ?? null,
      calculated_at: revision.integrity?.calculated_at ?? null,
    };
  }

  async createRevision(
    skillId: string,
    authorId: string,
    input: { content: string; name?: string; description?: string },
  ) {
    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await this.lockSkillRevisionAllocation(tx, skillId);
      const skill = await tx.skill.findUnique({
        where: { id: skillId },
        include: {
          approved_revision: {
            include: { artifact: { include: { files: true } } },
          },
        },
      });
      if (!skill || skill.is_active === false) throw new Error("Skill not found");
      const latest = await tx.skillRevision.findFirst({
        where: { skill_id: skillId },
        orderBy: { revision_number: "desc" },
        include: { artifact: { include: { files: true } } },
      });
      const baseRevision = skill.approved_revision ?? latest;
      const canonicalPackage = packageWithPreservedResources(
        input.name ?? baseRevision?.name ?? skill.name,
        input.description ?? baseRevision?.description ?? skill.description,
        input.content,
        baseRevision?.artifact,
      );
      const content = canonicalizeSkillContent(rootSkillContent(canonicalPackage));
      const revision = await tx.skillRevision.create({
        data: {
          skill_id: skillId,
          revision_number: (latest?.revision_number ?? 0) + 1,
          name: input.name ?? baseRevision?.name ?? skill.name,
          description: input.description ?? baseRevision?.description ?? skill.description,
          content,
          category: baseRevision?.category ?? skill.category,
          version: nextSkillRevisionVersion(latest?.version ?? baseRevision?.version ?? skill.version ?? "1.0.0"),
          supported_agents: baseRevision?.supported_agents ?? skill.supported_agents ?? [],
          status: PrismaSkillRevisionStatus.draft,
          content_digest: calculateSkillDigest(content),
          // Explicit revisions inherit the current revision's complete
          // provenance. Only the content/editable fields change here.
          origin_kind: baseRevision?.origin_kind ?? "manual",
          source_repo: baseRevision?.source_repo ?? skill.source_repo,
          source_path: baseRevision?.source_path ?? skill.source_path,
          source_branch: baseRevision?.source_branch ?? null,
          source_commit: baseRevision?.source_commit ?? skill.source_commit,
          source_url: baseRevision?.source_url ?? skill.source_url,
          imported_at: baseRevision?.imported_at ?? skill.imported_at,
          created_by: authorId,
        },
      });
      await persistCanonicalArtifact(tx, revision, canonicalPackage);
      return revision;
    });
  }

  async publishRevision(
    skillId: string,
    revisionId: string,
    actorId: string,
    input: { version: string; changelog: string },
  ) {
    const version = assertCanonicalSkillSemVer(input.version);
    const changelog = input.changelog.trim();
    if (!changelog) throw new Error("A release changelog is required");
    return this.prisma.$transaction(async (tx: any) => {
      await this.lockSkillRevisionAllocation(tx, skillId);
      const skill = await tx.skill.findUnique({ where: { id: skillId }, include: { approved_revision: true } });
      const revision = await tx.skillRevision.findFirst({ where: { id: revisionId, skill_id: skillId } });
      if (!skill || !revision) throw new Error("Revision not found");
      if (revision.status !== SkillLifecycleStatus.DRAFT) throw new Error("Only draft revisions can be published");
      assertRevisionDigest(revision);
      await assertPersistedCanonicalArtifact(tx, revision);
      if (skill.approved_revision && compareSemVer(version, skill.approved_revision.version) <= 0) {
        throw new Error("Release version must be greater than the current approved version");
      }
      const now = new Date();
      const published = await tx.skillRevision.update({ where: { id: revisionId }, data: {
        status: SkillLifecycleStatus.APPROVED, version, changelog, reviewed_at: now, reviewer_id: actorId,
      } });
      await persistPublishedIntegrity(tx, revisionId, now);
      const pointer = await tx.skill.updateMany({ where: { id: skillId, approved_revision_id: skill.approved_revision_id }, data: {
        approved_revision_id: revisionId, name: revision.name, description: revision.description,
        content: revision.content, version, category: revision.category, supported_agents: revision.supported_agents,
      } });
      if (pointer.count !== 1) throw new Error("Current approved release changed concurrently; retry publication");
      return { ...published, release_id: published.id, revision_id: published.id, author_id: published.created_by, lifecycle_status: published.status };
    });
  }

  async transitionRevisionLifecycle(
    skillId: string,
    revisionId: string,
    actorId: string,
    state: SkillLifecycleStatus.DEPRECATED | SkillLifecycleStatus.REVOKED,
    reason: string,
  ) {
    const normalizedReason = reason.trim();
    if (!normalizedReason) throw new Error("A non-empty lifecycle reason is required");
    return this.prisma.$transaction(async (tx: any) => {
      const skill = await tx.skill.findUnique({ where: { id: skillId } });
      const revision = await tx.skillRevision.findFirst({ where: { id: revisionId, skill_id: skillId } });
      const allowedSource = state === SkillLifecycleStatus.DEPRECATED
        ? revision?.status === SkillLifecycleStatus.APPROVED
        : revision?.status === SkillLifecycleStatus.APPROVED || revision?.status === SkillLifecycleStatus.DEPRECATED;
      if (!skill || !revision || skill.approved_revision_id !== revisionId || !allowedSource) {
        throw new Error("Revision must be the current approved release or a deprecated release being revoked");
      }
      const timestamp = new Date();
      const data = state === SkillLifecycleStatus.DEPRECATED
        ? { status: state, deprecated_at: timestamp, deprecated_by: actorId, deprecation_reason: normalizedReason }
        : { status: state, revoked_at: timestamp, revoked_by: actorId, revocation_reason: normalizedReason };
      if (!tx.auditLog) throw new Error("Revision lifecycle audit writer is required");
      const transitioned = await tx.skillRevision.update({ where: { id: revisionId }, data });
      await tx.auditLog.create({ data: {
        action: state === SkillLifecycleStatus.REVOKED ? "SKILL_REVISION_REVOKED" : "SKILL_REVISION_DEPRECATED",
        entity: "skill_revision", entity_id: revisionId, resource: `skills/${skillId}/revisions/${revisionId}`,
        metadata: JSON.stringify({ skill_id: skillId, revision_id: revisionId, state, actor_id: actorId, reason: normalizedReason, timestamp: timestamp.toISOString() }),
        user_id: actorId,
      } });
      return transitioned;
    });
  }

  async reopenRevision(skillId: string, revisionId: string, authorId: string) {
    return this.prisma.$transaction(async (tx: any) => {
      const rejected = await tx.skillRevision.findFirst({
        where: { id: revisionId, skill_id: skillId },
        include: { artifact: { include: { files: true } } },
      });
      if (!rejected) throw new Error("Revision not found");
      assertTransition(rejected.status, SkillLifecycleStatus.DRAFT);

      await this.lockSkillRevisionAllocation(tx, skillId);
      const latest = await tx.skillRevision.findFirst({
        where: { skill_id: skillId },
        orderBy: { revision_number: "desc" },
      });
      // Keep the rejected revision immutable in history and append a new draft
      // carrying its exact canonical tree and metadata.
      const canonicalPackage: CanonicalSkillPackage = rejected.artifact
        ? {
            contractVersion: "1.0",
            files: copyCanonicalPackageFiles(rejected.artifact.files),
            license: rejected.artifact.license ?? undefined,
            origin: (rejected.artifact.origin as Record<string, unknown> | null) ?? undefined,
            compatibility: (rejected.artifact.compatibility as Record<string, unknown> | null) ?? undefined,
          }
        : createLegacyCanonicalSkillPackage(rejected.name, rejected.description, rejected.content);
      const canonicalContent = canonicalizeSkillContent(rootSkillContent(canonicalPackage));
      const revision = await tx.skillRevision.create({
        data: {
          skill_id: skillId,
          revision_number: (latest?.revision_number ?? 0) + 1,
          name: rejected.name,
          description: rejected.description,
          content: canonicalContent,
          category: rejected.category,
          version: nextSkillRevisionVersion(latest?.version ?? rejected.version),
          supported_agents: rejected.supported_agents,
          status: SkillLifecycleStatus.DRAFT,
          content_digest: calculateSkillDigest(canonicalContent),
          origin_kind: rejected.origin_kind,
          source_repo: rejected.source_repo,
          source_path: rejected.source_path,
          source_branch: rejected.source_branch,
          source_commit: rejected.source_commit,
          source_url: rejected.source_url,
          imported_at: rejected.imported_at,
          created_by: authorId,
        },
      });
      await persistCanonicalArtifact(tx, revision, canonicalPackage);
      return revision;
    });
  }

  async restoreRevision(skillId: string, revisionId: string, authorId: string) {
    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await this.lockSkillRevisionAllocation(tx, skillId);
      const skill = await tx.skill.findUnique({
        where: { id: skillId },
        select: { id: true, is_active: true },
      });
      if (!skill || skill.is_active === false) throw new Error("Skill not found");

      const source = await tx.skillRevision.findFirst({
        where: { id: revisionId, skill_id: skillId },
        include: { artifact: { include: { files: true } } },
      });
      if (!source) throw new Error("Revision not found");
      const latest = await tx.skillRevision.findFirst({
        where: { skill_id: skillId },
        orderBy: { revision_number: "desc" },
      });

      const canonicalPackage: CanonicalSkillPackage = source.artifact
        ? {
            contractVersion: "1.0",
            files: copyCanonicalPackageFiles(source.artifact.files),
            license: source.artifact.license ?? undefined,
            origin:
              (source.artifact.origin as Record<string, unknown> | null) ??
              undefined,
            compatibility:
              (source.artifact.compatibility as
                | Record<string, unknown>
                | null) ?? undefined,
          }
        : createLegacyCanonicalSkillPackage(
            source.name,
            source.description,
            source.content,
          );
      const canonicalContent = canonicalizeSkillContent(
        rootSkillContent(canonicalPackage),
      );
      const revision = await tx.skillRevision.create({
        data: {
          skill_id: skillId,
          revision_number: (latest?.revision_number ?? 0) + 1,
          name: source.name,
          description: source.description,
          content: canonicalContent,
          category: source.category,
          version: nextSkillRevisionVersion(
            latest?.version ?? source.version,
          ),
          supported_agents: source.supported_agents,
          status: PrismaSkillRevisionStatus.draft,
          content_digest: calculateSkillDigest(canonicalContent),
          origin_kind: source.origin_kind,
          source_repo: source.source_repo,
          source_path: source.source_path,
          source_branch: source.source_branch,
          source_commit: source.source_commit,
          source_url: source.source_url,
          imported_at: source.imported_at,
          created_by: authorId,
        },
      });
      await persistCanonicalArtifact(tx, revision, canonicalPackage);
      return revision;
    });
  }

  async hasLifecycleArtifacts(skillId: string): Promise<boolean> {
    return (await this.prisma.skillRevision.count({ where: { skill_id: skillId } })) > 0;
  }

  async updateSkillWithDraft(
    skillId: string,
    authorId: string,
    input: {
      content?: string;
      name?: string;
      description?: string;
      category?: string;
      source_type?: string;
      source_repo?: string;
      source_path?: string;
      source_commit?: string;
      source_url?: string;
      supported_agents?: string[];
      origin_kind?: string;
      source_branch?: string;
      is_active?: boolean;
    },
  ) {
    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await this.lockSkillRevisionAllocation(tx, skillId);
      const skill = await tx.skill.findUnique({
        where: { id: skillId },
        include: {
          approved_revision: {
            include: { artifact: { include: { files: true } } },
          },
        },
      });
      if (!skill || skill.is_active === false) throw new Error("Skill not found");
      const latest = await tx.skillRevision.findFirst({
        where: { skill_id: skillId },
        orderBy: { revision_number: "desc" },
        include: { artifact: { include: { files: true } } },
      });
      const baseRevision = latest ?? skill.approved_revision;
      if (!baseRevision) throw new Error("No lifecycle revision found");

      const canonicalPackage = packageWithPreservedResources(
        input.name ?? baseRevision.name,
        input.description ?? baseRevision.description,
        input.content ?? baseRevision.content,
        baseRevision.artifact,
      );
      const draftContent = canonicalizeSkillContent(rootSkillContent(canonicalPackage));
      const revision = await tx.skillRevision.create({
        data: {
          skill_id: skillId,
          revision_number: (latest?.revision_number ?? 0) + 1,
          name: input.name ?? baseRevision.name,
          description: input.description ?? baseRevision.description,
          content: draftContent,
          category:
            (input.category as PrismaSkillCategory | undefined) ??
            baseRevision.category,
          version: nextSkillRevisionVersion(latest?.version ?? skill.version ?? baseRevision.version ?? "1.0.0"),
          supported_agents: input.supported_agents ?? baseRevision.supported_agents ?? [],
          status: PrismaSkillRevisionStatus.draft,
          content_digest: calculateSkillDigest(draftContent),
          origin_kind:
            (input.origin_kind as PrismaSkillOriginKind | undefined) ??
            (input.source_type === "github"
              ? PrismaSkillOriginKind.github
              : baseRevision.origin_kind ?? PrismaSkillOriginKind.manual),
          source_repo: input.source_repo ?? baseRevision.source_repo,
          source_path: input.source_path ?? baseRevision.source_path,
          source_branch: input.source_branch ?? baseRevision.source_branch,
          source_commit: input.source_commit ?? baseRevision.source_commit,
          source_url: input.source_url ?? baseRevision.source_url,
          imported_at: baseRevision.imported_at,
          created_by: authorId,
        },
      });
      await persistCanonicalArtifact(tx, revision, canonicalPackage);
      return revision;
    });
  }

  async createSubmission(
    skillId: string,
    revisionId: string,
    submitterId: string,
    input: {
      ownerId: string;
      tenantId: string;
      teamId: string | null;
      scope: SubmittableSkillScope;
      comment?: string;
    },
  ): Promise<SkillSubmissionView> {
    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const revision: SkillRevisionWithSkill | null = await tx.skillRevision.findFirst({
        where: { id: revisionId, skill_id: skillId },
        include: { skill: true },
      });
      if (!revision) throw new Error("Revision not found");
      if (revision.status !== SkillLifecycleStatus.DRAFT) {
        throw new Error(`Only draft revisions can be submitted; current status is ${revision.status}`);
      }
      if (calculateSkillDigest(revision.content) !== revision.content_digest) {
        throw new Error("Skill revision content digest does not match content");
      }
      await assertPersistedCanonicalArtifact(tx, revision);
      if (
        revision.skill.scope !== input.scope ||
        revision.skill.tenant_id !== input.tenantId ||
        revision.skill.team_id !== input.teamId ||
        input.ownerId !== (input.scope === "team" ? input.teamId : input.tenantId)
      ) {
        throw new Error("Submission container does not match the skill");
      }

      const pending = await tx.skillSubmission.findFirst({
        where: { skill_id: skillId, status: PrismaSkillSubmissionStatus.pending },
        select: { id: true, comment: true },
      });
      if (pending) throw new Error("A pending submission already exists for this skill");

      const submittedAt = new Date();
      let submission: SkillSubmissionRecord;
      try {
        submission = await tx.skillSubmission.create({
          data: {
            skill_id: skillId,
            revision_id: revisionId,
            submitter_id: submitterId,
            owner_id: input.ownerId,
            tenant_id: input.tenantId,
            team_id: input.teamId,
            scope: input.scope,
            status: PrismaSkillSubmissionStatus.pending,
            name: revision.name,
            description: revision.description,
            content: revision.content,
            version: revision.version,
            content_digest: revision.content_digest,
            comment: input.comment?.trim() || null,
            decision_comment: null,
            submitted_at: submittedAt,
          },
        });
      } catch (error) {
        if ((error as { code?: string })?.code === "P2002") {
          throw new Error("A pending submission already exists for this skill");
        }
        throw error;
      }

      await tx.skillRevision.update({
        where: { id: revisionId },
        data: { status: SkillLifecycleStatus.IN_REVIEW, submitted_at: submittedAt },
      });
      return this.toSubmissionView(submission, revision);
    });
  }

  async getSubmission(skillId: string, submissionId: string): Promise<SkillSubmissionView | null> {
    const submission: SkillSubmissionWithRevision | null = await this.prisma.skillSubmission.findFirst({
      where: { id: submissionId, skill_id: skillId },
      include: { revision: true },
    });
    return submission ? this.toSubmissionView(submission, submission.revision) : null;
  }

  private toSubmissionView(
    submission: SkillSubmissionRecord,
    revision: Pick<Prisma.SkillRevisionGetPayload<{}>, "created_by" | "status">,
  ): SkillSubmissionView {
    if (submission.scope !== "team" && submission.scope !== "organization") {
      throw new Error("SkillSubmission has an invalid internal scope");
    }
    return {
      submission_id: submission.id,
      skill_id: submission.skill_id,
      revision_id: submission.revision_id,
      version: submission.version,
      author_id: revision.created_by,
      submitter_id: submission.submitter_id,
      owner_id: submission.owner_id,
      tenant_id: submission.tenant_id,
      team_id: submission.team_id,
      scope: submission.scope,
      content_digest: submission.content_digest,
      content: submission.content,
      submitted_at: submission.submitted_at,
      decided_at: submission.decided_at,
      decided_by: submission.decided_by,
      comment: submission.comment,
      decision_comment: submission.decision_comment,
      lifecycle_status: revision.status as SkillLifecycleStatus,
      status: submission.status === PrismaSkillSubmissionStatus.pending
        ? SkillSubmissionStatus.PENDING
        : submission.status === PrismaSkillSubmissionStatus.approved
          ? SkillSubmissionStatus.APPROVED
          : SkillSubmissionStatus.REJECTED,
    };
  }

  async getSubmissionById(submissionId: string): Promise<SkillSubmissionView | null> {
    const submission: SkillSubmissionWithRevision | null = await this.prisma.skillSubmission.findUnique({
      where: { id: submissionId },
      include: { revision: true },
    });
    return submission ? this.toSubmissionView(submission, submission.revision) : null;
  }

  async getPendingSubmissionForRevision(
    skillId: string,
    revisionId: string,
  ): Promise<SkillSubmissionView | null> {
    const submission: SkillSubmissionWithRevision | null = await this.prisma.skillSubmission.findFirst({
      where: {
        skill_id: skillId,
        revision_id: revisionId,
        status: PrismaSkillSubmissionStatus.pending,
      },
      include: { revision: true },
    });
    return submission ? this.toSubmissionView(submission, submission.revision) : null;
  }

  async decideSubmission(
    submissionId: string,
    deciderId: string,
    input: DecideSubmissionInput,
  ): Promise<ReviewDecision> {
    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const submission: SkillSubmissionForDecision | null = await tx.skillSubmission.findUnique({
        where: { id: submissionId },
        include: { revision: true, skill: { include: { approved_revision: true } } },
      });
      if (!submission) throw new Error("Submission not found");
      if (
        submission.status !== PrismaSkillSubmissionStatus.pending ||
        submission.revision.status !== SkillLifecycleStatus.IN_REVIEW
      ) {
        throw new Error("Only in_review submissions can be decided");
      }

      const comment = input.comment?.trim();
      if (!comment) throw new Error("A decision comment is required");
      const decidedAt = new Date();

      if (input.decision === "reject" || input.decision === SubmissionDecision.REJECTED) {
        const rejectedRevisionUpdate = await tx.skillRevision.updateMany({
          where: { id: submission.revision_id, status: SkillLifecycleStatus.IN_REVIEW },
          data: {
            status: SkillLifecycleStatus.REJECTED,
            reviewed_at: decidedAt,
            reviewer_id: deciderId,
            rejection_reason: comment,
          },
        });
        if (rejectedRevisionUpdate.count !== 1) {
          throw new Error("Only in_review submissions can be decided");
        }
        const rejectedRevision = await tx.skillRevision.findUnique({
          where: { id: submission.revision_id },
        });
        if (!rejectedRevision) throw new Error("Revision not found");
        const rejectedSubmissionUpdate = await tx.skillSubmission.updateMany({
          where: { id: submission.id, status: PrismaSkillSubmissionStatus.pending },
          data: {
            status: PrismaSkillSubmissionStatus.rejected,
            decided_by: deciderId,
            decided_at: decidedAt,
            decision_comment: comment,
          },
        });
        if (rejectedSubmissionUpdate.count !== 1) {
          throw new Error("Only in_review submissions can be decided");
        }
        const rejectedSubmission = await tx.skillSubmission.findUnique({
          where: { id: submission.id },
        });
        if (!rejectedSubmission) throw new Error("Submission not found");
        return this.toReviewDecision(
          rejectedSubmission,
          rejectedRevision,
          submission.revision.created_by,
          deciderId,
          decidedAt,
          "rejected",
          null,
        );
      }

      const approvedVersion = input.version
        ? assertCanonicalSkillSemVer(input.version)
        : nextSkillRevisionVersion(submission.skill.approved_revision?.version ?? submission.skill.version ?? "1.0.0");
      const approvedRevisionUpdate = await tx.skillRevision.updateMany({
        where: { id: submission.revision_id, status: SkillLifecycleStatus.IN_REVIEW },
        data: {
          status: SkillLifecycleStatus.APPROVED,
          version: approvedVersion,
          reviewed_at: decidedAt,
          reviewer_id: deciderId,
        },
      });
      if (approvedRevisionUpdate.count !== 1) {
        throw new Error("Only in_review submissions can be decided");
      }
      const approvedRevision = await tx.skillRevision.findUnique({
        where: { id: submission.revision_id },
      });
      if (!approvedRevision) throw new Error("Revision not found");
      await persistPublishedIntegrity(tx, submission.revision_id, decidedAt);
      await tx.skill.update({
        where: { id: submission.skill_id },
        data: {
          approved_revision_id: submission.revision_id,
          name: submission.revision.name,
          description: submission.revision.description,
          content: submission.revision.content,
          version: approvedVersion,
          category: submission.revision.category,
          supported_agents: submission.revision.supported_agents,
          source_repo: submission.revision.source_repo,
          source_path: submission.revision.source_path,
          source_commit: submission.revision.source_commit,
          source_url: submission.revision.source_url,
          imported_at: submission.revision.imported_at,
        },
      });
      const approvedSubmissionUpdate = await tx.skillSubmission.updateMany({
        where: { id: submission.id, status: PrismaSkillSubmissionStatus.pending },
        data: {
          status: PrismaSkillSubmissionStatus.approved,
          version: approvedVersion,
          decided_by: deciderId,
          decided_at: decidedAt,
          decision_comment: comment,
        },
      });
      if (approvedSubmissionUpdate.count !== 1) {
        throw new Error("Only in_review submissions can be decided");
      }
      const approvedSubmission = await tx.skillSubmission.findUnique({
        where: { id: submission.id },
      });
      if (!approvedSubmission) throw new Error("Submission not found");
      return this.toReviewDecision(
        approvedSubmission,
        approvedRevision,
        submission.revision.created_by,
        deciderId,
        decidedAt,
        "approved",
        {
          release_id: approvedRevision.id,
          version: approvedVersion,
          published_at: decidedAt,
        },
      );
    });
  }

  private toReviewDecision(
    submission: SkillSubmissionRecord,
    revision: Prisma.SkillRevisionGetPayload<{}>,
    authorId: string,
    deciderId: string,
    decidedAt: Date,
    result: ReviewDecisionResult,
    release: ReviewDecision["release"],
  ): ReviewDecision {
    const submissionView = this.toSubmissionView(submission, revision);
    return {
      submission_id: submission.id,
      skill_id: submission.skill_id,
      revision_id: submission.revision_id,
      submission: submissionView,
      author_id: authorId,
      decider_id: deciderId,
      decided_at: decidedAt,
      decision: result === "approved" ? "approve" : "reject",
      result,
      comment: submission.decision_comment ?? submission.comment ?? "",
      release_id: release?.release_id ?? null,
      version: release?.version ?? submission.version,
      published_at: release?.published_at ?? null,
      release,
    };
  }

  async submitRevision(revisionId: string) {
    return this.prisma.$transaction(async (tx: any) => {
      const revision = await tx.skillRevision.findUnique({ where: { id: revisionId } });
      if (!revision) throw new Error("Revision not found");
      assertTransition(revision.status, SkillLifecycleStatus.IN_REVIEW);
      await assertPersistedCanonicalArtifact(tx, revision);
      return tx.skillRevision.update({
        where: { id: revisionId },
        data: { status: SkillLifecycleStatus.IN_REVIEW, submitted_at: new Date() },
      });
    });
  }

  async reviewRevision(
    revisionId: string,
    reviewerId: string,
    decision: "approve" | "reject",
    reason?: string,
    version?: string,
  ) {
    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const revision = await tx.skillRevision.findUnique({
        where: { id: revisionId },
        include: { skill: { include: { approved_revision: true } } },
      });
      if (!revision) throw new Error("Revision not found");
      const target = decision === "reject"
        ? SkillLifecycleStatus.REJECTED
        : SkillLifecycleStatus.APPROVED;
      assertTransition(revision.status, target);
      if (decision === "reject" && !reason?.trim()) {
        throw new Error("A rejection reason is required");
      }
      const decisionComment = reason?.trim() || null;
      const decidedAt = new Date();
      const pendingSubmission = await tx.skillSubmission.findFirst({
        where: {
          skill_id: revision.skill_id,
          revision_id: revisionId,
          status: PrismaSkillSubmissionStatus.pending,
        },
        select: { id: true, comment: true },
      });
      if (!pendingSubmission) {
        throw new Error("Only an in_review submission can be decided");
      }
      if (decision === "reject") {
        const rejectedRevision = await tx.skillRevision.update({
          where: { id: revisionId },
          data: {
            status: SkillLifecycleStatus.REJECTED,
            reviewed_at: decidedAt,
            reviewer_id: reviewerId,
            rejection_reason: decisionComment,
          },
        });
        if (pendingSubmission) {
          await tx.skillSubmission.update({
            where: { id: pendingSubmission.id },
            data: {
              status: PrismaSkillSubmissionStatus.rejected,
              decided_by: reviewerId,
              decided_at: decidedAt,
              decision_comment: decisionComment,
              comment: decisionComment,
            },
          });
        }
        return {
          revision: rejectedRevision,
          approved_revision_id: revision.skill.approved_revision_id,
        };
      }

      const approvedVersion = version
        ? assertCanonicalSkillSemVer(version)
        : nextSkillRevisionVersion(revision.skill.approved_revision?.version ?? revision.skill.version ?? "1.0.0");
      const updatedRevision = await tx.skillRevision.update({
        where: { id: revisionId },
        data: {
          status: SkillLifecycleStatus.APPROVED,
          version: approvedVersion,
          reviewed_at: decidedAt,
          reviewer_id: reviewerId,
        },
      });
      await persistPublishedIntegrity(tx, revisionId, decidedAt);
      await tx.skill.update({
        where: { id: revision.skill_id },
        data: {
          approved_revision_id: revision.id,
          name: revision.name,
          description: revision.description,
          content: revision.content,
          version: approvedVersion,
          category: revision.category,
          supported_agents: revision.supported_agents,
          source_repo: revision.source_repo,
          source_path: revision.source_path,
          source_commit: revision.source_commit,
          source_url: revision.source_url,
          imported_at: revision.imported_at,
        },
      });
      if (pendingSubmission) {
        await tx.skillSubmission.update({
          where: { id: pendingSubmission.id },
          data: {
            status: PrismaSkillSubmissionStatus.approved,
            version: approvedVersion,
            decided_by: reviewerId,
            decided_at: decidedAt,
            decision_comment: decisionComment,
            comment: decisionComment ?? pendingSubmission.comment,
          },
        });
      }
      return { revision: updatedRevision, approved_revision_id: revision.id };
    });
  }

  private async lockSkillRevisionAllocation(
    tx: Pick<Prisma.TransactionClient, "$queryRaw">,
    skillId: string,
  ): Promise<void> {
    await tx.$queryRaw<Array<{ locked: boolean }>>`
      SELECT true AS locked
      FROM pg_advisory_xact_lock(hashtext(${skillId}))
    `;
  }

  async recordRiskFindings(revisionId: string, findings: readonly SkillRiskFinding[]): Promise<void> {
    if (findings.length === 0) return;
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const integrity = await tx.skillRevisionIntegrity.findUnique({ where: { revision_id: revisionId } });
      if (!integrity) throw new Error("Risk findings require persisted published integrity");
      const integrityService = new IntegrityService();
      await tx.skillRevisionRiskFinding.createMany({ data: findings.map((finding) => {
        const normalized = integrityService.normalizeRiskFinding(finding);
        return {
          revision_id: revisionId,
          code: normalized.code,
          severity: normalized.severity,
          evidence: toJson(normalized.evidence),
          blocking: normalized.blocking,
        };
      }) });
    });
  }

  async evaluateIntegrityEligibility(revisionId: string, observedHash?: string) {
    const revision = await this.prisma.skillRevision.findUnique({
      where: { id: revisionId },
      include: { integrity: { include: { findings: true } } },
    });
    if (!revision) throw new Error("Revision not found");
    return new IntegrityService().evaluate({
      revisionId: revision.id,
      revisionStatus: revision.status as "approved" | "revoked" | "deprecated" | "draft" | "in_review" | "rejected",
      integrity: revision.integrity ? {
        revisionId: revision.integrity.revision_id,
        digestAlgorithm: revision.integrity.digest_algorithm as "sha256",
        canonicalHash: revision.integrity.canonical_hash,
        canonicalizationVersion: revision.integrity.canonicalization_version as "skill-artifact-c14n.v1",
        calculatedAt: revision.integrity.calculated_at,
      } : null,
      findings: revision.integrity?.findings.map((finding) => new IntegrityService().normalizeRiskFinding({
        code: finding.code,
        severity: finding.severity as SkillRiskFinding["severity"],
        evidence: finding.evidence,
        blocking: finding.blocking,
      })) ?? [],
      observedHash,
    });
  }

  async getCanonicalArtifact(revisionId: string) {
    const artifact = await this.prisma.skillRevisionArtifact.findUnique({
      where: { revision_id: revisionId },
      select: { package_digest: true, validation_result: true },
    });
    if (!artifact) return null;
    const validation = artifact.validation_result as { valid?: unknown };
    return { package_digest: artifact.package_digest, validation_result: { valid: validation.valid === true } };
  }

  /** Read-only canonical package fetch for API-authorized consumers. */
  async readCanonicalArtifact(skillId: string, revisionId: string) {
    return this.prisma.skillRevisionArtifact.findFirst({
      where: { revision_id: revisionId, revision: { skill_id: skillId } },
      select: {
        revision_id: true,
        revision: { select: { id: true, version: true } },
        package_digest: true,
        manifest: true,
        origin: true,
        license: true,
        compatibility: true,
        validation_result: true,
        files: { select: { path: true, content: true, byte_length: true, sha256: true, kind: true }, orderBy: { path: "asc" } },
      },
    });
  }

  async getApprovedRevision(skillId: string) {
    const skill = await this.prisma.skill.findUnique({
      where: { id: skillId },
      select: { approved_revision_id: true },
    });
    if (!skill?.approved_revision_id) return null;
    // Defense in depth for callers that bypass the normal approval flow. The
    // composite database relation enforces ownership; the status predicate
    // enforces the second half of the current-pointer invariant here too.
    const revision = await this.prisma.skillRevision.findFirst({
      where: {
        id: skill.approved_revision_id,
        skill_id: skillId,
        status: SkillLifecycleStatus.APPROVED,
      },
    });
    if (revision) assertRevisionDigest(revision);
    return revision;
  }

  async updateRevisionContent(
    revisionId: string,
    _data: { content: string; name?: string; description?: string },
  ) {
    const revision = await this.prisma.skillRevision.findUnique({ where: { id: revisionId } });
    if (!revision) throw new Error("Revision not found");
    // A SkillRevision is the immutable identity of its canonical artifact.
    // Callers must allocate a new draft rather than rewriting either snapshot.
    throw new Error("SkillRevision content is immutable; create a new draft revision");
  }
}
