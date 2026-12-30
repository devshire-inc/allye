import { describe, it, expect, vi, beforeEach } from 'vitest'
import { AxiosError, type AxiosResponse } from 'axios'

const logger = vi.hoisted(() => ({ error: vi.fn() }))
vi.mock('@/services/logger.service', () => ({ Logger: logger }))

const { describeProjectsError, reportUnexpectedProjectsError, GENERIC_ERROR_TITLE } = await import(
  '@/lib/projects/error-messages'
)

function apiError(status: number, code: string, message = 'raw backend text', details: Record<string, unknown> = {}) {
  const err = new AxiosError('Request failed')
  err.response = { status, data: { error: { statusCode: status, message: { code, message, details } } } } as AxiosResponse
  err.config = { url: '/api/specs/ALY-6/submit', method: 'post', headers: {} } as never
  return err
}

beforeEach(() => vi.clearAllMocks())

describe('describeProjectsError', () => {
  it('SPEC_EMPTY_CONTENT → friendly copy + "Edit content" opening the editor', () => {
    const view = describeProjectsError(apiError(422, 'SPEC_EMPTY_CONTENT', 'spec ALY-6 has no content; write it before submitting'), {
      entityKey: 'ALY-6',
      projectKey: 'ALY',
    })
    expect(view.known).toBe(true)
    expect(view.title).toBe('This spec has no content yet. Write it before sending for review.')
    expect(view.title).not.toContain('spec ALY-6 has no content')
    expect(view.action).toEqual({ label: 'Edit content', path: '/projects/ALY/specs/ALY-6?edit=1' })
  })

  it('SPEC_HAS_OPEN_ITEMS → one link per open item (questions to their anchor, markers to their line)', () => {
    const view = describeProjectsError(
      apiError(422, 'SPEC_HAS_OPEN_ITEMS', 'x', {
        open_items: [
          { type: 'question', anchor: 'Q-02', line: 12 },
          { type: 'needs_clarification', line: 41 },
        ],
      }),
      { entityKey: 'ALY-7', projectKey: 'ALY' },
    )
    expect(view.links).toEqual([
      { label: 'Q-02 (line 12)', path: '/projects/ALY/specs/ALY-7#Q-02' },
      { label: '[NEEDS CLARIFICATION] (line 41)', path: '/projects/ALY/specs/ALY-7#clarification-1' },
    ])
  })

  it('TASK_BLOCKED → links to the blocking tasks', () => {
    const view = describeProjectsError(
      apiError(422, 'TASK_BLOCKED', 'x', { blocked_by: [{ id: '1', key: 'ALY-7.1', title: 'API', status: 'in_progress' }] }),
      { entityKey: 'ALY-7.3', projectKey: 'ALY' },
    )
    expect(view.links).toEqual([{ label: 'ALY-7.1 · API (in progress)', path: '/projects/ALY/tasks?task=ALY-7.1' }])
  })

  it('VALIDATION_FAILED → field errors', () => {
    const view = describeProjectsError(
      apiError(400, 'VALIDATION_FAILED', 'Validation failed', { fields: [{ field: 'title', constraints: ['maxLength'], messages: ['title is too long'] }] }),
    )
    expect(view.fields).toEqual({ title: 'title is too long' })
    expect(view.description).toBe('Title: title is too long')
  })

  it('MISSING_PERMISSION / FORBIDDEN_TEAM explain what is missing', () => {
    expect(describeProjectsError(apiError(403, 'MISSING_PERMISSION', 'x', { required: ['projects:update'] })).description).toBe(
      'It needs projects:update. Ask a workspace admin for access.',
    )
    expect(describeProjectsError(apiError(403, 'FORBIDDEN_TEAM')).title).toBe('This belongs to another team.')
  })

  it('unexpected errors get generic copy and are logged with context; known ones are not logged', () => {
    const unknown = new AxiosError('boom')
    unknown.response = { status: 500, data: {}, headers: { 'x-request-id': 'req-1' } } as unknown as AxiosResponse
    unknown.config = { url: '/api/specs/ALY-1', method: 'patch', headers: {} } as never
    const view = describeProjectsError(unknown)
    expect(view.known).toBe(false)
    expect(view.title).toBe(GENERIC_ERROR_TITLE)
    reportUnexpectedProjectsError(unknown, view, { operation: 'spec.update', entityKey: 'ALY-1' })
    expect(logger.error).toHaveBeenCalledWith(
      '[projects] unexpected error',
      unknown,
      expect.objectContaining({ operation: 'spec.update', entityKey: 'ALY-1', status: 500, requestId: 'req-1', url: '/api/specs/ALY-1' }),
    )
    const known = apiError(422, 'SPEC_EMPTY_CONTENT')
    reportUnexpectedProjectsError(known, describeProjectsError(known), {})
    expect(logger.error).toHaveBeenCalledTimes(1)
  })

  it('never derives the project from a (legacy) entity key: links use the given project', () => {
    // Migrated spec TEMA-12 lives in project ALY.
    const view = describeProjectsError(apiError(422, 'SPEC_EMPTY_CONTENT'), { entityKey: 'TEMA-12', projectKey: 'ALY' })
    expect(view.action).toEqual({ label: 'Edit content', path: '/projects/ALY/specs/TEMA-12?edit=1' })
    // Without the project there is no link (instead of a wrong /projects/TEMA/… one).
    const noProject = describeProjectsError(apiError(422, 'SPEC_EMPTY_CONTENT'), { entityKey: 'TEMA-12' })
    expect(noProject.title).toBe('This spec has no content yet. Write it before sending for review.')
    expect(noProject.action).toBeUndefined()
  })

  it('TASK_SPEC_NOT_STARTABLE links the spec of the payload, not a prefix of the task key', () => {
    const view = describeProjectsError(apiError(422, 'TASK_SPEC_NOT_STARTABLE'), {
      entityKey: 'TEMA-40',
      specKey: 'TEMA-12',
      projectKey: 'ALY',
    })
    expect(view.title).toBe('Spec TEMA-12 must be approved before its tasks can start.')
    expect(view.action).toEqual({ label: 'Open spec', path: '/projects/ALY/specs/TEMA-12' })
    expect(describeProjectsError(apiError(422, 'TASK_SPEC_NOT_STARTABLE'), { entityKey: 'TEMA-40' }).title).toBe(
      'The spec must be approved before its tasks can start.',
    )
  })
})
