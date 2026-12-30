// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mockApiResponse, mockApiError } from '@/test/mocks/api'
import type { TSkillCreate } from '@/types/skills.types'

const submissionMatrixSource = import.meta.glob('../../test/fixtures/tema-2262-submission-matrix.json', {
  eager: true,
  query: '?raw',
  import: 'default',
}) as Record<string, string>
const SUBMISSION_MATRIX = JSON.parse(
  submissionMatrixSource['../../test/fixtures/tema-2262-submission-matrix.json'],
) as {
  tenantId: string
  selectedTeamId: string
  otherTeamId: string
  skillId: string
  revisionId: string
  submissionId: string
  releaseId: string
  scope: 'team'
  lifecycle: 'in_review'
  submissionStatus: 'pending'
  errorCodes: { forbidden: 403; notFound: 404; conflict: 409; unprocessable: 422 }
}

const mockApi = {
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}

vi.mock('@/services/api', () => ({ default: mockApi }))

const { skillsService } = await import('@/services/skills.service')

beforeEach(() => {
  vi.clearAllMocks()
})

const rawSkill = {
  id: 'sk-1',
  name: 'Code Review',
  scope: 'personal',
  version: '1.0.0',
  is_active: true,
  created_at: '2025-01-01',
  updated_at: '2025-01-02',
  team_id: 'team-1',
  rating_count: 5,
  fork_count: 2,
  install_count: 10,
}

// ---------------------------------------------------------------------------
// skillsService.list
// ---------------------------------------------------------------------------
it('normalizes immutable release provenance, license, compatibility and package hash', async () => {
  mockApi.get.mockResolvedValueOnce({ data: { data: {
    ...rawSkill,
    approved_revision_id: 'revision-1', lifecycle_status: 'approved', is_current: true,
    release: {
      release_id: 'revision-1', version: '1.2.3',
      canonical_hash: 'a'.repeat(64), origin: { url: 'https://example.test/skill', author: 'Ada' },
      license: 'MIT', compatibility: { agents: ['pi'] }, container: { type: 'team', id: 'team-1' },
    },
  } } })

  const result = await skillsService.getById('sk-1')

  expect(result.release).toMatchObject({
    release_id: 'revision-1', canonical_hash: 'a'.repeat(64), license: 'MIT',
    origin: { author: 'Ada' }, compatibility: { agents: ['pi'] }, container: { type: 'team', id: 'team-1' },
  })
})

test('preserves API envelope diagnostics and canonical internal metadata without local defaults', async () => {
  mockApi.get.mockResolvedValueOnce({ data: {
    timestamp: '2026-08-25T10:00:00.000Z', requestId: 'request-2216', correlationId: 'correlation-2216', path: '/api/skills/sk-1', durationMs: 4,
    data: {
      ...rawSkill, author: { id: 'author-1', name: 'Ada' }, owner: { type: 'team', id: 'team-1', name: 'Platform' },
      lifecycle_status: 'published', revision_id: 'release-1', canonical_hash: 'a'.repeat(64),
      origin: { repository: 'org/internal-skills', commit: 'abc123' }, compatibility: { state: 'compatible', runtime: 'codex' },
      release: { release_id: 'release-1', version: '1.2.3', canonical_hash: 'a'.repeat(64), status: 'published' },
    },
  } })

  const skill = await skillsService.getById('sk-1')

  expect(skill).toMatchObject({
    requestId: 'request-2216', owner: { type: 'team', id: 'team-1' }, author: { id: 'author-1', name: 'Ada' },
    revisionId: 'release-1', canonicalHash: 'a'.repeat(64), origin: { repository: 'org/internal-skills' }, compatibility: { state: 'compatible' },
    release: { release_id: 'release-1', canonical_hash: 'a'.repeat(64) },
  })
})

test('preserves the minimal API release projection through list without content or author fallbacks', async () => {
  const release = {
    release_id: 'revision-1', version: '1.2.3', canonical_hash: 'a'.repeat(64),
    origin: null, license: null, compatibility: null, container: { type: 'personal', id: 'user-1' },
  }
  mockApi.get.mockResolvedValueOnce({ data: { data: [
    { ...rawSkill, approved_revision_id: 'revision-1', lifecycle_status: 'approved', is_current: true, release },
  ], total: 1, limit: 20, offset: 0 } })

  const page = await skillsService.listAuthorized({ limit: 20, offset: 0 })

  expect(page.data[0]?.release).toEqual(expect.objectContaining(release))
  expect(page.data[0]?.release?.content_hash).toBeUndefined()
  expect(page.data[0]?.release?.author_id).toBeUndefined()
})

