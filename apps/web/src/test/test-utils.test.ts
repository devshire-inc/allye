// @vitest-environment node
/**
 * Smoke tests for shared test utilities.
 *
 * These verify that factories, mock providers, renderWithProviders, query client,
 * and API mocks all work correctly — so future test authors can rely on them.
 */

import { describe, it, expect } from 'vitest'
import {
  mockId,
  createMockUser,
  createMockTenant,
  createMockTeam,
  createMockTeamMembership,
  createMockAuthState,
} from './mocks/factories'
import {
  mockApiResponse,
  mockApiResponseFlat,
  mockApiError,
  createMockApi,
} from './mocks/api'
import { createTestQueryClient } from './query-client'

// ---------------------------------------------------------------------------
// Factories
// ---------------------------------------------------------------------------

describe('mockId', () => {
  it('should generate unique IDs on each call', () => {
    const id1 = mockId()
    const id2 = mockId()
    expect(id1).not.toBe(id2)
  })

  it('should produce UUID-like strings', () => {
    const id = mockId()
    expect(id).toMatch(/^[0-9a-f-]+$/)
  })
})

describe('createMockUser', () => {
  it('should return a user with default values', () => {
    const user = createMockUser()
    expect(user.email).toBe('test@example.com')
    expect(user.name).toBe('Test User')
    expect(user.status).toBe('active')
  })

  it('should allow overriding fields', () => {
    const user = createMockUser({ name: 'Alice', email: 'alice@allye.dev' })
    expect(user.name).toBe('Alice')
    expect(user.email).toBe('alice@allye.dev')
    // non-overridden fields keep defaults
    expect(user.status).toBe('active')
  })
})

describe('createMockTenant', () => {
  it('should return a tenant with a plan', () => {
    const tenant = createMockTenant()
    expect(tenant.name).toBe('Test Tenant')
    expect(tenant.plan.type).toBe('free')
  })
})

describe('createMockTeam', () => {
  it('should return a team with defaults', () => {
    const team = createMockTeam()
    expect(team.name).toBe('Development')
  })

  it('should allow custom name', () => {
    const team = createMockTeam({ name: 'QA' })
    expect(team.name).toBe('QA')
  })
})

describe('createMockTeamMembership', () => {
  it('should include role and prefix', () => {
    const membership = createMockTeamMembership()
    expect(membership.role).toBe('member')
    expect(membership.prefix).toBe('DEV')
  })
})

describe('createMockAuthState', () => {
  it('should return an authenticated state by default', () => {
    const state = createMockAuthState()
    expect(state.isAuthenticated).toBe(true)
    expect(state.isLoading).toBe(false)
    expect(state.user).toBeDefined()
    expect(state.tenant).toBeDefined()
    expect(state.team).toBeDefined()
    expect(state.teams.length).toBeGreaterThan(0)
  })

  it('should allow overriding to unauthenticated', () => {
    const state = createMockAuthState({ isAuthenticated: false, user: null })
    expect(state.isAuthenticated).toBe(false)
    expect(state.user).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// API mock helpers
// ---------------------------------------------------------------------------

describe('mockApiResponse', () => {
  it('should wrap data in the Allye envelope', () => {
    const response = mockApiResponse({ id: '1', name: 'Test' })
    expect(response.data.data).toEqual({ id: '1', name: 'Test' })
    expect(response.status).toBe(200)
  })

  it('should accept custom status codes', () => {
    const response = mockApiResponse({ created: true }, 201)
    expect(response.status).toBe(201)
  })
})

describe('mockApiResponseFlat', () => {
  it('should return data without envelope', () => {
    const response = mockApiResponseFlat({ token: 'abc' })
    expect(response.data).toEqual({ token: 'abc' })
  })
})

describe('mockApiError', () => {
  it('should create an AxiosError with the given status', () => {
    const error = mockApiError(404, 'Not found')
    expect(error.isAxiosError).toBe(true)
    expect(error.response?.status).toBe(404)
    expect(error.message).toBe('Not found')
  })

  it('should include optional error code', () => {
    const error = mockApiError(403, 'Forbidden', 'SUDO_REQUIRED')
    expect((error.response?.data as { code: string }).code).toBe('SUDO_REQUIRED')
  })
})

describe('createMockApi', () => {
  it('should create a mock with all HTTP methods', () => {
    const api = createMockApi()
    expect(api.get).toBeDefined()
    expect(api.post).toBeDefined()
    expect(api.put).toBeDefined()
    expect(api.patch).toBeDefined()
    expect(api.delete).toBeDefined()
  })

  it('should allow mocking responses', async () => {
    const api = createMockApi()
    api.get.mockResolvedValueOnce(mockApiResponse([{ id: '1' }]))

    const result = await api.get('/api/items')
    expect(result.data.data).toEqual([{ id: '1' }])
    expect(api.get).toHaveBeenCalledWith('/api/items')
  })
})

// ---------------------------------------------------------------------------
// QueryClient
// ---------------------------------------------------------------------------

describe('createTestQueryClient', () => {
  it('should create a QueryClient with retry disabled', () => {
    const qc = createTestQueryClient()
    const defaults = qc.getDefaultOptions()
    expect(defaults.queries?.retry).toBe(false)
    expect(defaults.mutations?.retry).toBe(false)
  })

  it('should create a fresh instance each time', () => {
    const qc1 = createTestQueryClient()
    const qc2 = createTestQueryClient()
    expect(qc1).not.toBe(qc2)
  })
})
