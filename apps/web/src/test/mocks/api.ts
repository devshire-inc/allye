/**
 * Manual Axios mock helpers for tests.
 *
 * Decision: we use manual vi.mock() over MSW because it's simpler, has no
 * extra dependency, and matches the project's existing patterns.
 *
 * Usage:
 *
 * ```ts
 * import { createMockApi, mockApiResponse, mockApiError } from '@/test/mocks/api'
 *
 * // In a beforeEach or top-level vi.mock:
 * const mockApi = createMockApi()
 *
 * // Mock a successful GET
 * mockApi.get.mockResolvedValueOnce(mockApiResponse({ id: '1', name: 'Test' }))
 *
 * // Mock a 404 error
 * mockApi.get.mockRejectedValueOnce(mockApiError(404, 'Not found'))
 * ```
 *
 * For component tests, `renderWithProviders()` already mocks the api module
 * via `vi.mock('@/services/api')`, so you can just import api and cast it:
 *
 * ```ts
 * import api from '@/services/api'
 * const mockedApi = vi.mocked(api)
 * mockedApi.get.mockResolvedValueOnce(mockApiResponse({ data: [] }))
 * ```
 */

import type { Mock } from 'vitest'
import type { AxiosResponse, AxiosError, AxiosHeaders, InternalAxiosRequestConfig } from 'axios'

// ---------------------------------------------------------------------------
// Response/Error factories
// ---------------------------------------------------------------------------

/**
 * Create a mock Axios response wrapping the given data.
 * Matches the Allye API envelope: `{ data: { data: T } }`.
 */
export function mockApiResponse<T>(data: T, status = 200): AxiosResponse<{ data: T }> {
  return {
    data: { data },
    status,
    statusText: status === 200 ? 'OK' : String(status),
    headers: {} as AxiosHeaders,
    config: { headers: {} as AxiosHeaders } as InternalAxiosRequestConfig,
  }
}

/**
 * Create a mock Axios response with flat data (no envelope).
 * Use for endpoints that don't follow the standard envelope.
 */
export function mockApiResponseFlat<T>(data: T, status = 200): AxiosResponse<T> {
  return {
    data,
    status,
    statusText: status === 200 ? 'OK' : String(status),
    headers: {} as AxiosHeaders,
    config: { headers: {} as AxiosHeaders } as InternalAxiosRequestConfig,
  }
}

/**
 * Create a mock Axios error (for .mockRejectedValue).
 */
export function mockApiError(status: number, message = 'Error', code?: string): AxiosError {
  const error = new Error(message) as AxiosError
  error.isAxiosError = true
  error.response = {
    data: { message, code },
    status,
    statusText: String(status),
    headers: {} as AxiosHeaders,
    config: { headers: {} as AxiosHeaders } as InternalAxiosRequestConfig,
  }
  error.config = { headers: {} as AxiosHeaders } as InternalAxiosRequestConfig
  return error
}

// ---------------------------------------------------------------------------
// Mock API instance factory
// ---------------------------------------------------------------------------

// Vitest 4 types a bare `vi.fn()` as a function or a class, which cannot be called.
type MockFn = Mock<(...args: unknown[]) => Promise<AxiosResponse>>

export interface MockApiInstance {
  get: MockFn
  post: MockFn
  put: MockFn
  patch: MockFn
  delete: MockFn
  defaults: { headers: { common: Record<string, string> } }
  interceptors: {
    request: { use: MockFn; eject: MockFn }
    response: { use: MockFn; eject: MockFn }
  }
}

/**
 * Create a fully mocked API instance matching the shape of the Axios instance
 * exported from `@/services/api`.
 *
 * Typically used in vi.mock('@/services/api', ...) factory.
 */
export function createMockApi(): MockApiInstance {
  return {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    defaults: { headers: { common: {} } },
    interceptors: {
      request: { use: vi.fn(), eject: vi.fn() },
      response: { use: vi.fn(), eject: vi.fn() },
    },
  }
}
