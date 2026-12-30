import { render, screen, waitFor } from '@testing-library/react'
import { AxiosError } from 'axios'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { storeVerifier } from '@/lib/oauth-pkce'

const ORIGINAL_TOP = Object.getOwnPropertyDescriptor(window, 'top') as PropertyDescriptor
const CODE = 'c'.repeat(43)
const VERIFIER = 'v'.repeat(43)

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  navigate: vi.fn(),
  loginWithSocialTokens: vi.fn(),
}))
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => mocks.navigate,
}))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => ({ loginWithSocialTokens: mocks.loginWithSocialTokens }) }))
vi.mock('@/services/api', () => ({ api: { post: mocks.post }, default: { post: mocks.post } }))

import AuthCallback from '../AuthCallback'

function axiosError(status: number, data: unknown): AxiosError {
  return new AxiosError('Request failed with status code ' + status, 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: '',
    data,
    headers: {},
    config: { headers: {} } as never,
  })
}

function at(url: string) {
  window.history.replaceState({}, '', url)
}

function renderCallback() {
  return render(
    <MemoryRouter>
      <AuthCallback />
    </MemoryRouter>,
  )
}

describe('AuthCallback', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    mocks.loginWithSocialTokens.mockResolvedValue(undefined)
    at('/hq/auth/callback')
  })
  afterEach(() => {
    Object.defineProperty(window, 'top', ORIGINAL_TOP)
    at('/')
  })

  it('shows the completing sign in state', () => {
    storeVerifier(VERIFIER)
    mocks.post.mockReturnValue(new Promise(() => {}))
    at(`/hq/auth/callback?code=${CODE}`)
    renderCallback()
    expect(screen.getByText('Completing sign in...')).toBeInTheDocument()
  })

  it('offers login recovery when there is no code', async () => {
    renderCallback()
    expect(await screen.findByRole('link', { name: 'Back to login' })).toHaveAttribute('href', '/login')
    expect(screen.getByText('We could not complete sign-in with that provider. Try again.')).toBeInTheDocument()
  })

  it('shows the table message for OAUTH_CODE_INVALID with a way back to login', async () => {
    storeVerifier(VERIFIER)
    mocks.post.mockRejectedValue(axiosError(400, { statusCode: 400, code: 'OAUTH_CODE_INVALID', message: 'x' }))
    at(`/hq/auth/callback?code=${CODE}`)
    renderCallback()
    expect(await screen.findByRole('heading', { name: 'Authentication Failed' })).toBeInTheDocument()
    expect(screen.getByText('We could not complete sign-in with that provider. Try again.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to login' })).toHaveAttribute('href', '/login')
    expect(document.body.textContent).not.toMatch(/status code/)
  })

  it('shows the redirect-not-allowed message from an error query', async () => {
    storeVerifier(VERIFIER)
    at('/hq/auth/callback?error=OAUTH_REDIRECT_NOT_ALLOWED')
    renderCallback()
    expect(await screen.findByText('That sign-in destination is not allowed.')).toBeInTheDocument()
    for (const link of screen.getAllByRole('link', { name: 'Back to login' })) expect(link).toHaveAttribute('href', '/login')
  })

  it('shows the coded server message when social login is rejected', async () => {
    storeVerifier(VERIFIER)
    mocks.post.mockRejectedValue(axiosError(403, { error: { message: { code: 'FORBIDDEN', message: 'Account is suspended' } } }))
    at(`/hq/auth/callback?code=${CODE}`)
    renderCallback()
    expect(await screen.findByText(/Account is suspended/)).toBeInTheDocument()
  })

  it('never renders an error text that contains the code or verifier', async () => {
    storeVerifier(VERIFIER)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.post.mockRejectedValue(new Error(`exchange failed for ${CODE} ${VERIFIER}`))
    at(`/hq/auth/callback?code=${CODE}`)
    renderCallback()
    await screen.findByText('Authentication Failed')
    expect(document.body.textContent).not.toContain(CODE)
    expect(document.body.textContent).not.toContain(VERIFIER)
    log.mockRestore()
  })

  it('renders only the open in a new tab notice when framed, leaving the code and verifier alone', async () => {
    storeVerifier(VERIFIER)
    Object.defineProperty(window, 'top', { configurable: true, get: () => ({}) })
    at(`/hq/auth/callback?code=${CODE}`)
    const removeItem = vi.spyOn(Storage.prototype, 'removeItem')
    renderCallback()
    expect(screen.getByText('Open in a new tab')).toBeInTheDocument()
    expect(removeItem).not.toHaveBeenCalled()
    expect(mocks.post).not.toHaveBeenCalled()
    expect(window.location.search).toContain('code=')
    await waitFor(() => expect(screen.queryByText('Completing sign in...')).toBeNull())
    removeItem.mockRestore()
  })

  it('every way back to login keeps the invite the person came from', async () => {
    storeVerifier(VERIFIER, '/accept-invite')
    at('/hq/auth/callback?error=OAUTH_REDIRECT_NOT_ALLOWED')
    renderCallback()
    await screen.findByText('That sign-in destination is not allowed.')
    for (const link of screen.getAllByRole('link')) expect(link).toHaveAttribute('href', '/login?redirect=/accept-invite')
  })
})
