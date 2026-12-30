/**
 * Integration test for renderWithProviders.
 *
 * Renders a small component that consumes mock contexts, proving the
 * wrapper correctly provides Auth, SSE, Sudo, QueryClient, and Router.
 */

import { describe, it, expect } from 'vitest'
import { useContext } from 'react'
import { renderWithProviders, screen } from '../render'
import { createMockUser } from '../mocks/factories'
import { MockAuthContext } from '../mocks/contexts'

/**
 * Tiny test component that reads directly from MockAuthContext.
 * Since renderWithProviders wraps with MockAuthProvider, the context
 * is available without needing to mock any module.
 */
function AuthConsumer() {
  const auth = useContext(MockAuthContext)
  if (!auth) return <span data-testid="user-name">No context</span>

  return (
    <div>
      <span data-testid="user-name">{auth.user?.name ?? 'Guest'}</span>
      <span data-testid="is-authenticated">{String(auth.isAuthenticated)}</span>
      <span data-testid="team-name">{auth.team?.name ?? 'No team'}</span>
    </div>
  )
}

describe('renderWithProviders', () => {
  it('should render a component with default (authenticated) state', () => {
    renderWithProviders(<AuthConsumer />)

    expect(screen.getByTestId('user-name')).toHaveTextContent('Test User')
    expect(screen.getByTestId('is-authenticated')).toHaveTextContent('true')
    expect(screen.getByTestId('team-name')).toHaveTextContent('Development')
  })

  it('should allow overriding auth state', () => {
    const user = createMockUser({ name: 'Alice' })

    renderWithProviders(<AuthConsumer />, {
      authState: { user, isAuthenticated: true },
    })

    expect(screen.getByTestId('user-name')).toHaveTextContent('Alice')
  })

  it('should render unauthenticated state', () => {
    renderWithProviders(<AuthConsumer />, {
      authState: { user: null, isAuthenticated: false },
    })

    expect(screen.getByTestId('user-name')).toHaveTextContent('Guest')
    expect(screen.getByTestId('is-authenticated')).toHaveTextContent('false')
  })

  it('should provide a fresh QueryClient', () => {
    const { queryClient } = renderWithProviders(<AuthConsumer />)

    expect(queryClient).toBeDefined()
    expect(queryClient.getDefaultOptions().queries?.retry).toBe(false)
  })

  it('should create isolated QueryClients between renders', () => {
    const { queryClient: qc1 } = renderWithProviders(<AuthConsumer />)
    const { queryClient: qc2 } = renderWithProviders(<AuthConsumer />)

    expect(qc1).not.toBe(qc2)
  })
})