describe('skillsService.list', () => {
  it('should return skills with stats', async () => {
    mockApi.get.mockResolvedValueOnce({ data: [rawSkill] })

    const result = await skillsService.list()

    expect(mockApi.get).toHaveBeenCalledWith(expect.stringContaining('officialOnly=false'))
    expect(result.skills).toHaveLength(1)
    expect(result.skills[0].isActive).toBe(true)
    expect(result.skills[0].ratingCount).toBe(5)
    expect(result.stats.total).toBe(1)
    expect(result.stats.personal).toBe(1)
  })

  it('should preserve non-auth server errors for the query error state', async () => {
    const error = mockApiError(500)
    mockApi.get.mockRejectedValueOnce(error)

    await expect(skillsService.list()).rejects.toBe(error)
  })

  it('should propagate authorization and team-context errors', async () => {
    mockApi.get.mockRejectedValueOnce({ response: { status: 403 } })

    await expect(skillsService.list()).rejects.toMatchObject({ response: { status: 403 } })
  })

  it('should pass filter params', async () => {
    mockApi.get.mockResolvedValueOnce({ data: [] })

    await skillsService.list({ scope: 'team', query: 'review', limit: 10 })

    const url = mockApi.get.mock.calls[0][0] as string
    expect(url).toContain('scope=team')
    expect(url).toContain('query=review')
    expect(url).toContain('limit=10')
  })

  it('lists drafts when lifecycle is unrestricted by explicitly opting out of official-only results', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { data: [{ ...rawSkill, lifecycle_status: 'draft', revision_id: 'draft-1', is_current: false }], total: 1, limit: 20, offset: 0 } })

    const page = await skillsService.listAuthorized({ limit: 20, offset: 0 })

    expect(page.data).toHaveLength(1)
    expect(page.data[0]).toMatchObject({ lifecycleStatus: 'draft', isCurrent: false })
    expect(mockApi.get).toHaveBeenCalledWith(expect.stringContaining('officialOnly=false'))
  })

  it('forwards all authorized library filters to the internal API', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { data: [], total: 0, limit: 20, offset: 40 } })

    const page = await skillsService.listAuthorized({
      scope: 'organization', category: 'security', ownerId: 'tenant-1', lifecycle: 'approved', runtime: 'codex', query: 'auth', limit: 20, offset: 40, orderBy: 'updated_at', officialOnly: false,
    })

    expect(page).toEqual({ data: [], total: 0, limit: 20, offset: 40 })

    const url = mockApi.get.mock.calls[0][0] as string
    for (const value of ['scope=organization', 'category=security', 'ownerId=tenant-1', 'lifecycle=approved', 'runtime=codex', 'query=auth', 'limit=20', 'offset=40', 'orderBy=updated_at', 'officialOnly=false']) {
      expect(url).toContain(value)
    }
  })

  it.each(['draft', 'in_review', 'rejected', 'approved', 'deprecated', 'revoked'] as const)(
    'serializes the API lifecycle filter %s without restoring official-only mode',
    async (lifecycle) => {
      mockApi.get.mockResolvedValueOnce({ data: { data: [], total: 0, limit: 20, offset: 0 } })

      await skillsService.listAuthorized({ lifecycle, limit: 20, offset: 0 })

      const url = mockApi.get.mock.calls[0][0] as string
      expect(url).toContain(`lifecycle=${lifecycle}`)
      expect(url).toContain('officialOnly=false')
    },
  )

  it.each(['personal', 'team', 'organization'] as const)(
    'serializes the authorized %s scope without adding an owner/team constraint',
    async (scope) => {
      mockApi.get.mockResolvedValueOnce({ data: { data: [], total: 0, limit: 20, offset: 0 } })

      await skillsService.listAuthorized({ scope, limit: 20, offset: 0 })

      const url = mockApi.get.mock.calls[0][0] as string
      expect(url).toContain(`scope=${scope}`)
      expect(url).not.toContain('ownerId=')
    },
  )

  it('sends the selected team as team_id and keeps the URL without a team unchanged (ALY-156 AC-08)', async () => {
    for (let i = 0; i < 3; i += 1) mockApi.get.mockResolvedValueOnce({ data: { data: [], total: 0, limit: 20, offset: 0 } })

    await skillsService.listAuthorized({ scope: 'team', limit: 20, offset: 0 })
    await skillsService.listAuthorized({ scope: 'team', limit: 20, offset: 0, team_id: 'team-a' })
    await skillsService.listAuthorized({ scope: 'team', limit: 20, offset: 0, team_id: '' })

    const [unscoped, scoped, empty] = mockApi.get.mock.calls.map(([url]) => url as string) as [string, string, string]
    expect(unscoped).toBe('/api/skills?scope=team&orderBy=updated_at&officialOnly=false&limit=20&offset=0&content=true')
    const params = new URLSearchParams(scoped.split('?')[1])
    expect(params.getAll('team_id')).toEqual(['team-a'])
    params.delete('team_id')
    expect(`/api/skills?${params}`).toBe(unscoped)
    expect(empty).toBe(unscoped)
  })

  it('list forwards team_id to the authorized endpoint', async () => {
    mockApi.get.mockResolvedValueOnce({ data: [] })

    await skillsService.list({ team_id: 'team-a' })

    expect(mockApi.get).toHaveBeenCalledWith(expect.stringContaining('team_id=team-a'))
  })
})

// ---------------------------------------------------------------------------
// skillsService.getById
// ---------------------------------------------------------------------------
describe('skillsService.internal-scope-boundary', () => {
  it('transports the legacy scope and preserves the API retirement diagnostic', async () => {
    const retirement = { response: { status: 410, data: { code: 'MARKETPLACE_RETIRED', message: 'The public marketplace was retired; use the internal Skills library.' } } }
    mockApi.get.mockRejectedValueOnce(retirement)
    await expect(skillsService.listAuthorized({ scope: 'marketplace' } as unknown as Parameters<typeof skillsService.listAuthorized>[0])).rejects.toBe(retirement)
    expect(mockApi.get).toHaveBeenCalledWith(expect.stringContaining('scope=marketplace'))
  })
})

describe('skillsService.resolve', () => {
  it('normalizes selected and candidate scope fixtures without changing canonical values', async () => {
    mockApi.get.mockResolvedValueOnce({
      data: {
        data: {
          selected: { ...rawSkill, scope: 'team', team_id: 'team-1' },
          candidates: [
            { ...rawSkill, scope: 'personal', author_id: 'user-1' },
            { ...rawSkill, scope: 'organization', tenant_id: 'tenant-1' },
          ],
          scope: 'team',
          owner: { type: 'team', id: 'team-1' },
          rule: 'team > organization > personal',
          reason: 'selected',
          conflict: false,
        },
      },
    })

    const result = await skillsService.resolve('deploy/team')

    expect(mockApi.get).toHaveBeenCalledWith('/api/skills/resolve/deploy%2Fteam')
    expect(result.selected?.scope).toBe('team')
    expect(result.selected?.teamId).toBe('team-1')
    expect(result.candidates.map((skill) => skill.scope)).toEqual(['personal', 'organization'])
    expect(result.owner).toEqual({ type: 'team', id: 'team-1' })
  })
})

describe('skillsService.getById', () => {
  it('should return a skill', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { data: {
      ...rawSkill,
      approved_revision_id: 'rev-1',
      lifecycle_status: 'draft',
      revision_id: 'rev-2',
      is_current: false,
      revision: { id: 'rev-2', status: 'draft', is_current: false, origin_kind: 'local_file', content_digest: 'draft-digest' },
    } } })

    const result = await skillsService.getById('sk-1')

    expect(mockApi.get).toHaveBeenCalledWith('/api/skills/sk-1')
    expect(result).toMatchObject({
      id: rawSkill.id,
      isActive: true,
      lifecycleStatus: 'draft',
      approvedRevisionId: 'rev-1',
      contentDigest: 'draft-digest',
      originKind: 'local_file',
      isCurrent: false,
    })
  })
})

