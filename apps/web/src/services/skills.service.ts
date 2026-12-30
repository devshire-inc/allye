/**
 * Skills Service - Skills API Integration
 * Allye Architecture: Service for communication with backend
 */

import api from './api'
import type {
  TSkill,
  TSkillCreate,
  TSkillUpdate,
  TSkillFork,
  TSkillFilter,
  TSkillData,
  TSkillStats,
  TSkillImport,
  TGithubFileList,
  ExportFormat,
  TSkillRevision,
  SkillLifecycleStatus,
  SkillOriginKind,
  PersonalSkillFileInput,
  SkillPage,
  InternalSkillFilters,
  ForkPersonalInput,
  SkillResource,
  SourceRelease,
  SkillSubmissionView,
  SubmitSkillInput,
  DecideSkillSubmissionInput,
  ReviewDecisionView,
  SkillReleaseView,
  SkillDecisionReleaseView,
  CreateReleaseInput,
  PublishReleaseInput,
  ReleaseLifecycleInput,
  ReleaseHistoryFilters,
  ReleasePageView,
  LifecycleTransition,
  SkillGrant,
  DistributionRequestInput,
  ClaudeExportInput,
  DistributionRemoveInput,
  DistributionUpdateInput,
  SkillDistributionView,
  SkillDistributionStatus,
  SkillDistributionLedgerStatus,
  MultiRuntimeDistributionResult,
  RollbackInput,
  RollbackAuditView,
  CompatibilityQueryInput,
  TSkillCompatibility,
  TrashSkillResult,
} from '@/types/skills.types'
import type { SkillResolution } from '@/types/skill'
import type { CanonicalSkillPackageInput, ValidationResult } from '@/lib/skill-validation'
import { DEFAULT_SKILL_FILTERS, EXPORT_FORMATS, SKILL_SCOPES } from '@/types/skills.types'

function buildQueryString(filters: Partial<TSkillFilter>): string {
  const params = new URLSearchParams()
  if (filters.scope) params.append('scope', filters.scope)
  if (filters.category) params.append('category', filters.category)
  const ownerId = filters.ownerId ?? filters.owner
  if (ownerId) params.append('ownerId', ownerId)
  if (typeof filters.team_id === 'string' && filters.team_id !== '') params.append('team_id', filters.team_id)
  if (filters.lifecycle) params.append('lifecycle', filters.lifecycle)
  if (filters.runtime) params.append('runtime', filters.runtime)
  if (filters.query) params.append('query', filters.query)
  if (filters.orderBy) params.append('orderBy', filters.orderBy)
  if (filters.officialOnly !== undefined) params.append('officialOnly', String(filters.officialOnly))
  params.append('limit', String(filters.limit ?? 50))
  params.append('offset', String(filters.offset ?? 0))
  params.append('content', 'true')
  return params.toString()
}

function calculateStats(skills: TSkill[]): TSkillStats {
  return {
    total: skills.length,
    personal: skills.filter((skill) => skill.scope === 'personal').length,
    team: skills.filter((skill) => skill.scope === 'team').length,
    organization: skills.filter((skill) => skill.scope === 'organization').length,
  }
}

/** Normalize lifecycle revisions and skills from snake_case (backend) to camelCase (frontend). */
function normalizeRevision(raw: Record<string, unknown>): TSkillRevision {
  const origin = (raw.origin as Record<string, unknown> | null | undefined) ?? null
  // The API is authoritative: absent is_current is not evidence of current,
  // especially for legacy/draft payloads. Current can only describe approved.
  const rawStatus = raw.status ?? raw.lifecycle_status ?? raw.lifecycleStatus ?? 'draft'
  const status = rawStatus as SkillLifecycleStatus
  const isCurrent = raw.is_current === true || raw.isCurrent === true
  return {
    ...raw,
    id: String(raw.id ?? raw.revision_id),
    skillId: raw.skill_id ?? raw.skillId,
    revisionNumber: raw.revision_number ?? raw.revisionNumber,
    authorId: raw.author_id ?? raw.authorId ?? raw.created_by ?? raw.createdBy,
    author: isRecord(raw.author) && typeof raw.author.id === 'string' && typeof raw.author.name === 'string'
      ? { id: raw.author.id, name: raw.author.name }
      : undefined,
    status,
    contentDigest: raw.content_digest ?? raw.contentDigest ?? raw.digest ?? origin?.contentDigest ?? null,
    originKind: (raw.origin_kind ?? raw.originKind ?? origin?.kind ?? 'manual') as SkillOriginKind,
    sourceRepo: raw.source_repo ?? raw.sourceRepo ?? origin?.repository ?? null,
    sourcePath: raw.source_path ?? raw.sourcePath ?? origin?.path ?? null,
    sourceBranch: raw.source_branch ?? raw.sourceBranch ?? origin?.branch ?? null,
    sourceCommit: raw.source_commit ?? raw.sourceCommit ?? origin?.commit ?? null,
    sourceUrl: raw.source_url ?? raw.sourceUrl ?? origin?.url ?? null,
    importedAt: raw.imported_at ?? raw.importedAt ?? null,
    createdAt: raw.created_at ?? raw.createdAt,
    updatedAt: raw.updated_at ?? raw.updatedAt,
    submittedAt: raw.submitted_at ?? raw.submittedAt ?? null,
    reviewedAt: raw.reviewed_at ?? raw.reviewedAt ?? null,
    reviewerId: raw.reviewer_id ?? raw.reviewerId ?? null,
    rejectionReason: raw.rejection_reason ?? raw.rejectionReason ?? null,
    isCurrent,
    origin,
  } as TSkillRevision
}

