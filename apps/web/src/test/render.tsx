/**
 * Test render wrapper that provides all necessary context providers.
 *
 * Wraps the component under test with:
 * - QueryClientProvider (fresh client per render, retry=false, gcTime=0)
 * - MemoryRouter (for react-router hooks/components)
 * - MockAuthProvider (controllable auth state)
 * - MockSSEProvider (controllable SSE state)
 * - MockSudoProvider (controllable sudo state)
 *
 * Usage:
 *
 * ```tsx
 * import { renderWithProviders } from '@/test/render'
 * import { createMockUser } from '@/test/mocks/factories'
 *
 * it('shows user name when authenticated', () => {
 *   const { getByText } = renderWithProviders(<UserProfile />, {
 *     authState: { user: createMockUser({ name: 'Alice' }), isAuthenticated: true },
 *   })
 *   expect(getByText('Alice')).toBeInTheDocument()
 * })
 *
 * // With router initialEntries (for route params)
 * renderWithProviders(<TaskPage />, {
 *   routerProps: { initialEntries: ['/projects/ALY/tasks/ALY-1.1'] },
 * })
 *
 * // With pre-populated query cache
 * renderWithProviders(<Dashboard />, {
 *   queryClient: myPrepopulatedClient,
 * })
 * ```
 */

import type { ReactElement, ReactNode } from 'react'
import { render, type RenderOptions, type RenderResult } from '@testing-library/react'
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { MemoryRouter, type MemoryRouterProps } from 'react-router-dom'

import { createTestQueryClient } from './query-client'
import { MockAuthProvider } from './mocks/contexts'
import { MockSSEProvider } from './mocks/contexts'
import { MockSudoProvider } from './mocks/contexts'

import type { AuthState } from '@/types/auth'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ProvidersOptions {
  /** Override default auth state. Merged with createMockAuthState defaults. */
  authState?: Partial<AuthState> & Record<string, unknown>
  /** Override SSE context values. */
  sseState?: { isConnected?: boolean }
  /** Override Sudo context values. */
  sudoState?: { requestSudo?: () => Promise<boolean> }
  /** Provide a pre-configured QueryClient (defaults to createTestQueryClient()). */
  queryClient?: QueryClient
  /** Props forwarded to MemoryRouter (e.g., `initialEntries`). */
  routerProps?: MemoryRouterProps
}

type CustomRenderOptions = Omit<RenderOptions, 'wrapper'> & ProvidersOptions

// ---------------------------------------------------------------------------
// Provider tree builder
// ---------------------------------------------------------------------------

function createWrapper(options: ProvidersOptions = {}): ({ children }: { children: ReactNode }) => ReactElement {
  const {
    authState = {},
    sseState = {},
    sudoState = {},
    queryClient = createTestQueryClient(),
    routerProps = {},
  } = options

  return function TestProviders({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter {...routerProps}>
          <MockAuthProvider value={authState}>
            <MockSSEProvider value={sseState}>
              <MockSudoProvider value={sudoState}>
                {children}
              </MockSudoProvider>
            </MockSSEProvider>
          </MockAuthProvider>
        </MemoryRouter>
      </QueryClientProvider>
    )
  }
}

// ---------------------------------------------------------------------------
// Custom render
// ---------------------------------------------------------------------------

/**
 * Render with all app providers. Returns the same result as
 * `@testing-library/react`'s `render`, plus a `queryClient` ref.
 */
export function renderWithProviders(
  ui: ReactElement,
  options: CustomRenderOptions = {},
): RenderResult & { queryClient: QueryClient } {
  const {
    authState,
    sseState,
    sudoState,
    queryClient = createTestQueryClient(),
    routerProps,
    ...renderOptions
  } = options

  const Wrapper = createWrapper({ authState, sseState, sudoState, queryClient, routerProps })

  const result = render(ui, { wrapper: Wrapper, ...renderOptions })

  return {
    ...result,
    queryClient,
  }
}

// Re-export everything from @testing-library/react for convenience
export { screen, waitFor, within, act, fireEvent } from '@testing-library/react'
export { default as userEvent } from '@testing-library/user-event'
