// @vitest-environment node
import { AxiosError, CanceledError } from 'axios'
import { describe, it, expect, vi, afterEach } from 'vitest'

import { RefreshTimeoutError } from '@/lib/token-refresh'
import { Logger } from '@/services/logger.service'
import { FAILURE_COPY } from '../failure-copy'
import {
  extractApiErrorMessage,
  getHttpErrorMessage,
  HTTP_ERROR_MESSAGES,
  FORBIDDEN_MESSAGE,
  isForbiddenError,
  isUnauthorizedError,
  isNotFoundError,
  getApiErrorMessage,
  createApiError,
  type ApiErrorResult,
} from '../http-errors'

// ---------------------------------------------------------------------------
// getHttpErrorMessage
// ---------------------------------------------------------------------------

describe('getHttpErrorMessage', () => {
  it.each([400, 401, 403, 404, 409, 422, 429, 500, 502, 503])(
    'should return mapped message for status %i',
    (status) => {
      expect(getHttpErrorMessage(status)).toBe(HTTP_ERROR_MESSAGES[status])
    },
  )

  it('should return fallback for unknown status code', () => {
    expect(getHttpErrorMessage(418)).toBe(
      'An unexpected error occurred. Please try again.',
    )
  })
})

// ---------------------------------------------------------------------------
// HTTP_ERROR_MESSAGES constant
// ---------------------------------------------------------------------------

describe('HTTP_ERROR_MESSAGES', () => {
  it('should have entries for common status codes', () => {
    const expectedCodes = [400, 401, 403, 404, 409, 422, 429, 500, 502, 503]
    for (const code of expectedCodes) {
      expect(HTTP_ERROR_MESSAGES[code]).toBeDefined()
      expect(typeof HTTP_ERROR_MESSAGES[code]).toBe('string')
    }
  })
})

// ---------------------------------------------------------------------------
// FORBIDDEN_MESSAGE constant
// ---------------------------------------------------------------------------

describe('FORBIDDEN_MESSAGE', () => {
  it('should match the 403 HTTP message', () => {
    expect(FORBIDDEN_MESSAGE).toBe(HTTP_ERROR_MESSAGES[403])
  })
})

// ---------------------------------------------------------------------------
// isForbiddenError / isUnauthorizedError / isNotFoundError
// ---------------------------------------------------------------------------

describe('isForbiddenError', () => {
  it('should return true for 403', () => {
    expect(isForbiddenError({ success: false, status: 403 })).toBe(true)
  })

  it('should return false for other statuses', () => {
    expect(isForbiddenError({ success: false, status: 404 })).toBe(false)
    expect(isForbiddenError({ success: false })).toBe(false)
  })
})

describe('isUnauthorizedError', () => {
  it('should return true for 401', () => {
    expect(isUnauthorizedError({ success: false, status: 401 })).toBe(true)
  })

  it('should return false for other statuses', () => {
    expect(isUnauthorizedError({ success: false, status: 403 })).toBe(false)
  })
})