it('normalizes server-derived release capabilities from the real API payload', async () => {
  mockApi.get.mockResolvedValueOnce({ data: { data: {
    ...rawSkill,
    approved_revision_id: 'revision-1',
    approved_revision: { id: 'revision-1', status: 'approved' },
    lifecycle_status: 'approved',
    capabilities: {
      createRelease: true,
      publish_release: true,
      deprecateRelease: false,
      revoke_release: false,
    },
  } } })

  const result = await skillsService.getById('sk-1')

  expect(result.capabilities).toMatchObject({
    createRelease: true,
    publishRelease: true,
    deprecateRelease: false,
    revokeRelease: false,
  })
})

// ---------------------------------------------------------------------------
// skillsService.create / update / delete
// ---------------------------------------------------------------------------
describe('skillsService.current-flag-safety', () => {
  it('does not infer a draft as current when is_current is absent', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { data: {
      ...rawSkill,
      approved_revision_id: 'rev-2',
      revision_id: 'rev-2',
      lifecycle_status: 'draft',
      revision: { id: 'rev-2', status: 'draft' },
    } } })

    const result = await skillsService.getById('sk-1')

    expect(result.isCurrent).toBe(false)
    expect(result.approvedRevisionId).toBe('rev-2')
  })
})

describe('skillsService.listRevisions', () => {
  it('normalizes revision history and preserves current pointer semantics', async () => {
    mockApi.get.mockResolvedValueOnce({
      data: [
        { id: 'rev-2', skill_id: 'sk-1', revision_number: 2, status: 'draft', origin_kind: 'local_file', content_digest: 'draft-digest', is_current: false },
        { id: 'rev-1', skill_id: 'sk-1', revision_number: 1, status: 'approved', origin_kind: 'local_file', content_digest: 'approved-digest', is_current: true },
      ],
    })

    const result = await skillsService.listRevisions('sk-1')

    expect(mockApi.get).toHaveBeenCalledWith('/api/skills/sk-1/revisions')
    expect(result).toMatchObject([
      { id: 'rev-2', revisionNumber: 2, status: 'draft', originKind: 'local_file', isCurrent: false },
      { id: 'rev-1', revisionNumber: 1, status: 'approved', originKind: 'local_file', isCurrent: true },
    ])
  })
})

describe('skillsService.submissions', () => {
  const submission = {
    submission_id: 'submission-1',
    skill_id: 'skill-1',
    revision_id: 'revision-1',
    version: '1.0.0',
    author_id: 'author-1',
    submitter_id: 'submitter-1',
    owner_id: 'team-1',
    tenant_id: 'tenant-1',
    team_id: 'team-1',
    scope: 'team',
    content_digest: 'sha256:digest',
    content: '# Skill',
    submitted_at: '2026-08-20T10:00:00Z',
    decided_at: null,
    decided_by: null,
    comment: 'Please review',
    decision_comment: null,
    status: 'pending',
  } as const

  it('submits the cross-repository matrix payload without publication fields', async () => {
    expect(SUBMISSION_MATRIX.releaseId).toBe(SUBMISSION_MATRIX.revisionId)
    expect(SUBMISSION_MATRIX.lifecycle).toBe('in_review')
    expect(SUBMISSION_MATRIX.submissionStatus).toBe('pending')
    mockApi.post.mockResolvedValueOnce({ data: {
      ...submission,
      submission_id: SUBMISSION_MATRIX.submissionId,
      skill_id: SUBMISSION_MATRIX.skillId,
      revision_id: SUBMISSION_MATRIX.releaseId,
      tenant_id: SUBMISSION_MATRIX.tenantId,
      team_id: SUBMISSION_MATRIX.otherTeamId,
      scope: SUBMISSION_MATRIX.scope,
      status: SUBMISSION_MATRIX.submissionStatus,
    } })

    const result = await skillsService.submitForReview(SUBMISSION_MATRIX.skillId, {
      revisionId: SUBMISSION_MATRIX.releaseId,
      scope: SUBMISSION_MATRIX.scope,
      tenantId: SUBMISSION_MATRIX.tenantId,
      teamId: SUBMISSION_MATRIX.otherTeamId,
      comment: 'Please review',
    })

    expect(mockApi.post).toHaveBeenCalledWith(`/api/skills/${SUBMISSION_MATRIX.skillId}/submissions`, {
      revisionId: SUBMISSION_MATRIX.releaseId,
      scope: SUBMISSION_MATRIX.scope,
      tenantId: SUBMISSION_MATRIX.tenantId,
      teamId: SUBMISSION_MATRIX.otherTeamId,
      comment: 'Please review',
    })
    expect(result).toMatchObject({
      submission_id: SUBMISSION_MATRIX.submissionId,
      skill_id: SUBMISSION_MATRIX.skillId,
      revision_id: SUBMISSION_MATRIX.releaseId,
      team_id: SUBMISSION_MATRIX.otherTeamId,
      status: SUBMISSION_MATRIX.submissionStatus,
    })
    expect(result.status).toBe('pending')
  })

  it('normalizes and retrieves the matrix submission by immutable submission id', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { data: {
      ...submission,
      submission_id: SUBMISSION_MATRIX.submissionId,
      skill_id: SUBMISSION_MATRIX.skillId,
      revision_id: SUBMISSION_MATRIX.releaseId,
      team_id: SUBMISSION_MATRIX.otherTeamId,
      status: 'approved',
    } } })

    const result = await skillsService.getSubmission(SUBMISSION_MATRIX.skillId, SUBMISSION_MATRIX.submissionId)

    expect(mockApi.get).toHaveBeenCalledWith(`/api/skills/${SUBMISSION_MATRIX.skillId}/submissions/${SUBMISSION_MATRIX.submissionId}`)
    expect(result).toMatchObject({
      submission_id: SUBMISSION_MATRIX.submissionId,
      revision_id: SUBMISSION_MATRIX.releaseId,
      status: 'approved',
      team_id: SUBMISSION_MATRIX.otherTeamId,
    })
  })

  it.each(Object.values(SUBMISSION_MATRIX.errorCodes))('preserves API submission error %s', async (status) => {
    const error = mockApiError(status)
    mockApi.post.mockRejectedValueOnce(error)
    await expect(skillsService.submitForReview(SUBMISSION_MATRIX.skillId, {
      revisionId: SUBMISSION_MATRIX.releaseId,
      scope: SUBMISSION_MATRIX.scope,
      tenantId: SUBMISSION_MATRIX.tenantId,
      teamId: SUBMISSION_MATRIX.otherTeamId,
    })).rejects.toBe(error)
  })

  it.each(Object.values(SUBMISSION_MATRIX.errorCodes))('preserves API submission read error %s', async (status) => {
    const error = mockApiError(status)
    mockApi.get.mockRejectedValueOnce(error)
    await expect(skillsService.getSubmission(
      SUBMISSION_MATRIX.skillId,
      SUBMISSION_MATRIX.submissionId,
    )).rejects.toBe(error)
  })
})

