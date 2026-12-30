/**
 * Data factories for tests.
 *
 * Each factory returns a plain object with sensible defaults.
 * Pass a partial override to customize any field:
 *
 * ```ts
 * const user = createMockUser({ name: 'Alice' })
 * ```
 */

import type { User, Tenant, Team, TeamMembership, AuthState } from '@/types/auth'

// ---------------------------------------------------------------------------
// Identifiers
// ---------------------------------------------------------------------------

let _seq = 0
/** Generate a unique UUID-like string for tests. */
export function mockId(): string {
  _seq += 1
  return `00000000-0000-4000-a000-${String(_seq).padStart(12, '0')}`
}

// ---------------------------------------------------------------------------
// Auth domain
// ---------------------------------------------------------------------------

/** An access token of `userId`, with only the claims the app reads: who it was issued to, and for which organization. */
export function createMockAccessToken(userId: string, name = 'token', organizationId?: string): string {
  return `${name}.${btoa(JSON.stringify({ sub: userId, tenantId: organizationId }))}.sig`
}

export function createMockUser(overrides: Partial<User> = {}): User {
  return {
    id: mockId(),
    email: 'test@example.com',
    name: 'Test User',
    avatar_url: undefined,
    type: 'enterprise',
    status: 'active',
    language: 'en',
    ...overrides,
  }
}

export function createMockTenant(overrides: Partial<Tenant> = {}): Tenant {
  return {
    id: mockId(),
    name: 'Test Tenant',
    type: 'individual',
    mfaRequired: false,
    plan: { id: mockId(), name: 'Free', type: 'free' },
    ...overrides,
  }
}

export function createMockTeam(overrides: Partial<Team> = {}): Team {
  return {
    id: mockId(),
    name: 'Development',
    description: 'Default team',
    ...overrides,
  }
}

export function createMockTeamMembership(overrides: Partial<TeamMembership> = {}): TeamMembership {
  return {
    id: mockId(),
    name: 'Development',
    description: 'Default team',
    prefix: 'DEV',
    role: 'member',
    ...overrides,
  }
}

export function createMockAuthState(overrides: Partial<AuthState> = {}): AuthState {
  const user = createMockUser()
  const tenant = createMockTenant()
  const team = createMockTeam()
  const membership = createMockTeamMembership({ id: team.id, name: team.name })

  return {
    user,
    tenant,
    teams: [membership],
    currentTeamId: team.id,
    team,
    permissions: ['projects:select', 'projects:insert'],
    isAuthenticated: true,
    isLoading: false,
    ...overrides,
  }
}
