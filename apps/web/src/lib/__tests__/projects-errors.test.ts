// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { AxiosError, type AxiosResponse } from 'axios'
import { extractProjectsError } from '@/lib/projects/errors'

function axiosError(status: number, data: unknown) {
  const err = new AxiosError('Request failed')
  err.response = { status, data } as AxiosResponse
  return err
}

describe('extractProjectsError', () => {
  it('reads { code, message, details } from error.message', () => {
    const err = axiosError(422, {
      error: {
        statusCode: 422,
        message: { code: 'TASK_BLOCKED', message: 'task ALY-7.3 blocked by ALY-7.1 (in_progress)', details: { blocked_by: [] } },
      },
    })
    expect(extractProjectsError(err)).toEqual({
      status: 422,
      code: 'TASK_BLOCKED',
      message: 'task ALY-7.3 blocked by ALY-7.1 (in_progress)',
      details: { blocked_by: [] },
    })
  })

  it('falls back to the generic HTTP message', () => {
    const info = extractProjectsError(axiosError(403, {}))
    expect(info.code).toBeUndefined()
    expect(info.status).toBe(403)
    expect(info.message).toMatch(/permission/i)
  })

  it('handles plain errors', () => {
    expect(extractProjectsError(new Error('boom')).message).toBe('boom')
  })
})