describe('skillsService.submission-decisions', () => {
  const approvedDecision = {
    submission_id: SUBMISSION_MATRIX.submissionId,
    skill_id: SUBMISSION_MATRIX.skillId,
    revision_id: SUBMISSION_MATRIX.releaseId,
    submission: {
      submission_id: SUBMISSION_MATRIX.submissionId,
      skill_id: SUBMISSION_MATRIX.skillId,
      revision_id: SUBMISSION_MATRIX.releaseId,
      version: '1.0.0',
      author_id: 'author-1',
      submitter_id: 'submitter-1',
      owner_id: SUBMISSION_MATRIX.otherTeamId,
      tenant_id: SUBMISSION_MATRIX.tenantId,
      team_id: SUBMISSION_MATRIX.otherTeamId,
      scope: SUBMISSION_MATRIX.scope,
      content_digest: 'sha256:digest',
      content: '# Skill',
      submitted_at: '2026-08-20T10:00:00Z',
      decided_at: '2026-08-21T10:00:00Z',
      decided_by: 'decider-1',
      comment: 'Please review',
      decision_comment: 'Looks good',
      status: 'approved',
      lifecycle_status: 'approved',
    },
    author_id: 'author-1',
    decider_id: 'decider-1',
    decided_at: '2026-08-21T10:00:00Z',
    decision: 'approve',
    result: 'approved',
    comment: 'Looks good',
    release_id: SUBMISSION_MATRIX.releaseId,
    version: '1.0.0',
    published_at: '2026-08-21T10:00:00Z',
    release: {
      release_id: SUBMISSION_MATRIX.releaseId,
      version: '1.0.0',
      published_at: '2026-08-21T10:00:00Z',
    },
  } as const

  it('posts an approval decision to the submission decision endpoint', async () => {
    mockApi.post.mockResolvedValueOnce({ data: { data: approvedDecision } })

    const result = await skillsService.decideSubmission(SUBMISSION_MATRIX.submissionId, {
      decision: 'approved',
      comment: 'Looks good',
      version: '1.0.0',
    })

    expect(mockApi.post).toHaveBeenCalledWith(
      `/api/skills/submissions/${SUBMISSION_MATRIX.submissionId}/decision`,
      { decision: 'approved', comment: 'Looks good', version: '1.0.0' },
    )
    expect(result).toMatchObject({
      submission_id: SUBMISSION_MATRIX.submissionId,
      skill_id: SUBMISSION_MATRIX.skillId,
      revision_id: SUBMISSION_MATRIX.releaseId,
      author_id: 'author-1',
      decider_id: 'decider-1',
      decided_at: '2026-08-21T10:00:00Z',
      decision: 'approve',
      result: 'approved',
      comment: 'Looks good',
      release_id: SUBMISSION_MATRIX.releaseId,
      version: '1.0.0',
      published_at: '2026-08-21T10:00:00Z',
    })
    expect(result.release).toEqual({
      release_id: SUBMISSION_MATRIX.releaseId,
      version: '1.0.0',
      published_at: '2026-08-21T10:00:00Z',
    })
    expect(result.release?.release_id).toBe(SUBMISSION_MATRIX.releaseId)
    expect(result.submission).toMatchObject({
      submission_id: SUBMISSION_MATRIX.submissionId,
      team_id: SUBMISSION_MATRIX.otherTeamId,
      scope: 'team',
      status: 'approved',
      decided_by: 'decider-1',
    })
  })

  it('posts a rejection with comment and no release fields', async () => {
    const rejectedDecision = {
      ...approvedDecision,
      submission: { ...approvedDecision.submission, status: 'rejected', lifecycle_status: 'rejected' },
      decision: 'reject',
      result: 'rejected',
      comment: 'Missing security guidance',
      release_id: null,
      published_at: null,
      release: null,
    }
    mockApi.post.mockResolvedValueOnce({ data: rejectedDecision })

    const result = await skillsService.decideSubmission(SUBMISSION_MATRIX.submissionId, {
      decision: 'rejected',
      comment: 'Missing security guidance',
    })

    expect(mockApi.post).toHaveBeenCalledWith(
      `/api/skills/submissions/${SUBMISSION_MATRIX.submissionId}/decision`,
      { decision: 'rejected', comment: 'Missing security guidance' },
    )
    expect(result.result).toBe('rejected')
    expect(result.release).toBeNull()
    expect(result.release_id).toBeNull()
    expect(result.published_at).toBeNull()
    expect(result.comment).toBe('Missing security guidance')
  })

  it.each(Object.values(SUBMISSION_MATRIX.errorCodes))('preserves API decision error %s without false success', async (status) => {
    const error = mockApiError(status)
    mockApi.post.mockRejectedValueOnce(error)

    await expect(skillsService.decideSubmission(SUBMISSION_MATRIX.submissionId, {
      decision: 'approved',
      comment: 'Looks good',
    })).rejects.toBe(error)
  })

  it('retrieves the recorded decision through the stable GET contract', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { data: approvedDecision } })

    const result = await skillsService.getSubmissionDecision(
      SUBMISSION_MATRIX.skillId,
      SUBMISSION_MATRIX.submissionId,
    )

    expect(mockApi.get).toHaveBeenCalledWith(
      `/api/skills/${SUBMISSION_MATRIX.skillId}/submissions/${SUBMISSION_MATRIX.submissionId}/decision`,
    )
    expect(result).toMatchObject({
      submission_id: SUBMISSION_MATRIX.submissionId,
      decider_id: 'decider-1',
      result: 'approved',
      release_id: SUBMISSION_MATRIX.releaseId,
    })
    expect(result.release?.version).toBe('1.0.0')
  })

  it('retrieves a rejection decision with a null release', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { data: {
      ...approvedDecision,
      decision: 'reject',
      result: 'rejected',
      release_id: null,
      published_at: null,
      release: null,
    } } })

    const result = await skillsService.getSubmissionDecision(
      SUBMISSION_MATRIX.skillId,
      SUBMISSION_MATRIX.submissionId,
    )

    expect(result.result).toBe('rejected')
    expect(result.release).toBeNull()
  })

  it.each(Object.values(SUBMISSION_MATRIX.errorCodes))('preserves API decision read error %s', async (status) => {
    const error = mockApiError(status)
    mockApi.get.mockRejectedValueOnce(error)

    await expect(skillsService.getSubmissionDecision(
      SUBMISSION_MATRIX.skillId,
      SUBMISSION_MATRIX.submissionId,
    )).rejects.toBe(error)
  })
})

