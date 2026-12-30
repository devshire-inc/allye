// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

const mockApi = {
  get: vi.fn(),
  post: vi.fn(),
}

vi.mock('@/services/api', () => ({ default: mockApi }))

const {
  normalizeSkillResponse,
  skillsService,
} = await import('@/services/skills.service')
const {
  EXPORT_FORMATS,
  SKILL_EXPORT_FORMAT_OPTIONS,
  SKILL_LIFECYCLE_STATES,
  SKILL_LIST_LIFECYCLE_STATES,
  SKILL_SCOPES,
} = await import('@/types/skills.types')

describe('Skills v2 frontend contract', () => {
  it('declares scopes, lifecycle and export formats from their canonical definitions', () => {
    expect(SKILL_SCOPES).toEqual(['personal', 'team', 'organization'])
    expect(SKILL_LIFECYCLE_STATES).toEqual(['draft', 'in_review', 'rejected', 'approved', 'published', 'deprecated', 'archived', 'revoked'])
    expect(SKILL_LIST_LIFECYCLE_STATES).toEqual(['draft', 'in_review', 'rejected', 'approved', 'deprecated', 'revoked'])
    expect(EXPORT_FORMATS).toEqual(['cursor', 'claude', 'copilot', 'windsurf', 'opencode', 'codex', 'gemini'])
    expect(SKILL_EXPORT_FORMAT_OPTIONS.map((option) => option.value)).toEqual(EXPORT_FORMATS)
  })

  it('unwraps the API envelope and preserves canonical metadata and request diagnostics', () => {
    const skill = normalizeSkillResponse({
      timestamp: '2026-08-25T10:00:00.000Z',
      requestId: 'request-2214',
      correlationId: 'correlation-2214',
      path: '/api/skills/skill-1',
      durationMs: 3,
      data: {
        id: 'skill-1',
        name: 'Incident response',
        slug: 'incident-response',
        scope: 'team',
        category: 'security',
        author_id: 'author-1',
        owner: { type: 'team', id: 'team-1' },
        version: '1.2.3',
        lifecycle_status: 'published',
        revision_id: 'release-1',
        canonical_hash: 'a'.repeat(64),
        origin: { repository: 'org/skills', commit: 'abc123' },
        compatibility: { state: 'compatible', runtime: 'codex' },
        release: {
          release_id: 'release-1',
          version: '1.2.3',
          canonical_hash: 'a'.repeat(64),
          status: 'published',
        },
        content: '# Incident response',
        created_at: '2026-08-25T10:00:00.000Z',
        updated_at: '2026-08-25T10:00:00.000Z',
      },
    })

    expect(skill).toMatchObject({
      scope: 'team',
      authorId: 'author-1',
      owner: { type: 'team', id: 'team-1' },
      lifecycleStatus: 'published',
      revisionId: 'release-1',
      canonicalHash: 'a'.repeat(64),
      origin: { repository: 'org/skills', commit: 'abc123' },
      compatibility: { state: 'compatible', runtime: 'codex' },
      requestId: 'request-2214',
      release: { release_id: 'release-1', canonical_hash: 'a'.repeat(64) },
    })
  })

  it('rejects a marketplace DTO before a create request', async () => {
    await expect(skillsService.create({
      scope: 'marketplace',
      category: 'security',
      name: 'No public skill',
      content: '# No public skill',
    } as unknown as Parameters<typeof skillsService.create>[0])).rejects.toThrow(/scope/i)

    expect(mockApi.post).not.toHaveBeenCalled()
  })

  it('treats unsupported export formats as unavailable before any request', async () => {
    await expect(skillsService.exportSkill('skill-1', 'markdown' as unknown as Parameters<typeof skillsService.exportSkill>[1])).rejects.toThrow(/unavailable/i)

    expect(mockApi.get).not.toHaveBeenCalled()
  })
})