describe('isNotFoundError', () => {
  it('should return true for 404', () => {
    expect(isNotFoundError({ success: false, status: 404 })).toBe(true)
  })

  it('should return false for other statuses', () => {
    expect(isNotFoundError({ success: false, status: 500 })).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// getApiErrorMessage
// ---------------------------------------------------------------------------

describe('getApiErrorMessage', () => {
  it('should return HTTP message when status is present', () => {
    const result: ApiErrorResult = { success: false, status: 404 }
    expect(getApiErrorMessage(result)).toBe(HTTP_ERROR_MESSAGES[404])
  })

  it('should return backend error message when no status', () => {
    const result: ApiErrorResult = {
      success: false,
      error: 'Custom backend error',
    }
    expect(getApiErrorMessage(result)).toBe('Custom backend error')
  })

  it('should return fallback when neither status nor error', () => {
    const result: ApiErrorResult = { success: false }
    expect(getApiErrorMessage(result)).toBe(
      'An unexpected error occurred. Please try again.',
    )
  })

  it('should use custom fallback message', () => {
    const result: ApiErrorResult = { success: false }
    expect(getApiErrorMessage(result, 'Custom fallback')).toBe(
      'Custom fallback',
    )
  })

  it('should prioritize status over error message', () => {
    const result: ApiErrorResult = {
      success: false,
      status: 500,
      error: 'Some error',
    }
    expect(getApiErrorMessage(result)).toBe(HTTP_ERROR_MESSAGES[500])
  })
})

// ---------------------------------------------------------------------------
// createApiError
// ---------------------------------------------------------------------------

describe('createApiError', () => {
  it('should return an Error with HTTP message', () => {
    const result: ApiErrorResult = { success: false, status: 403 }
    const err = createApiError(result)
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toBe(HTTP_ERROR_MESSAGES[403])
  })

  it('should log context when provided with status', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const result: ApiErrorResult = { success: false, status: 404 }
    createApiError(result, 'delete task')
    expect(spy).toHaveBeenCalledWith(
      expect.stringContaining('[API Error] delete task'),
    )
    spy.mockRestore()
  })

  it('should not log when no context', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const result: ApiErrorResult = { success: false, status: 500 }
    createApiError(result)
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('should not log when no status (even with context)', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const result: ApiErrorResult = { success: false, error: 'Backend err' }
    createApiError(result, 'some context')
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })
})

// ---------------------------------------------------------------------------
// extractApiErrorMessage
// ---------------------------------------------------------------------------

describe('extractApiErrorMessage', () => {
  it('should return joined array message from AxiosError', () => {
    const error = {
      isAxiosError: true,
      response: {
        status: 422,
        data: {
          error: {
            statusCode: 422,
            message: ['Field A is required', 'Field B is invalid'],
          },
        },
      },
    }
    expect(extractApiErrorMessage(error)).toBe(
      'Field A is required; Field B is invalid',
    )
  })

  it('should return string message from AxiosError', () => {
    const error = {
      isAxiosError: true,
      response: {
        status: 400,
        data: {
          error: {
            statusCode: 400,
            message: 'Invalid request body',
          },
        },
      },
    }
    expect(extractApiErrorMessage(error)).toBe('Invalid request body')
  })

  it('should map known validation error codes', () => {
    const error = {
      isAxiosError: true,
      response: {
        status: 400,
        data: {
          error: {
            statusCode: 400,
            message: 'validation.unique_constraint',
          },
        },
      },
    }
    expect(extractApiErrorMessage(error)).toBe(
      'This value already exists. Please use a different one.',
    )
  })

  it('should fall back to HTTP status message', () => {
    const error = {
      isAxiosError: true,
      response: {
        status: 503,
        data: {
          error: {
            statusCode: 503,
          },
        },
      },
    }
    expect(extractApiErrorMessage(error)).toBe(HTTP_ERROR_MESSAGES[503])
  })

  it('should return Error.message for non-Axios errors', () => {
    expect(extractApiErrorMessage(new Error('Something broke'))).toBe(
      'Something broke',
    )
  })

  it('should return 500 fallback for unknown errors', () => {
    expect(extractApiErrorMessage('random string')).toBe(
      HTTP_ERROR_MESSAGES[500],
    )
    expect(extractApiErrorMessage(null)).toBe(HTTP_ERROR_MESSAGES[500])
    expect(extractApiErrorMessage(undefined)).toBe(HTTP_ERROR_MESSAGES[500])
  })

  it('should handle nested data.data.error envelope', () => {
    const error = {
      isAxiosError: true,
      response: {
        status: 400,
        data: {
          data: {
            error: {
              statusCode: 400,
              message: 'Nested error',
            },
          },
        },
      },
    }
    expect(extractApiErrorMessage(error)).toBe('Nested error')
  })

  it('should handle deeply nested data.data.data.error envelope', () => {
    const error = {
      isAxiosError: true,
      response: {
        status: 409,
        data: {
          data: {
            data: {
              error: {
                statusCode: 409,
                message: 'Deep nested',
              },
            },
          },
        },
      },
    }
    expect(extractApiErrorMessage(error)).toBe('Deep nested')
  })

  it('should use response status when axios error has no backend payload', () => {
    const error = {
      isAxiosError: true,
      response: { status: 429, data: {} },
    }
    expect(extractApiErrorMessage(error)).toBe(HTTP_ERROR_MESSAGES[429])
  })

  it('should handle empty string message', () => {
    const error = {
      isAxiosError: true,
      response: {
        status: 400,
        data: {
          error: {
            statusCode: 400,
            message: '   ',
          },
        },
      },
    }
    // Whitespace-only message should fall through to status
    expect(extractApiErrorMessage(error)).toBe(HTTP_ERROR_MESSAGES[400])
  })

  it('should handle empty array message', () => {
    const error = {
      isAxiosError: true,
      response: {
        status: 400,
        data: {
          error: {
            statusCode: 400,
            message: [],
          },
        },
      },
    }
    // Empty array should fall through to status
    expect(extractApiErrorMessage(error)).toBe(HTTP_ERROR_MESSAGES[400])
  })

  const axiosWith = (status: number, message: unknown) => ({
    isAxiosError: true,
    response: { status, data: { error: { statusCode: status, message } } },
  })

  it('should return message of a coded body { code, message, details }', () => {
    const error = axiosWith(409, {
      code: 'TEAM_NAME_TAKEN',
      message: 'A team with this name already exists.',
      details: { field: 'name' },
    })
    expect(extractApiErrorMessage(error)).toBe(
      'A team with this name already exists.',
    )
  })

  it('should return message of a Nest body with a string message', () => {
    const error = axiosWith(400, { message: 'Name must not be empty' })
    expect(extractApiErrorMessage(error)).toBe('Name must not be empty')
  })

  it('should join a Nest body array message', () => {
    const error = axiosWith(400, { message: ['A is required', 'B is invalid'] })
    expect(extractApiErrorMessage(error)).toBe('A is required; B is invalid')
  })

  it('should not return i18n-key strings raw', () => {
    expect(extractApiErrorMessage(axiosWith(404, 'teams.not_found'))).toBe(
      HTTP_ERROR_MESSAGES[404],
    )
    expect(
      extractApiErrorMessage(
        axiosWith(404, { code: 'X', message: 'teams.not_found' }),
      ),
    ).toBe(HTTP_ERROR_MESSAGES[404])
    expect(
      extractApiErrorMessage(axiosWith(404, { message: ['teams.not_found'] })),
    ).toBe(HTTP_ERROR_MESSAGES[404])
  })

  it('should keep mapped text for validation keys inside a coded body', () => {
    const error = axiosWith(400, {
      code: 'X',
      message: 'validation.unique_constraint',
    })
    expect(extractApiErrorMessage(error)).toBe(
      'This value already exists. Please use a different one.',
    )
  })

  it('should ignore server messages for 5xx and use status copy', () => {
    expect(
      extractApiErrorMessage(axiosWith(500, { message: 'Internal Server Error' })),
    ).toBe(HTTP_ERROR_MESSAGES[500])
    expect(
      extractApiErrorMessage(axiosWith(502, 'connect ECONNREFUSED 10.0.0.5:5432')),
    ).toBe(HTTP_ERROR_MESSAGES[502])
  })

  it('should return the raw key string, never a non-string, for prototype keys', () => {
    for (const key of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      expect(extractApiErrorMessage(axiosWith(400, key))).toBe(key)
      expect(extractApiErrorMessage(axiosWith(400, [key]))).toBe(key)
      expect(extractApiErrorMessage(axiosWith(400, { message: key }))).toBe(key)
    }
  })

  it('should trim and cap long messages and array items', () => {
    expect(extractApiErrorMessage(axiosWith(400, '  hello  '))).toBe('hello')
    const long = extractApiErrorMessage(axiosWith(400, 'x'.repeat(500)))
    expect(long).toHaveLength(300)
    expect(long.endsWith('…')).toBe(true)
    const items = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    expect(extractApiErrorMessage(axiosWith(400, items))).toBe('a; b; c; d; e')
  })

  it('should drop key-shaped array parts and keep the rest', () => {
    expect(
      extractApiErrorMessage(axiosWith(400, ['teams.not_found', 'Name is required'])),
    ).toBe('Name is required')
    expect(extractApiErrorMessage(axiosWith(404, ['Teams.Not-Found']))).toBe(
      HTTP_ERROR_MESSAGES[404],
    )
  })

  it('should treat numeric dotted text as a message, not an i18n key', () => {
    for (const text of ['1.2', '10.5', 'v1.0']) {
      expect(extractApiErrorMessage(axiosWith(400, text))).toBe(text)
      expect(extractApiErrorMessage(axiosWith(400, [text]))).toBe(text)
    }
  })

  it('should fall back to status for unusable message shapes', () => {
    expect(extractApiErrorMessage(axiosWith(400, { code: 'X' }))).toBe(HTTP_ERROR_MESSAGES[400])
    expect(extractApiErrorMessage(axiosWith(400, null))).toBe(HTTP_ERROR_MESSAGES[400])
    expect(
      extractApiErrorMessage(axiosWith(400, { message: { message: 'deep' } })),
    ).toBe(HTTP_ERROR_MESSAGES[400])
    expect(extractApiErrorMessage(axiosWith(400, { message: [] }))).toBe(HTTP_ERROR_MESSAGES[400])
    expect(extractApiErrorMessage(axiosWith(400, [1, null, {}]))).toBe(HTTP_ERROR_MESSAGES[400])
  })

  it('should handle Error with empty message', () => {
    const error = new Error('')
    // Empty string message should fall through to 500 default
    expect(extractApiErrorMessage(error)).toBe(HTTP_ERROR_MESSAGES[500])
  })
})

// ---------------------------------------------------------------------------
// shared failure copy (ALY-286 AC-01, AC-03, BR-01)
// ---------------------------------------------------------------------------

describe('extractApiErrorMessage shared failure copy', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each([
    ['a RefreshTimeoutError', () => new RefreshTimeoutError('no answer in 30000 ms'), FAILURE_COPY.timeout.title],
    ['an axios timeout (ETIMEDOUT)', () => new AxiosError('timeout of 15000ms exceeded', 'ETIMEDOUT'), FAILURE_COPY.timeout.title],
    ['an axios timeout (ECONNABORTED)', () => new AxiosError('timeout of 15000ms exceeded', 'ECONNABORTED'), FAILURE_COPY.timeout.title],
    ['an axios error without a response', () => new AxiosError('Network Error', 'ERR_NETWORK'), FAILURE_COPY.network.title],
  ])('returns the shared title for %s, never the raw text', (_name, make, title) => {
    vi.spyOn(Logger, 'warn').mockImplementation(() => undefined)
    expect(extractApiErrorMessage(make())).toBe(title)
  })

  it('logs a shared-copy failure once per error object', () => {
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => undefined)
    const error = new RefreshTimeoutError('no answer in 30000 ms')
    extractApiErrorMessage(error)
    extractApiErrorMessage(error)
    expect(warn).toHaveBeenCalledTimes(1)
    extractApiErrorMessage(new RefreshTimeoutError('no answer in 30000 ms'))
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['a CanceledError', () => new CanceledError()],
    ['an ERR_CANCELED axios error', () => new AxiosError('canceled', 'ERR_CANCELED')],
    ['an AbortError', () => new DOMException('The operation was aborted.', 'AbortError')],
    ['an Error named AbortError', () => Object.assign(new Error('The user aborted a request.'), { name: 'AbortError' })],
  ])('never shows the network copy or the library text for %s, and logs no network failure (ALY-292 AC-10)', (_name, make) => {
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => undefined)
    const text = extractApiErrorMessage(make())
    expect(typeof text).toBe('string')
    expect(text.trim().length).toBeGreaterThan(0)
    expect(text).not.toBe(FAILURE_COPY.network.title)
    expect(text).not.toContain(FAILURE_COPY.network.title)
    expect(text.toLowerCase()).not.toBe('canceled')
    expect(text).toBe(HTTP_ERROR_MESSAGES[500])
    expect(warn).not.toHaveBeenCalled()
  })

  it('a real network failure still shows the network copy and logs it (ALY-292 AC-10)', () => {
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => undefined)
    expect(extractApiErrorMessage(new AxiosError('Network Error', 'ERR_NETWORK'))).toBe(FAILURE_COPY.network.title)
    expect(extractApiErrorMessage(new AxiosError('Request aborted', 'ECONNABORTED'))).toBe(FAILURE_COPY.network.title)
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('keeps the generic handling of an unexpected error, with no shared-copy log', () => {
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => undefined)
    expect(extractApiErrorMessage(new Error('boom'))).toBe('boom')
    expect(extractApiErrorMessage('boom')).toBe(HTTP_ERROR_MESSAGES[500])
    expect(warn).not.toHaveBeenCalled()
  })
})