describe('skillsService.create', () => {
  it('should create a skill', async () => {
    mockApi.post.mockResolvedValueOnce({ data: { data: rawSkill } })

    const payload: TSkillCreate = {
      scope: 'personal',
      category: 'backend',
      name: 'Code Review',
      content: '',
    }
    const result = await skillsService.create(payload)

    expect(mockApi.post).toHaveBeenCalledWith('/api/skills', payload)
    expect(result).toMatchObject({ id: rawSkill.id, lifecycleStatus: 'draft', originKind: 'manual' })
  })
})

describe('skillsService.personal-contract', () => {
  it('creates personal skills with a server-owned personal scope', async () => {
    mockApi.post.mockResolvedValueOnce({ data: { data: rawSkill } })

    await skillsService.createPersonal({ name: 'Personal', content: '', category: 'other' })

    expect(mockApi.post).toHaveBeenCalledWith('/api/skills', expect.objectContaining({ scope: 'personal' }))
  })

  it('imports a batch of personal files through the atomic API endpoint', async () => {
    mockApi.post.mockResolvedValueOnce({ data: { data: [rawSkill] } })

    const result = await skillsService.importPersonalFiles([{ path: 'SKILL.md', content: '# Skill' }])

    expect(mockApi.post).toHaveBeenCalledWith('/api/skills/import/file', {
      files: [{ path: 'SKILL.md', content: '# Skill' }],
    })
    expect(result[0]?.id).toBe(rawSkill.id)
  })
})

describe('skillsService.write-scope-boundary', () => {
  it('rejects marketplace writes before making an API request', async () => {
    const legacyPayload = { scope: 'marketplace' } as unknown as TSkillCreate
    await expect(skillsService.create(legacyPayload)).rejects.toThrow(/scope/i)
    expect(mockApi.post).not.toHaveBeenCalled()
  })
})

describe('skillsService.update', () => {
  it('should update a skill', async () => {
    mockApi.patch.mockResolvedValueOnce({ data: { data: { ...rawSkill, name: 'Updated' } } })

    const result = await skillsService.update('sk-1', { name: 'Updated' })

    expect(result.name).toBe('Updated')
    expect(result.lifecycleStatus).toBe('draft')
    expect(result.approvedRevisionId).toBeNull()
  })
})

describe('skillsService.delete', () => {
  it('should delete a skill', async () => {
    mockApi.delete.mockResolvedValueOnce({})
    await skillsService.delete('sk-1')
    expect(mockApi.delete).toHaveBeenCalledWith('/api/skills/sk-1')
  })
})

// ---------------------------------------------------------------------------
// skillsService.fork / export
// ---------------------------------------------------------------------------
describe('skillsService.fork', () => {
  it('should fork a skill', async () => {
    mockApi.post.mockResolvedValueOnce({ data: { data: { ...rawSkill, id: 'sk-2' } } })

    const result = await skillsService.fork('sk-1', { scope: 'personal', slug: 'review-copy' })

    expect(mockApi.post).toHaveBeenCalledWith('/api/skills/sk-1/fork', { scope: 'personal', slug: 'review-copy' })
    expect(result.id).toBe('sk-2')
    expect(result.lifecycleStatus).toBe('draft')
    expect(result.originKind).toBe('manual')
  })
})

describe('skillsService.forkPersonal', () => {
  it('forks only to personal from an explicit release and preserves resource metadata', async () => {
    mockApi.post.mockResolvedValueOnce({ data: { data: {
      ...rawSkill,
      id: 'sk-2',
      scope: 'personal',
      lifecycle_status: 'draft',
      forked_from: { id: 'sk-1', name: 'Source skill' },
      source_release: { id: 'release-1', version: '2.0.0', content_digest: 'sha256:source' },
      owner: { type: 'personal', id: 'user-1' },
    } } })

    const result = await skillsService.forkPersonal('sk-1', 'release-1', 'Personal copy')

    expect(mockApi.post).toHaveBeenCalledWith('/api/skills/sk-1/fork', {
      scope: 'personal',
      source_release_id: 'release-1',
      name: 'Personal copy',
    })
    expect(result).toMatchObject({
      id: 'sk-2',
      scope: 'personal',
      lifecycleStatus: 'draft',
      forkedFrom: { id: 'sk-1', name: 'Source skill' },
      sourceRelease: { id: 'release-1', version: '2.0.0', contentDigest: 'sha256:source' },
      owner: { type: 'personal', id: 'user-1' },
    })
  })

  it.each([
    undefined,
    {},
    { data: {} },
    { data: { scope: 'personal', version: '2.0.0', lifecycle_status: 'draft' } },
    { data: {
      scope: 'personal', version: '2.0.0', lifecycle_status: 'draft',
      forkedFrom: { id: 'sk-1' }, owner: { type: 'personal', id: 'user-1' },
      sourceRelease: { id: 'release-1', version: '2.0.0', contentDigest: '' },
    } },
    { data: {
      scope: 'personal', version: '2.0.0', lifecycle_status: 'draft',
      forkedFrom: { id: 'sk-1' }, owner: { type: 'personal' },
      sourceRelease: { id: 'release-1', version: '2.0.0', contentDigest: 'sha256:source' },
    } },
  ])('rejects malformed 2xx payloads: %j', async (payload) => {
    mockApi.post.mockResolvedValueOnce({ data: payload })

    await expect(skillsService.forkPersonal('sk-1', 'release-1')).rejects.toThrow(
      /Invalid personal skill fork response/,
    )
  })

  it('forwards API authorization and release errors', async () => {
    const error = mockApiError(403)
    mockApi.post.mockRejectedValueOnce(error)

    await expect(skillsService.forkPersonal('sk-1', 'release-1')).rejects.toBe(error)
  })
})