function normalizeSourceRelease(raw: unknown): SourceRelease | null {
  if (!raw || typeof raw !== 'object') return null
  const release = raw as Record<string, unknown>
  const id = release.id ?? release.revision_id ?? release.revisionId
  const version = release.version
  const contentDigest = release.content_digest ?? release.contentDigest ?? release.digest
  if (
    typeof id !== 'string' || !id
    || typeof version !== 'string' || !version
    || typeof contentDigest !== 'string' || !contentDigest
  ) return null
  return { id, version, contentDigest }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeCapabilities(raw: unknown) {
  if (!isRecord(raw)) return undefined
  return {
    ...raw,
    manageGrants: raw.manageGrants ?? raw.manage_grants,
    readLifecycleHistory: raw.readLifecycleHistory ?? raw.read_lifecycle_history,
    createRelease: raw.createRelease ?? raw.create_release,
    publishRelease: raw.publishRelease ?? raw.publish_release,
    deprecateRelease: raw.deprecateRelease ?? raw.deprecate_release,
    revokeRelease: raw.revokeRelease ?? raw.revoke_release,
  }
}

function normalizeSubmission(raw: Record<string, unknown>): SkillSubmissionView {
  return {
    submission_id: String(raw.submission_id ?? raw.submissionId ?? ''),
    skill_id: String(raw.skill_id ?? raw.skillId ?? ''),
    revision_id: String(raw.revision_id ?? raw.revisionId ?? ''),
    version: String(raw.version ?? ''),
    author_id: String(raw.author_id ?? raw.authorId ?? ''),
    submitter_id: String(raw.submitter_id ?? raw.submitterId ?? ''),
    owner_id: String(raw.owner_id ?? raw.ownerId ?? ''),
    tenant_id: String(raw.tenant_id ?? raw.tenantId ?? ''),
    team_id: (raw.team_id ?? raw.teamId ?? null) as string | null,
    scope: raw.scope as SkillSubmissionView['scope'],
    content_digest: String(raw.content_digest ?? raw.contentDigest ?? ''),
    content: String(raw.content ?? ''),
    submitted_at: String(raw.submitted_at ?? raw.submittedAt ?? ''),
    decided_at: (raw.decided_at ?? raw.decidedAt ?? null) as string | null,
    decided_by: (raw.decided_by ?? raw.decidedBy ?? null) as string | null,
    comment: (raw.comment ?? null) as string | null,
    decision_comment: (raw.decision_comment ?? raw.decisionComment ?? null) as string | null,
    status: raw.status as SkillSubmissionView['status'],
  }
}

function normalizeReleaseView(raw: unknown): SkillDecisionReleaseView | null {
  if (!isRecord(raw)) return null
  const releaseId = raw.release_id ?? raw.releaseId
  const version = raw.version
  const publishedAt = raw.published_at ?? raw.publishedAt
  if (typeof releaseId !== 'string' || !releaseId) return null
  if (typeof version !== 'string' || !version) return null
  if (typeof publishedAt !== 'string' || !publishedAt) return null
  return { release_id: releaseId, version, published_at: publishedAt }
}

function normalizeRelease(raw: unknown, skillId: string): SkillReleaseView {
  if (!isRecord(raw)) throw new Error('Invalid skill release response')
  const releaseId = raw.release_id ?? raw.releaseId ?? raw.revision_id ?? raw.revisionId ?? raw.id
  const version = raw.version
  const rawContentHash = raw.content_hash ?? raw.contentHash ?? raw.content_digest ?? raw.contentDigest ?? raw.digest
  const contentHash = typeof rawContentHash === 'string' && rawContentHash ? rawContentHash : undefined
  const rawStatus = raw.lifecycle_status ?? raw.lifecycleStatus ?? raw.status
  const status = typeof rawStatus === 'string' && rawStatus ? rawStatus : undefined
  const rawAuthorId = raw.author_id ?? raw.authorId ?? raw.created_by ?? raw.createdBy
  const authorId = typeof rawAuthorId === 'string' && rawAuthorId ? rawAuthorId : undefined
  // API detail/list release projections intentionally expose the immutable
  // identity, version and package metadata without mutable body/author fields.
  if (typeof releaseId !== 'string' || !releaseId || typeof version !== 'string' || !version) {
    throw new Error('Invalid skill release response')
  }
  return {
    release_id: releaseId,
    skill_id: String(raw.skill_id ?? raw.skillId ?? skillId),
    version,
    content_hash: contentHash,
    canonical_hash: typeof (raw.canonical_hash ?? raw.canonicalHash) === 'string'
      ? String(raw.canonical_hash ?? raw.canonicalHash)
      : (raw.canonical_hash ?? raw.canonicalHash) === null ? null : undefined,
    origin: isRecord(raw.origin) ? raw.origin : raw.origin === null ? null : undefined,
    license: typeof raw.license === 'string' ? raw.license : raw.license === null ? null : undefined,
    compatibility: isRecord(raw.compatibility) ? raw.compatibility : raw.compatibility === null ? null : undefined,
    container: isRecord(raw.container) && typeof raw.container.type === 'string'
      ? { type: raw.container.type, id: typeof raw.container.id === 'string' ? raw.container.id : null, ...(typeof raw.container.name === 'string' ? { name: raw.container.name } : {}) }
      : undefined,
    status: status === undefined ? undefined : status as SkillLifecycleStatus,
    author_id: authorId,
    content: typeof raw.content === 'string' ? raw.content : undefined,
    changelog: typeof raw.changelog === 'string' ? raw.changelog : null,
    reason: typeof raw.reason === 'string' ? raw.reason : typeof raw.revocation_reason === 'string' ? raw.revocation_reason : typeof raw.deprecation_reason === 'string' ? raw.deprecation_reason : null,
    created_at: typeof (raw.created_at ?? raw.createdAt) === 'string' ? String(raw.created_at ?? raw.createdAt) : undefined,
    published_at: typeof (raw.published_at ?? raw.publishedAt ?? raw.reviewed_at ?? raw.reviewedAt) === 'string'
      ? String(raw.published_at ?? raw.publishedAt ?? raw.reviewed_at ?? raw.reviewedAt)
      : null,
    deprecated_at: typeof (raw.deprecated_at ?? raw.deprecatedAt) === 'string' ? String(raw.deprecated_at ?? raw.deprecatedAt) : null,
    revoked_at: typeof (raw.revoked_at ?? raw.revokedAt) === 'string' ? String(raw.revoked_at ?? raw.revokedAt) : null,
    reason_at: typeof (raw.reason_at ?? raw.reasonAt ?? raw.revoked_at ?? raw.revokedAt ?? raw.deprecated_at ?? raw.deprecatedAt) === 'string'
      ? String(raw.reason_at ?? raw.reasonAt ?? raw.revoked_at ?? raw.revokedAt ?? raw.deprecated_at ?? raw.deprecatedAt)
      : null,
  }
}

function isDistributionStatus(value: unknown): value is SkillDistributionStatus {
  return value === 'pending' || value === 'succeeded' || value === 'noop' || value === 'failed' || value === 'conflict' || value === 'blocked'
}

function isLedgerStatus(value: unknown): value is Exclude<SkillDistributionLedgerStatus, null> {
  return value === 'pending' || value === 'applied' || value === 'failed'
}

const SHA_256_HEX = /^[a-fA-F0-9]{64}$/

function distributionString(raw: Record<string, unknown>, key: string): string {
  const value = raw[key]
  if (typeof value !== 'string' || !value) throw new Error('Invalid skill distribution response')
  return value
}

function normalizeRollbackAudit(raw: unknown): RollbackAuditView | undefined {
  if (!isRecord(raw)) return undefined
  const status = raw.status
  if (status !== 'pending' && status !== 'applied' && status !== 'failed') return undefined
  const fields = ['actorId', 'source', 'fromReleaseId', 'targetReleaseId', 'target', 'timestamp'] as const
  if (fields.some((field) => typeof raw[field] !== 'string' || !raw[field])) return undefined
  if (raw.reason !== null && raw.reason !== undefined && typeof raw.reason !== 'string') return undefined
  return { actorId: raw.actorId as string, source: raw.source as string, fromReleaseId: raw.fromReleaseId as string, targetReleaseId: raw.targetReleaseId as string, target: raw.target as string, reason: raw.reason as string | null, timestamp: raw.timestamp as string, status }
}

export function normalizeDistribution(raw: unknown): SkillDistributionView {
  if (!isRecord(raw) || !isDistributionStatus(raw.status)) throw new Error('Invalid skill distribution response')
  const ledgerStatus = raw.ledgerStatus
  if (ledgerStatus !== null && ledgerStatus !== undefined && !isLedgerStatus(ledgerStatus)) {
    throw new Error('Invalid skill distribution response')
  }
  const operationId = typeof raw.operationId === 'string' ? raw.operationId : typeof raw.distributionId === 'string' ? raw.distributionId : null
  const operation = raw.operation === 'export' || raw.operation === 'install' ? raw.operation : 'install'
  const runtime = distributionString(raw, 'runtime')
  const expectedHash = distributionString(raw, 'expectedHash')
  const contentHash = typeof raw.contentHash === 'string' ? raw.contentHash : expectedHash
  if (!SHA_256_HEX.test(expectedHash) || !SHA_256_HEX.test(contentHash) || contentHash.toLowerCase() !== expectedHash.toLowerCase()) {
    throw new Error('Invalid skill distribution response')
  }
  const piPackage = isRecord(raw.evidence) && isRecord(raw.evidence.piPackage)
    && typeof raw.evidence.piPackage.releaseId === 'string' && typeof raw.evidence.piPackage.canonicalHash === 'string'
    && typeof raw.evidence.piPackage.packageSource === 'string' && typeof raw.evidence.piPackage.packageVersion === 'string'
    && typeof raw.evidence.piPackage.packageManifestDigest === 'string' && typeof raw.evidence.piPackage.packageContentDigest === 'string'
    && typeof raw.evidence.piPackage.layoutIdentity === 'string'
    ? { releaseId: raw.evidence.piPackage.releaseId, canonicalHash: raw.evidence.piPackage.canonicalHash, packageSource: raw.evidence.piPackage.packageSource, packageVersion: raw.evidence.piPackage.packageVersion, packageManifestDigest: raw.evidence.piPackage.packageManifestDigest, packageContentDigest: raw.evidence.piPackage.packageContentDigest, layoutIdentity: raw.evidence.piPackage.layoutIdentity }
    : undefined
  const evidence = isRecord(raw.evidence) && typeof raw.evidence.runtime === 'string' && typeof raw.evidence.observedHash === 'string' && typeof raw.evidence.runtimeVersion === 'string' && typeof raw.evidence.verifiedAt === 'string'
    ? { runtime: raw.evidence.runtime, observedHash: raw.evidence.observedHash, runtimeVersion: raw.evidence.runtimeVersion, verifiedAt: raw.evidence.verifiedAt, ...(piPackage ? { piPackage } : {}) }
    : undefined
  if (operation === 'export' && raw.status === 'succeeded') {
    throw new Error('Invalid skill distribution response')
  }
  if (raw.status === 'succeeded' && (!operationId || !evidence || evidence.runtime !== runtime || evidence.observedHash !== expectedHash || !evidence.runtimeVersion || !evidence.verifiedAt || (runtime === 'pi' && (!evidence.piPackage || evidence.piPackage.releaseId !== raw.releaseId || evidence.piPackage.canonicalHash !== expectedHash)))) {
    throw new Error('Invalid skill distribution response')
  }
  return {
    operationId,
    distributionId: typeof raw.distributionId === 'string' ? raw.distributionId : null,
    operation,
    status: raw.status,
    ledgerStatus: isLedgerStatus(ledgerStatus) ? ledgerStatus : null,
    skillId: distributionString(raw, 'skillId'),
    releaseId: distributionString(raw, 'releaseId'),
    version: typeof raw.version === 'string' ? raw.version : undefined,
    previousReleaseId: typeof raw.previousReleaseId === 'string' ? raw.previousReleaseId : null,
    runtime,
    target: distributionString(raw, 'target'),
    expectedHash,
    contentHash,
    baseObservedHash: distributionString(raw, 'baseObservedHash'),
    observedHash: typeof raw.observedHash === 'string' ? raw.observedHash : null,
    idempotencyKey: distributionString(raw, 'idempotencyKey'),
    actorId: distributionString(raw, 'actorId'),
    origin: distributionString(raw, 'origin'),
    requestedAt: typeof raw.requestedAt === 'string' ? raw.requestedAt : null,
    appliedAt: typeof raw.appliedAt === 'string' ? raw.appliedAt : null,
    failedAt: typeof raw.failedAt === 'string' ? raw.failedAt : null,
    failureCode: typeof raw.failureCode === 'string' ? raw.failureCode : null,
    diagnostic: typeof raw.diagnostic === 'string' ? raw.diagnostic : null,
    evidence,
    audit: normalizeRollbackAudit(raw.audit),
    policyReason: typeof (raw.policyReason ?? raw.policy_reason) === 'string' ? String(raw.policyReason ?? raw.policy_reason) : null,
  }
}

function normalizeOptionalRelease(raw: unknown, skillId: string): SkillReleaseView | undefined {
  try {
    return normalizeRelease(raw, skillId)
  } catch {
    return undefined
  }
}

function normalizeDecision(raw: Record<string, unknown>): ReviewDecisionView {
  const submission = isRecord(raw.submission) ? raw.submission : {}
  const result = raw.result === 'approved' ? 'approved' : 'rejected'
  return {
    submission_id: String(raw.submission_id ?? raw.submissionId ?? ''),
    skill_id: String(raw.skill_id ?? raw.skillId ?? ''),
    revision_id: String(raw.revision_id ?? raw.revisionId ?? ''),
    submission: normalizeSubmission(submission),
    author_id: String(raw.author_id ?? raw.authorId ?? ''),
    decider_id: String(raw.decider_id ?? raw.deciderId ?? ''),
    decided_at: String(raw.decided_at ?? raw.decidedAt ?? ''),
    decision: raw.decision === 'approve' ? 'approve' : 'reject',
    result,
    comment: String(raw.comment ?? ''),
    release_id: (raw.release_id ?? raw.releaseId ?? null) as string | null,
    version: String(raw.version ?? ''),
    published_at: (raw.published_at ?? raw.publishedAt ?? null) as string | null,
    release: normalizeReleaseView(raw.release),
  }
}

function requirePersonalForkResource(value: unknown): Record<string, unknown> {
  if (!isRecord(value) || Object.keys(value).length === 0) {
    throw new Error('Invalid personal skill fork response: expected a non-empty resource')
  }

  const sourceRelease = normalizeSourceRelease(value.source_release ?? value.sourceRelease)
  if (!sourceRelease) {
    throw new Error('Invalid personal skill fork response: sourceRelease is required')
  }
  const forkedFrom = value.forked_from ?? value.forkedFrom
  if (!isRecord(forkedFrom) || typeof forkedFrom.id !== 'string' || !forkedFrom.id) {
    throw new Error('Invalid personal skill fork response: forkedFrom is required')
  }
  if (
    !isRecord(value.owner)
    || value.owner.type !== 'personal'
    || typeof value.owner.id !== 'string'
    || !value.owner.id
  ) {
    throw new Error('Invalid personal skill fork response: personal owner is required')
  }
  const lifecycle = value.lifecycle
  const lifecycleStatus = (isRecord(lifecycle) ? lifecycle.status : undefined)
    ?? value.lifecycle_status
    ?? value.lifecycleStatus
    ?? value.status
  if (value.scope !== 'personal' || lifecycleStatus !== 'draft') {
    throw new Error('Invalid personal skill fork response: personal draft lifecycle is required')
  }
  if (typeof value.version !== 'string' || !value.version) {
    throw new Error('Invalid personal skill fork response: version is required')
  }

  return value
}

function assertPersonalForkResource(value: TSkill): asserts value is SkillResource {
  if (
    value.scope !== 'personal'
    || value.lifecycleStatus !== 'draft'
    || !value.sourceRelease?.id
    || !value.sourceRelease.version
    || !value.sourceRelease.contentDigest
    || !value.forkedFrom?.id
    || value.owner?.type !== 'personal'
    || !value.owner.id
  ) {
    throw new Error('Invalid personal skill fork response: normalized resource is incomplete')
  }
}

function normalizeGrant(raw: Record<string, unknown>, skillId: string): SkillGrant {
  const userId = String(raw.user_id ?? raw.userId ?? raw.subject_id ?? raw.subjectId ?? '')
  return {
    ...raw,
    id: typeof raw.id === 'string' ? raw.id : undefined,
    skill_id: String(raw.skill_id ?? raw.skillId ?? skillId),
    user_id: userId,
    subject_id: userId,
    container_id: String(raw.skill_id ?? raw.skillId ?? skillId),
    role: 'editor',
    elevated_action: 'skills:manage',
    granted_by: typeof (raw.granted_by ?? raw.grantedBy) === 'string' ? String(raw.granted_by ?? raw.grantedBy) : undefined,
    granted_at: typeof (raw.granted_at ?? raw.grantedAt ?? raw.created_at ?? raw.createdAt) === 'string'
      ? String(raw.granted_at ?? raw.grantedAt ?? raw.created_at ?? raw.createdAt)
      : undefined,
    created_at: typeof (raw.created_at ?? raw.createdAt) === 'string' ? String(raw.created_at ?? raw.createdAt) : undefined,
    revoked_by: typeof (raw.revoked_by ?? raw.revokedBy) === 'string' ? String(raw.revoked_by ?? raw.revokedBy) : null,
    revoked_at: typeof (raw.revoked_at ?? raw.revokedAt) === 'string' ? String(raw.revoked_at ?? raw.revokedAt) : null,
    code: typeof raw.code === 'string' ? raw.code as SkillGrant['code'] : undefined,
  }
}

function normalizeSkill(raw: Record<string, unknown>, requestId?: string): TSkill {
  if (!SKILL_SCOPES.includes(raw.scope as typeof SKILL_SCOPES[number])) {
    throw new Error('Invalid Skills v2 scope in API response')
  }
  const revision = (raw.revision as Record<string, unknown> | undefined) ?? undefined
  const approvedRevision = (raw.approved_revision as Record<string, unknown> | undefined) ?? undefined
  const origin = (raw.origin as Record<string, unknown> | null | undefined) ?? null
  const approvedRevisionId = (raw.approved_revision_id ?? raw.approvedRevisionId ?? null) as string | null
  const rawLifecycleStatus = raw.lifecycle_status ?? raw.lifecycleStatus ?? revision?.status ?? 'draft'
  const lifecycleStatus = rawLifecycleStatus as SkillLifecycleStatus
  const explicitCurrent = raw.is_current === true || raw.isCurrent === true || revision?.is_current === true || revision?.isCurrent === true
  const isCurrent = explicitCurrent
  const revisions = Array.isArray(raw.revisions)
    ? raw.revisions.map((item) => normalizeRevision(item as Record<string, unknown>))
    : undefined
  return {
    ...raw,
    isActive: raw.is_active ?? raw.isActive ?? true,
    createdAt: raw.created_at ?? raw.createdAt ?? '',
    updatedAt: raw.updated_at ?? raw.updatedAt ?? '',
    teamId: raw.team_id ?? raw.teamId,
    authorId: raw.author_id ?? raw.authorId,
    tenantId: raw.tenant_id ?? raw.tenantId,
    forkedFrom: raw.forked_from ?? raw.forkedFrom,
    forkedFromId: raw.forked_from_id ?? raw.forkedFromId,
    ratingCount: raw.rating_count ?? raw.ratingCount ?? 0,
    forkCount: raw.fork_count ?? raw.forkCount ?? 0,
    installCount: raw.install_count ?? raw.installCount ?? 0,
    downloads: raw.downloads ?? 0,
    rating: raw.rating ?? 0,
    sourceType: raw.source_type ?? raw.sourceType ?? 'custom',
    sourceRepo: raw.source_repo ?? raw.sourceRepo ?? revision?.source_repo ?? origin?.repository ?? null,
    sourcePath: raw.source_path ?? raw.sourcePath ?? revision?.source_path ?? origin?.path ?? null,
    sourceCommit: raw.source_commit ?? raw.sourceCommit ?? revision?.source_commit ?? origin?.commit ?? null,
    sourceUrl: raw.source_url ?? raw.sourceUrl ?? revision?.source_url ?? origin?.url ?? null,
    importedAt: raw.imported_at ?? raw.importedAt ?? revision?.imported_at ?? null,
    supportedAgents: raw.supported_agents ?? raw.supportedAgents ?? [],
    runtimes: raw.runtimes ?? raw.supported_runtimes ?? raw.supportedRuntimes ?? raw.supported_agents ?? [],
    supportedRuntimes: raw.supported_runtimes ?? raw.supportedRuntimes ?? raw.supported_agents ?? [],
    capabilities: normalizeCapabilities(raw.capabilities ?? raw.capability),
    lifecycleStatus,
    revisionId: raw.revision_id ?? raw.revisionId ?? revision?.id ?? null,
    approvedRevisionId,
    approvedStatus: (raw.approved_status ?? raw.approvedStatus ?? approvedRevision?.status ?? null) as SkillLifecycleStatus | null,
    // Never infer current from the approved pointer alone. A malformed or
    // legacy draft must remain non-current when the explicit flag is absent.
    isCurrent,
    is_official: (raw.is_official === true || raw.isOfficial === true) && isCurrent,
    canonicalHash: raw.canonical_hash ?? raw.canonicalHash ?? (isRecord(raw.release) ? raw.release.canonical_hash ?? raw.release.canonicalHash ?? null : null),
    contentDigest: raw.content_digest ?? raw.contentDigest ?? raw.digest ?? revision?.content_digest ?? origin?.contentDigest ?? null,
    originKind: (raw.origin_kind ?? raw.originKind ?? revision?.origin_kind ?? origin?.kind ?? 'manual') as SkillOriginKind,
    sourceBranch: raw.source_branch ?? raw.sourceBranch ?? revision?.source_branch ?? origin?.branch ?? null,
    sourceRelease: normalizeSourceRelease(raw.source_release ?? raw.sourceRelease),
    release: isRecord(raw.release) ? normalizeOptionalRelease(raw.release, String(raw.id ?? '')) : undefined,
    compatibility: isRecord(raw.compatibility) ? raw.compatibility : null,
    requestId,
    revisions,
    origin,
    owner: raw.owner,
    sourceOwner: raw.source_owner ?? raw.sourceOwner,
    sourceAuthor: raw.source_author ?? raw.sourceAuthor,
    team: raw.team,
    tenant: raw.tenant,
  } as unknown as TSkill
}

function assertInternalSkillScope(scope: unknown): asserts scope is InternalSkillFilters['scope'] {
  if (typeof scope !== 'string' || !SKILL_SCOPES.includes(scope as typeof SKILL_SCOPES[number])) {
    throw new Error('Invalid Skills v2 scope: personal, team, or organization is required')
  }
}

function assertSupportedExportFormat(format: string): asserts format is ExportFormat {
  if (!(EXPORT_FORMATS as readonly string[]).includes(format)) {
    throw new Error(`Export format ${format} is unavailable`)
  }
}

function extractSkillPage(data: unknown, filters: Partial<TSkillFilter>): SkillPage {
  const requestId = isRecord(data) && typeof data.requestId === 'string' ? data.requestId : undefined
  if (Array.isArray(data)) {
    return {
      data: data.map((item) => normalizeSkill(item as Record<string, unknown>)),
      total: data.length,
      limit: filters.limit ?? 50,
      offset: filters.offset ?? 0,
      requestId,
    }
  }

  const payload = data && typeof data === 'object' ? data as Record<string, unknown> : {}
  const nested = payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
    ? payload.data as Record<string, unknown>
    : payload
  const items = Array.isArray(nested.data) ? nested.data : Array.isArray(nested.items) ? nested.items : []
  return {
    data: items.map((item) => normalizeSkill(item as Record<string, unknown>)),
    total: typeof nested.total === 'number' ? nested.total : items.length,
    limit: typeof nested.limit === 'number' ? nested.limit : filters.limit ?? 50,
    offset: typeof nested.offset === 'number' ? nested.offset : filters.offset ?? 0,
    requestId,
  }
}

/** Unwraps the API envelope while retaining its diagnostic request identifier. */
export function normalizeSkillResponse(data: unknown): TSkill {
  const requestId = isRecord(data) && typeof data.requestId === 'string' ? data.requestId : undefined
  const raw = isRecord(data) && isRecord(data.data) ? data.data : data
  if (!isRecord(raw)) throw new Error('Invalid skill response')
  return normalizeSkill(raw, requestId)
}

function extractSkills(data: unknown): TSkill[] {
  return extractSkillPage(data, {}).data
}

export const skillsService = {
  // ==================== CRUD ====================

  async list(filters: Partial<TSkillFilter> = {}): Promise<TSkillData> {
    const merged = { ...DEFAULT_SKILL_FILTERS, ...filters }
    const page = await this.listAuthorized(merged)
    return {
      ...page,
      skills: page.data,
      stats: calculateStats(page.data),
      filters: merged,
    }
  },

  async listAuthorized(filters: Partial<InternalSkillFilters> = {}, signal?: AbortSignal): Promise<SkillPage> {
    // Transport legacy persisted scope verbatim so the API is the sole source
    // of the locked 410 diagnostic; do not replace it locally.
    const transportedScope: string | undefined = filters.scope
    if (filters.scope !== undefined && transportedScope !== 'marketplace') assertInternalSkillScope(filters.scope)
    const merged: Partial<InternalSkillFilters> = { ...DEFAULT_SKILL_FILTERS, orderBy: 'updated_at', ...filters }
    const qs = buildQueryString(merged)
    const response = signal
      ? await api.get<unknown>(`/api/skills?${qs}`, { signal })
      : await api.get<unknown>(`/api/skills?${qs}`)
    return extractSkillPage(response.data, merged)
  },

  async getById(id: string): Promise<TSkill> {
    const response = await api.get<{ data?: Record<string, unknown> }>(`/api/skills/${id}`)
    return normalizeSkillResponse(response.data)
  },

  async validateCanonicalPackage(input: CanonicalSkillPackageInput): Promise<ValidationResult> {
    const response = await api.post<{ data?: ValidationResult }>('/api/skills/validate', input)
    return response.data.data ?? (response.data as ValidationResult)
  },

  async create(data: TSkillCreate): Promise<TSkill> {
    assertInternalSkillScope(data.scope)
    const response = await api.post<{ data?: TSkill }>('/api/skills', data)
    const result = (response.data.data ?? response.data) as unknown as Record<string, unknown>
    return normalizeSkill(result)
  },

  async createPersonal(data: Omit<TSkillCreate, 'scope'>): Promise<TSkill> {
    return this.create({ ...data, scope: 'personal' })
  },

  async listPersonal(filters: Partial<TSkillFilter> = {}): Promise<SkillPage> {
    const page = await this.list({ ...filters, scope: 'personal', officialOnly: false })
    return { data: page.data, total: page.total, limit: page.limit, offset: page.offset }
  },

  async getLifecycle(id: string): Promise<LifecycleTransition | null> {
    const response = await api.get<{ data?: LifecycleTransition | null }>(`/api/skills/${id}/lifecycle`)
    return response.data.data ?? response.data as unknown as LifecycleTransition | null
  },

  async archive(id: string, reason: string): Promise<LifecycleTransition> {
    const response = await api.post<{ data?: LifecycleTransition }>(`/api/skills/${id}/archive`, { reason })
    return response.data.data ?? response.data as unknown as LifecycleTransition
  },

  async revoke(id: string, reason: string): Promise<LifecycleTransition> {
    const response = await api.post<{ data?: LifecycleTransition }>(`/api/skills/${id}/revoke`, { reason })
    return response.data.data ?? response.data as unknown as LifecycleTransition
  },

  async update(id: string, data: TSkillUpdate): Promise<TSkill> {    const response = await api.patch<{ data?: Record<string, unknown> }>(`/api/skills/${id}`, data)
    return normalizeSkill((response.data.data ?? response.data) as Record<string, unknown>)
  },

  async delete(id: string): Promise<void> {
    await api.delete(`/api/skills/${id}`)
  },

  async trash(id: string): Promise<TrashSkillResult> {
    const response = await api.post<unknown>(`/api/skills/${id}/trash`)
    const envelope = response.data
    const raw = isRecord(envelope) && isRecord(envelope.data) ? envelope.data : envelope
    if (!isRecord(raw) || typeof raw.id !== 'string' || raw.is_active !== false) {
      throw new Error('Invalid skill trash response')
    }
    return { id: raw.id, is_active: false }
  },

  // `/maintainers` is the API compatibility endpoint for explicit editor grants.
  // Do not infer or enforce authorization here: API errors are the authority.
  async listGrants(skillId: string): Promise<SkillGrant[]> {
    const response = await api.get<unknown>(`/api/skills/${skillId}/maintainers`)
    const envelope = response.data
    const raw = isRecord(envelope) && 'data' in envelope ? envelope.data : envelope
    if (!Array.isArray(raw)) return []
    return raw.filter(isRecord).map((grant) => normalizeGrant(grant, skillId))
  },

  async grant(skillId: string, subjectId: string): Promise<SkillGrant> {
    const response = await api.post<unknown>(`/api/skills/${skillId}/maintainers`, { user_id: subjectId })
    const envelope = response.data
    const raw = isRecord(envelope) && 'data' in envelope ? envelope.data : envelope
    if (!isRecord(raw)) throw new Error('Invalid skill editor grant response')
    return normalizeGrant(raw, skillId)
  },

  async revokeGrant(skillId: string, subjectId: string): Promise<SkillGrant> {
    const response = await api.delete<unknown>(`/api/skills/${skillId}/maintainers/${encodeURIComponent(subjectId)}`)
    const envelope = response.data
    const raw = isRecord(envelope) && 'data' in envelope ? envelope.data : envelope
    if (!isRecord(raw)) throw new Error('Invalid skill editor grant revoke response')
    return normalizeGrant(raw, skillId)
  },

  // ==================== Fork / Export ====================

  async resolve(slug: string): Promise<SkillResolution> {
    const response = await api.get<{ data?: Record<string, unknown> }>(`/api/skills/resolve/${encodeURIComponent(slug)}`)
    const raw: Record<string, unknown> = response.data.data ?? response.data
    return {
      ...raw,
      selected: raw.selected ? normalizeSkill(raw.selected as Record<string, unknown>) : null,
      candidates: Array.isArray(raw.candidates)
        ? raw.candidates.map((item) => normalizeSkill(item as Record<string, unknown>))
        : [],
    } as unknown as SkillResolution
  },

  async fork(id: string, data: TSkillFork): Promise<TSkill> {
    assertInternalSkillScope(data.scope)
    const response = await api.post<{ data?: Record<string, unknown> }>(`/api/skills/${id}/fork`, data)
    return normalizeSkill((response.data.data ?? response.data) as Record<string, unknown>)
  },

  async forkPersonal(skillId: string, releaseId: string, name?: string): Promise<SkillResource> {
    const input: ForkPersonalInput = {
      scope: 'personal',
      sourceReleaseId: releaseId,
      ...(name ? { name } : {}),
    }
    const response = await api.post<{ data?: Record<string, unknown> }>(`/api/skills/${skillId}/fork`, {
      scope: input.scope,
      source_release_id: input.sourceReleaseId,
      ...(input.name ? { name: input.name } : {}),
    })
    const envelope: unknown = response.data
    const raw = isRecord(envelope) && 'data' in envelope ? envelope.data : envelope
    const validated = requirePersonalForkResource(raw)
    const normalized = normalizeSkill(validated)
    assertPersonalForkResource(normalized)
    return normalized
  },

  async exportSkill(id: string, format: ExportFormat): Promise<string> {
    assertSupportedExportFormat(format)
    const response = await api.get<string>(`/api/skills/${id}/export/${format}`, {
      responseType: 'text' as never,
    })
    return typeof response.data === 'string' ? response.data : JSON.stringify(response.data)
  },

  async exportMerged(format: ExportFormat, officialOnly = true): Promise<string> {
    assertSupportedExportFormat(format)
    const response = await api.get<string>(`/api/skills/export/merged?format=${format}&officialOnly=${officialOnly}`, {
      responseType: 'text' as never,
    })
    return typeof response.data === 'string' ? response.data : JSON.stringify(response.data)
  },

  // ==================== Import / Install ====================

  async listGithubFiles(url: string): Promise<TGithubFileList> {
    const response = await api.post<{ data: TGithubFileList }>('/api/skills/import/list', { url })
    return response.data.data
  },

  async importFromGithub(data: TSkillImport): Promise<TSkill[]> {
    if (data.scope) assertInternalSkillScope(data.scope)
    const response = await api.post<TSkill[]>('/api/skills/import', data)
    const result = extractSkills(response.data)
    return result
  },

  async importPersonalGithub(data: Omit<TSkillImport, 'scope'>): Promise<TSkill[]> {
    return this.importFromGithub({ ...data, scope: 'personal' })
  },

  async importPersonalFiles(files: PersonalSkillFileInput[]): Promise<TSkill[]> {
    const response = await api.post<unknown>('/api/skills/import/file', { files })
    return extractSkills(response.data)
  },

  async listReleases(skillId: string, filters: ReleaseHistoryFilters = {}): Promise<ReleasePageView> {
    const params = new URLSearchParams()
    if (filters.status) params.set('status', filters.status)
    params.set('limit', String(filters.limit ?? 20))
    params.set('offset', String(filters.offset ?? 0))
    const response = await api.get<unknown>(`/api/skills/${skillId}/releases?${params.toString()}`)
    const payload = isRecord(response.data) && isRecord(response.data.data)
      ? response.data.data
      : response.data
    if (!isRecord(payload) || !Array.isArray(payload.data) || typeof payload.total !== 'number' || typeof payload.limit !== 'number' || typeof payload.offset !== 'number') {
      throw new Error('Invalid skill release history response')
    }
    return {
      data: payload.data.map((release) => normalizeRelease(release, skillId)),
      total: payload.total,
      limit: payload.limit,
      offset: payload.offset,
    }
  },

  async createRelease(skillId: string, input: CreateReleaseInput): Promise<SkillReleaseView> {
    const response = await api.post<{ data?: Record<string, unknown> }>(`/api/skills/${skillId}/revisions`, input)
    return normalizeRelease(response.data.data ?? response.data, skillId)
  },

  async publishRelease(skillId: string, input: PublishReleaseInput): Promise<SkillReleaseView> {
    const response = await api.post<{ data?: Record<string, unknown> }>(`/api/skills/${skillId}/revisions/publish`, {
      revisionId: input.releaseId,
      version: input.version,
      changelog: input.changelog,
    })
    return normalizeRelease(response.data.data ?? response.data, skillId)
  },

  async deprecateRelease(skillId: string, input: ReleaseLifecycleInput): Promise<SkillReleaseView> {
    const response = await api.post<{ data?: Record<string, unknown> }>(`/api/skills/${skillId}/revisions/${input.releaseId}/deprecate`, { reason: input.reason })
    return normalizeRelease(response.data.data ?? response.data, skillId)
  },

  async revokeRelease(skillId: string, input: ReleaseLifecycleInput): Promise<SkillReleaseView> {
    const response = await api.post<{ data?: Record<string, unknown> }>(`/api/skills/${skillId}/revisions/${input.releaseId}/revoke`, { reason: input.reason })
    return normalizeRelease(response.data.data ?? response.data, skillId)
  },

  async getCompatibility(skillId: string, input: CompatibilityQueryInput): Promise<TSkillCompatibility> {
    const response = await api.post<unknown>(`/api/skills/${skillId}/releases/${input.releaseId}/compatibility`, {
      canonicalHash: input.canonicalHash,
      runtime: input.runtime,
      contractVersion: input.contractVersion,
      allowExperimental: input.allowExperimental,
    })
    const envelope = response.data
    const raw = isRecord(envelope) && isRecord(envelope.data) ? envelope.data : envelope
    const states = new Set<TSkillCompatibility['state']>(['compatible', 'experimental', 'incompatible', 'unsupported', 'unknown'])
    if (!isRecord(raw) || typeof raw.release_id !== 'string' || typeof raw.canonical_hash !== 'string' || typeof raw.runtime !== 'string' || typeof raw.contract_version !== 'string' || typeof raw.state !== 'string' || !states.has(raw.state as TSkillCompatibility['state']) || typeof raw.allowed !== 'boolean') {
      throw new Error('Invalid API compatibility decision')
    }
    return {
      releaseId: raw.release_id,
      canonicalHash: raw.canonical_hash,
      runtime: raw.runtime,
      contractVersion: raw.contract_version,
      state: raw.state as TSkillCompatibility['state'],
      allowed: raw.allowed,
      adapter: typeof raw.adapter === 'string' ? raw.adapter : null,
      adapterVersion: typeof raw.adapter_version === 'string' ? raw.adapter_version : null,
      limitations: Array.isArray(raw.limitations) ? raw.limitations.filter((value): value is string => typeof value === 'string') : [],
      code: typeof raw.code === 'string' ? raw.code : null,
      diagnostic: typeof raw.diagnostic === 'string' ? raw.diagnostic : '',
    }
  },

  async getMultiRuntimeDistributionResults(skillId: string, distributionIds: string[]): Promise<MultiRuntimeDistributionResult> {
    const response = await api.post<unknown>(`/api/skills/${skillId}/distributions/results`, { distributionIds })
    const raw = isRecord(response.data) && isRecord(response.data.data) ? response.data.data : response.data
    if (!isRecord(raw) || !Array.isArray(raw.items) || !isDistributionStatus(raw.aggregate)) throw new Error('Invalid multi-runtime distribution response')
    return { aggregate: raw.aggregate, items: raw.items.map(normalizeDistribution) }
  },

  async requestClaudeExport(skillId: string, input: ClaudeExportInput): Promise<SkillDistributionView> {
    const response = await api.post<unknown>(`/api/skills/${skillId}/distributions/export`, { skillId, ...input })
    const raw = isRecord(response.data) && isRecord(response.data.data) ? response.data.data : response.data
    return normalizeDistribution(raw)
  },

  async requestDistribution(skillId: string, input: DistributionRequestInput): Promise<SkillDistributionView> {
    const response = await api.post<unknown>(`/api/skills/${skillId}/distributions/request`, { skillId, ...input })
    const raw = isRecord(response.data) && isRecord(response.data.data) ? response.data.data : response.data
    return normalizeDistribution(raw)
  },

  async requestDistributionRemove(skillId: string, input: DistributionRemoveInput): Promise<SkillDistributionView> {
    const response = await api.post<unknown>(`/api/skills/${skillId}/distributions/remove`, { skillId, ...input })
    const raw = isRecord(response.data) && isRecord(response.data.data) ? response.data.data : response.data
    return normalizeDistribution(raw)
  },

  async requestDistributionUpdate(skillId: string, input: DistributionUpdateInput): Promise<SkillDistributionView> {
    const response = await api.post<unknown>(`/api/skills/${skillId}/distributions/update`, {
      skillId,
      releaseId: input.releaseId,
      runtime: input.runtime,
      target: input.target,
      baseReleaseId: input.baseReleaseId,
      observedHash: input.observedHash,
      idempotencyKey: input.idempotencyKey,
      runtimeVersion: input.runtimeVersion,
      allowExperimental: input.allowExperimental,
    })
    const envelope = response.data
    const raw = isRecord(envelope) && isRecord(envelope.data) ? envelope.data : envelope
    return normalizeDistribution(raw)
  },

  async requestDistributionRollback(skillId: string, input: RollbackInput): Promise<SkillDistributionView> {
    const response = await api.post<unknown>(`/api/skills/${skillId}/distributions/rollback`, {
      skillId,
      targetReleaseId: input.targetReleaseId,
      runtime: input.runtime,
      runtimeVersion: input.runtimeVersion,
      allowExperimental: input.allowExperimental,
      target: input.target,
      observedHash: input.observedHash,
      idempotencyKey: input.idempotencyKey,
      reason: input.reason,
    })
    const envelope = response.data
    const raw = isRecord(envelope) && isRecord(envelope.data) ? envelope.data : envelope
    return normalizeDistribution(raw)
  },

  async createRevision(id: string, data: { content: string; name?: string; description?: string }): Promise<Record<string, unknown>> {
    const response = await api.post<{ data?: Record<string, unknown> }>(`/api/skills/${id}/revisions`, data)
    return response.data.data ?? response.data
  },

  async listRevisions(skillId: string): Promise<TSkillRevision[]> {
    const response = await api.get<unknown>(`/api/skills/${skillId}/revisions`)
    const payload = response.data
    const rawItems = Array.isArray(payload)
      ? payload
      : payload && typeof payload === 'object' && 'data' in payload && Array.isArray((payload as { data: unknown }).data)
        ? (payload as { data: unknown[] }).data
        : []
    return rawItems.map((item) => normalizeRevision(item as Record<string, unknown>))
  },

  async reopenRevision(skillId: string, revisionId: string): Promise<TSkillRevision> {
    const response = await api.post<{ data?: Record<string, unknown> }>(`/api/skills/${skillId}/revisions/${revisionId}/reopen`)
    // The API returns the snake_case revision row; normalize like every other revision read.
    return normalizeRevision(response.data.data ?? response.data)
  },

  async restoreRevision(skillId: string, revisionId: string): Promise<TSkill> {
    const response = await api.post<unknown>(`/api/skills/${skillId}/revisions/${revisionId}/restore`)
    return normalizeSkillResponse(response.data)
  },

  async submitRevision(skillId: string, revisionId: string): Promise<Record<string, unknown>> {
    const response = await api.post<{ data?: Record<string, unknown> }>(`/api/skills/${skillId}/revisions/${revisionId}/submit`)
    return response.data.data ?? response.data
  },

  async submitForReview(skillId: string, input: SubmitSkillInput): Promise<SkillSubmissionView> {
    const response = await api.post<unknown>(`/api/skills/${skillId}/submissions`, {
      revisionId: input.revisionId,
      scope: input.scope,
      tenantId: input.tenantId,
      ...(input.teamId ? { teamId: input.teamId } : {}),
      ...(input.comment ? { comment: input.comment } : {}),
    })
    const envelope = response.data
    const raw = isRecord(envelope) && 'data' in envelope && isRecord(envelope.data)
      ? envelope.data
      : envelope
    if (!isRecord(raw)) throw new Error('Invalid skill submission response')
    return normalizeSubmission(raw)
  },

  async getSubmission(skillId: string, submissionId: string): Promise<SkillSubmissionView> {
    const response = await api.get<unknown>(`/api/skills/${skillId}/submissions/${submissionId}`)
    const envelope = response.data
    const raw = isRecord(envelope) && 'data' in envelope && isRecord(envelope.data)
      ? envelope.data
      : envelope
    if (!isRecord(raw)) throw new Error('Invalid skill submission response')
    return normalizeSubmission(raw)
  },

  async decideSubmission(submissionId: string, input: DecideSkillSubmissionInput): Promise<ReviewDecisionView> {
    // API errors (403/409/422) propagate unchanged: a failed decision must
    // never surface as a success.
    const response = await api.post<unknown>(`/api/skills/submissions/${submissionId}/decision`, {
      decision: input.decision,
      comment: input.comment,
      ...(input.version ? { version: input.version } : {}),
    })
    const envelope = response.data
    const raw = isRecord(envelope) && 'data' in envelope && isRecord(envelope.data)
      ? envelope.data
      : envelope
    if (!isRecord(raw)) throw new Error('Invalid submission decision response')
    return normalizeDecision(raw)
  },

  async getSubmissionDecision(skillId: string, submissionId: string): Promise<ReviewDecisionView> {
    const response = await api.get<unknown>(`/api/skills/${skillId}/submissions/${submissionId}/decision`)
    const envelope = response.data
    const raw = isRecord(envelope) && 'data' in envelope && isRecord(envelope.data)
      ? envelope.data
      : envelope
    if (!isRecord(raw)) throw new Error('Invalid submission decision response')
    return normalizeDecision(raw)
  },

  async reviewRevision(skillId: string, revisionId: string, decision: 'approve' | 'reject', reason?: string, version?: string): Promise<Record<string, unknown>> {
    const response = await api.post<{ data?: Record<string, unknown> }>(`/api/skills/${skillId}/revisions/${revisionId}/review`, { decision, reason, version })
    return response.data.data ?? response.data
  },

}