describe('skillsService.exportSkill', () => {
  it('exports a supported skill format as text', async () => {
    mockApi.get.mockResolvedValueOnce({ data: '# Skill content' })

    const result = await skillsService.exportSkill('sk-1', 'codex')

    expect(mockApi.get).toHaveBeenCalledWith('/api/skills/sk-1/export/codex', { responseType: 'text' })
    expect(result).toBe('# Skill content')
  })

  it('JSON-stringifies a non-string response for a supported format', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { name: 'Skill' } })

    const result = await skillsService.exportSkill('sk-1', 'gemini')

    expect(result).toBe('{"name":"Skill"}')
  })
})

describe('skillsService.exportMerged', () => {
  it('exports supported merged skill content', async () => {
    mockApi.get.mockResolvedValueOnce({ data: 'merged content' })

    const result = await skillsService.exportMerged('opencode')

    expect(mockApi.get).toHaveBeenCalledWith(
      '/api/skills/export/merged?format=opencode&officialOnly=true',
      { responseType: 'text' },
    )
    expect(result).toBe('merged content')
  })
})

// ---------------------------------------------------------------------------
// skillsService.importFromGithub / rate
// ---------------------------------------------------------------------------
describe('skillsService.importFromGithub', () => {
  it('should import from GitHub', async () => {
    mockApi.post.mockResolvedValueOnce({ data: [rawSkill] })

    const result = await skillsService.importFromGithub({ url: 'https://github.com/...' } as Parameters<typeof skillsService.importFromGithub>[0])

    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ id: rawSkill.id, lifecycleStatus: 'draft', originKind: 'manual' })
  })
})

describe('skillsService.reopenRevision', () => {
  it('reopens a rejected revision through the lifecycle endpoint', async () => {
    mockApi.post.mockResolvedValueOnce({ data: { data: { id: 'rev-2', status: 'draft' } } })

    const result = await skillsService.reopenRevision('sk-1', 'rev-1')

    expect(mockApi.post).toHaveBeenCalledWith('/api/skills/sk-1/revisions/rev-1/reopen')
    expect(result).toMatchObject({ id: 'rev-2', status: 'draft' })
  })

  it('normalizes the snake_case revision payload', async () => {
    mockApi.post.mockResolvedValueOnce({
      data: {
        data: {
          id: 'rev-3', skill_id: 'sk-1', status: 'draft', content_digest: 'abc', origin_kind: 'github',
          source_repo: 'org/repo', source_path: 'skills/x', source_branch: 'main', source_commit: 'c0ffee',
          source_url: 'https://github.com/org/repo', name: 'X', content: 'body',
        },
      },
    })

    const result = await skillsService.reopenRevision('sk-1', 'rev-1')

    expect(result).toMatchObject({
      id: 'rev-3', skillId: 'sk-1', contentDigest: 'abc', originKind: 'github', sourceRepo: 'org/repo',
      sourcePath: 'skills/x', sourceBranch: 'main', sourceCommit: 'c0ffee', sourceUrl: 'https://github.com/org/repo',
      name: 'X', content: 'body', isCurrent: false,
    })
  })
})

describe('skillsService.lifecycle', () => {
  it('posts mandatory reasons for archive and revoke and reads the audit transition', async () => {
    const transition = { skill_id: 'sk-1', previous_state: 'published', state: 'revoked', actor_id: 'admin-1', resource: 'skills/sk-1', reason: 'Compromised', timestamp: '2026-09-01T00:00:00Z' }
    mockApi.post.mockResolvedValueOnce({ data: { data: transition } }).mockResolvedValueOnce({ data: { data: transition } })
    mockApi.get.mockResolvedValueOnce({ data: { data: transition } })
    await expect(skillsService.archive('sk-1', 'Compromised')).resolves.toEqual(transition)
    await expect(skillsService.revoke('sk-1', 'Compromised')).resolves.toEqual(transition)
    await expect(skillsService.getLifecycle('sk-1')).resolves.toEqual(transition)
    expect(mockApi.post).toHaveBeenNthCalledWith(1, '/api/skills/sk-1/archive', { reason: 'Compromised' })
    expect(mockApi.post).toHaveBeenNthCalledWith(2, '/api/skills/sk-1/revoke', { reason: 'Compromised' })
    expect(mockApi.get).toHaveBeenCalledWith('/api/skills/sk-1/lifecycle')
  })
})

describe('skillsService.editor grants', () => {
  const grant = {
    id: 'grant-1', skill_id: 'sk-1', user_id: 'user-2', granted_by: 'manager-1',
    created_at: '2026-09-01T00:00:00Z',
  }

  it('uses the maintainers compatibility route and normalizes editor grant metadata', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { data: [grant] } })
    mockApi.post.mockResolvedValueOnce({ data: { data: grant } })
    mockApi.delete.mockResolvedValueOnce({ data: { data: { ...grant, revoked_by: 'manager-1', revoked_at: '2026-09-02T00:00:00Z' } } })

    await expect(skillsService.listGrants('sk-1')).resolves.toEqual([expect.objectContaining({
      subject_id: 'user-2', role: 'editor', elevated_action: 'skills:manage', container_id: 'sk-1',
    })])
    await expect(skillsService.grant('sk-1', 'user-2')).resolves.toMatchObject({ subject_id: 'user-2', role: 'editor' })
    await expect(skillsService.revokeGrant('sk-1', 'user-2')).resolves.toMatchObject({ revoked_by: 'manager-1' })

    expect(mockApi.get).toHaveBeenCalledWith('/api/skills/sk-1/maintainers')
    expect(mockApi.post).toHaveBeenCalledWith('/api/skills/sk-1/maintainers', { user_id: 'user-2' })
    expect(mockApi.delete).toHaveBeenCalledWith('/api/skills/sk-1/maintainers/user-2')
  })

  it.each([403, 409, 422])('preserves API grant error %s without false success', async (status) => {
    const error = mockApiError(status)
    mockApi.post.mockRejectedValueOnce(error)
    await expect(skillsService.grant('sk-1', 'user-2')).rejects.toBe(error)
  })
})

describe('skillsService.release history', () => {
  it('preserves API history order and normalizes immutable release metadata', async () => {
    mockApi.get.mockResolvedValueOnce({ data: {
      data: [
        { release_id: 'release-2', skill_id: 'sk-1', version: '2.0.0', content_hash: 'sha256:two', status: 'revoked', author_id: 'author-2', created_at: '2026-09-02T00:00:00Z', changelog: 'Security release', reason: 'Compromised', revoked_at: '2026-09-03T00:00:00Z' },
        { release_id: 'release-1', skill_id: 'sk-1', version: '1.0.0', content_hash: 'sha256:one', status: 'approved', author_id: 'author-1', created_at: '2026-09-01T00:00:00Z', changelog: 'Initial release' },
      ], total: 2, limit: 20, offset: 0,
    } })

    const page = await skillsService.listReleases('sk-1', { status: 'revoked', limit: 20, offset: 0 })

    expect(mockApi.get).toHaveBeenCalledWith('/api/skills/sk-1/releases?status=revoked&limit=20&offset=0')
    expect(page).toMatchObject({ total: 2, limit: 20, offset: 0 })
    expect(page.data.map((release) => release.release_id)).toEqual(['release-2', 'release-1'])
    expect(page.data[0]).toMatchObject({ status: 'revoked', changelog: 'Security release', reason: 'Compromised', reason_at: '2026-09-03T00:00:00Z' })
    expect(page.data[1]).toMatchObject({ status: 'approved', content_hash: 'sha256:one', author_id: 'author-1' })
  })

  it('unwraps the global nested API envelope without changing release order', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { data: {
      data: [
        { release_id: 'release-2', skill_id: 'sk-1', version: '2.0.0', content_hash: 'sha256:two', status: 'deprecated', author_id: 'author-2', created_at: '2026-09-02T00:00:00Z', changelog: 'Superseded', reason: 'Replaced' },
        { release_id: 'release-1', skill_id: 'sk-1', version: '1.0.0', content_hash: 'sha256:one', status: 'approved', author_id: 'author-1', created_at: '2026-09-01T00:00:00Z', changelog: 'Initial release' },
      ], total: 2, limit: 20, offset: 0,
    } } })

    const page = await skillsService.listReleases('sk-1')

    expect(page.data.map((release) => release.release_id)).toEqual(['release-2', 'release-1'])
    expect(page.data[0]).toMatchObject({ status: 'deprecated', reason: 'Replaced' })
  })

  it('preserves unauthorized release-history errors instead of returning an empty page', async () => {
    const error = mockApiError(404)
    mockApi.get.mockRejectedValueOnce(error)

    await expect(skillsService.listReleases('sk-1')).rejects.toBe(error)
  })
})

describe('skillsService.release transport', () => {
  const release = {
    id: 'revision-1', skill_id: 'sk-1', version: '2.0.0', content: '# Release',
    content_digest: 'sha256:release', status: 'approved', created_by: 'author-1',
    changelog: 'Release notes', reviewed_at: '2026-09-01T00:00:00Z',
  }

  it('creates, publishes, deprecates, and revokes using the canonical revision release id', async () => {
    mockApi.post.mockResolvedValue({ data: { data: release } })

    const created = await skillsService.createRelease('sk-1', { content: '# Release' })
    const published = await skillsService.publishRelease('sk-1', { releaseId: 'revision-1', version: '2.0.0', changelog: 'Release notes' })
    const deprecated = await skillsService.deprecateRelease('sk-1', { releaseId: 'revision-1', reason: 'Superseded' })
    const revoked = await skillsService.revokeRelease('sk-1', { releaseId: 'revision-1', reason: 'Compromised' })

    for (const value of [created, published, deprecated, revoked]) {
      expect(value).toMatchObject({
        release_id: 'revision-1', skill_id: 'sk-1', version: '2.0.0',
        content_hash: 'sha256:release', status: 'approved', author_id: 'author-1', changelog: 'Release notes',
      })
    }
    expect(mockApi.post).toHaveBeenNthCalledWith(1, '/api/skills/sk-1/revisions', { content: '# Release' })
    expect(mockApi.post).toHaveBeenNthCalledWith(2, '/api/skills/sk-1/revisions/publish', { revisionId: 'revision-1', version: '2.0.0', changelog: 'Release notes' })
    expect(mockApi.post).toHaveBeenNthCalledWith(3, '/api/skills/sk-1/revisions/revision-1/deprecate', { reason: 'Superseded' })
    expect(mockApi.post).toHaveBeenNthCalledWith(4, '/api/skills/sk-1/revisions/revision-1/revoke', { reason: 'Compromised' })
  })

  it('maps the client releaseId to the API revisionId publish contract', async () => {
    mockApi.post.mockResolvedValueOnce({ data: { data: release } })
    await skillsService.publishRelease('sk-1', { releaseId: 'revision-1', version: '2.0.0', changelog: 'Release notes' })
    expect(mockApi.post).toHaveBeenCalledWith('/api/skills/sk-1/revisions/publish', {
      revisionId: 'revision-1', version: '2.0.0', changelog: 'Release notes',
    })
  })

  it.each([403, 409, 422])('preserves API release error %s without false success', async (status) => {
    const error = mockApiError(status)
    mockApi.post.mockRejectedValueOnce(error)
    await expect(skillsService.publishRelease('sk-1', { releaseId: 'revision-1', version: '2.0.0', changelog: 'Release notes' })).rejects.toBe(error)
  })
})

describe('skillsService.distribution rollback', () => {
  const input = { targetReleaseId: 'release-1', runtime: 'codex', runtimeVersion: '1.0.0', allowExperimental: false, target: 'workspace:/repo', observedHash: 'b'.repeat(64), idempotencyKey: 'rollback-1', reason: 'Known-good' }

  it('posts an explicit rollback and preserves pending audit without declaring applied', async () => {
    mockApi.post.mockResolvedValueOnce({ data: { data: { distributionId: 'rollback-1', status: 'pending', ledgerStatus: 'pending', skillId: 'skill-1', releaseId: 'release-1', previousReleaseId: 'release-2', runtime: 'codex', target: 'workspace:/repo', expectedHash: 'a'.repeat(64), baseObservedHash: 'b'.repeat(64), observedHash: null, idempotencyKey: 'rollback-1', actorId: 'actor-1', origin: 'api:rollback', requestedAt: '2026-08-19T12:00:00Z', appliedAt: null, failedAt: null, failureCode: null, diagnostic: null, audit: { actorId: 'actor-1', source: 'api:rollback', fromReleaseId: 'release-2', targetReleaseId: 'release-1', target: 'workspace:/repo', reason: 'Known-good', timestamp: '2026-08-19T12:00:00Z', status: 'pending' } } } })
    const result = await skillsService.requestDistributionRollback('skill-1', input)
    expect(mockApi.post).toHaveBeenCalledWith('/api/skills/skill-1/distributions/rollback', { skillId: 'skill-1', ...input })
    expect(result).toMatchObject({ status: 'pending', releaseId: 'release-1', previousReleaseId: 'release-2', audit: { actorId: 'actor-1', reason: 'Known-good' } })
  })

  it.each([403, 409, 422])('preserves API rollback policy and release error %s', async (status) => {
    const error = mockApiError(status)
    mockApi.post.mockRejectedValueOnce(error)
    await expect(skillsService.requestDistributionRollback('skill-1', input)).rejects.toBe(error)
  })
})

describe('skillsService.compatibility', () => {
  it('forwards a read-only API compatibility query and preserves its audit decision', async () => {
    mockApi.post.mockResolvedValueOnce({ data: { data: {
      release_id: 'release-1', canonical_hash: 'a'.repeat(64), runtime: 'codex', contract_version: '1.0.0',
      state: 'experimental', allowed: false, adapter: 'codex-workspace', adapter_version: '1.0.0',
      limitations: ['Explicit acknowledgement required'], code: 'SKILL_DISTRIBUTION_EXPERIMENTAL_POLICY_REQUIRED', diagnostic: 'Explicit acknowledgement required',
    } } })
    const result = await skillsService.getCompatibility('skill-1', { releaseId: 'release-1', canonicalHash: 'a'.repeat(64), runtime: 'codex', contractVersion: '1.0.0', allowExperimental: false })
    expect(mockApi.post).toHaveBeenCalledWith('/api/skills/skill-1/releases/release-1/compatibility', { canonicalHash: 'a'.repeat(64), runtime: 'codex', contractVersion: '1.0.0', allowExperimental: false })
    expect(result).toMatchObject({ state: 'experimental', allowed: false, releaseId: 'release-1', adapter: 'codex-workspace' })
  })

  it('rejects an unknown compatibility state from transport', async () => {
    mockApi.post.mockResolvedValueOnce({ data: { data: { release_id: 'release-1', canonical_hash: 'a'.repeat(64), runtime: 'codex', contract_version: '1.0.0', state: 'invented', allowed: false } } })
    await expect(skillsService.getCompatibility('skill-1', { releaseId: 'release-1', canonicalHash: 'a'.repeat(64), runtime: 'codex', contractVersion: '1.0.0', allowExperimental: false })).rejects.toThrow('Invalid API compatibility decision')
  })
})

describe('skillsService.distribution update', () => {
  const input = {
    releaseId: 'release-2', runtime: 'codex', target: 'workspace:/repo',
    baseReleaseId: 'release-1', observedHash: 'a'.repeat(64), idempotencyKey: 'request-1',
  }

  it('posts one explicit immutable release update and preserves pending API state', async () => {
    mockApi.post.mockResolvedValueOnce({ data: { data: {
      distributionId: 'distribution-1', status: 'pending', ledgerStatus: 'pending',
      skillId: 'skill-1', releaseId: 'release-2', previousReleaseId: 'release-1',
      runtime: 'codex', target: 'workspace:/repo', expectedHash: 'b'.repeat(64),
      baseObservedHash: 'a'.repeat(64), observedHash: null, idempotencyKey: 'request-1',
      actorId: 'actor-1', origin: 'api', requestedAt: '2026-08-18T12:00:00Z',
      appliedAt: null, failedAt: null, failureCode: null, diagnostic: null,
    } } })

    const result = await skillsService.requestDistributionUpdate('skill-1', input)

    expect(mockApi.post).toHaveBeenCalledWith('/api/skills/skill-1/distributions/update', {
      skillId: 'skill-1', ...input,
    })
    expect(result).toMatchObject({ status: 'pending', releaseId: 'release-2', previousReleaseId: 'release-1' })
  })

  it.each([409, 422])('propagates revoked, deprecated, incompatible, or conflict API error %s', async (status) => {
    const error = mockApiError(status)
    mockApi.post.mockRejectedValueOnce(error)
    await expect(skillsService.requestDistributionUpdate('skill-1', input)).rejects.toBe(error)
  })
})

describe('skillsService simple library mutations', () => {
  it('restores an immutable revision through the restore route and returns the canonical resource', async () => {
    mockApi.post.mockResolvedValueOnce({ data: { data: {
      ...rawSkill,
      content: '# Restored',
      category: 'code_review',
      revision_id: 'revision-restored',
      capabilities: { edit: true, trash: true },
    } } })

    const restored = await skillsService.restoreRevision('sk-1', 'revision-old')

    expect(mockApi.post).toHaveBeenCalledWith('/api/skills/sk-1/revisions/revision-old/restore')
    expect(restored).toMatchObject({
      id: 'sk-1',
      content: '# Restored',
      revisionId: 'revision-restored',
      capabilities: { edit: true, trash: true },
    })
  })

  it('moves a skill to trash without using legacy DELETE semantics', async () => {
    mockApi.post.mockResolvedValueOnce({ data: { data: { id: 'sk-1', is_active: false } } })

    await expect(skillsService.trash('sk-1')).resolves.toEqual({ id: 'sk-1', is_active: false })
    expect(mockApi.post).toHaveBeenCalledWith('/api/skills/sk-1/trash')
    expect(mockApi.delete).not.toHaveBeenCalled()
  })

  it.each([403, 409, 422])('propagates restore and trash API errors (%s)', async (status) => {
    const restoreError = mockApiError(status)
    const trashError = mockApiError(status)
    mockApi.post.mockRejectedValueOnce(restoreError).mockRejectedValueOnce(trashError)

    await expect(skillsService.restoreRevision('sk-1', 'revision-old')).rejects.toBe(restoreError)
    await expect(skillsService.trash('sk-1')).rejects.toBe(trashError)
  })
})
