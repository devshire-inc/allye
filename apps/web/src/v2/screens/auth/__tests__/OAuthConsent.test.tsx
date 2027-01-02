import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AxiosError } from 'axios'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ConsentInteractionView } from '@/services/oauth.service'
import type * as OAuthModule from '@/services/oauth.service'

const ORIGINAL_TOP = Object.getOwnPropertyDescriptor(window, 'top') as PropertyDescriptor

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  login: vi.fn(),
  loginWithCode: vi.fn(),
  loginWithPasskey: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
  logout: vi.fn(),
  details: vi.fn(),
  decide: vi.fn(),
  setupSession: vi.fn(),
  sudoStart: vi.fn(),
  assign: vi.fn(),
}))
let authState = { isAuthenticated: true, isLoading: false }
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => mocks.navigate,
}))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => ({
    ...authState,
    user: { id: 'user-1', name: 'Test User', email: 'test@example.invalid' },
    login: mocks.login,
    loginWithCode: mocks.loginWithCode,
    loginWithPasskey: mocks.loginWithPasskey,
    logout: mocks.logout,
  }),
}))
vi.mock('@/contexts/sudo.context', () => ({ useSudo: () => ({ requestSudo: vi.fn().mockResolvedValue(false) }) }))
vi.mock('@/lib/api/auth-bridge', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  mfaSetupSession: mocks.setupSession,
  mfaSudoStart: mocks.sudoStart,
}))
vi.mock('@/services/oauth.service', async (original) => ({
  ...(await original<typeof OAuthModule>()),
  oauthService: { getConsentInteraction: mocks.details, decideConsent: mocks.decide },
}))
vi.mock('@/services/api', () => ({ default: { get: mocks.get, post: mocks.post } }))

import { forgetPasskeysEnabled } from '@/lib/api/passkeys'
import { clearMfaTicket, getMfaTicket } from '@/lib/mfa-ticket-store'
import { takeReturnPath } from '@/lib/oauth-pkce'
import { OAuthInteractionError } from '@/services/oauth.service'
import { installPasskeyDevice } from '@/test/passkey-device'
import OAuthConsent from '../OAuthConsent'

const CSRF = 'c'.repeat(43)
const CONSENT = `/oauth/consent?interaction_uid=${encodeURIComponent('abc_1')}`
const REDIRECT = 'https://api.allye.app/oauth/v2/authorize/xyz'
const view: ConsentInteractionView = {
  interaction_uid: 'abc_1',
  client: { id: 'client', display_name: 'Registered Client' },
  resource: 'https://mcp.allye.app/mcp',
  redirect_host: 'client.example.com',
  scopes: ['mcp:tools', 'custom:scope'],
  eligible_tenants: [{ id: 'tenant-a', name: 'Tenant A', mfa_required: false }],
  expires_at: '2030-01-01T00:00:00.000Z',
  csrf_token: CSRF,
}
const twoTenants: ConsentInteractionView = {
  ...view,
  eligible_tenants: [
    { id: 'tenant-a', name: 'Tenant A', mfa_required: false },
    { id: 'tenant-b', name: 'Tenant B', mfa_required: true },
  ],
}

function axiosError(status: number, data: unknown): AxiosError {
  return new AxiosError('Request failed with status code ' + status, 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: '',
    data,
    headers: {},
    config: { headers: {} } as never,
  })
}

function renderConsent(url = '/oauth/consent?interaction_uid=abc_1') {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <OAuthConsent />
    </MemoryRouter>,
  )
}

const approve = () => screen.getByRole('button', { name: 'Approve' })

describe('OAuthConsent', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    localStorage.clear()
    clearMfaTicket()
    authState = { isAuthenticated: true, isLoading: false }
    vi.stubGlobal('location', { ...window.location, origin: 'https://app.allye.test', assign: mocks.assign })
    mocks.details.mockResolvedValue(view)
    mocks.decide.mockResolvedValue({ redirect_uri: REDIRECT })
    // What the API answers after a sign-in without a second factor
    mocks.sudoStart.mockRejectedValue(axiosError(401, { error: { message: { code: 'SUDO_SESSION_UNAVAILABLE', message: 'x' } } }))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    Reflect.deleteProperty(window, 'electronAPI')
    Object.defineProperty(window, 'top', ORIGINAL_TOP)
  })

  it('shows the invalid request message for a malformed interaction uid', async () => {
    renderConsent('/oauth/consent?interaction_uid=bad%20uid!')
    expect(
      await screen.findByText('Invalid authorization request. Start a new connection in your application.'),
    ).toBeInTheDocument()
    expect(mocks.details).not.toHaveBeenCalled()
  })

  it('does not present query labels or scopes as consent authority before login', async () => {
    authState = { isAuthenticated: false, isLoading: false }
    renderConsent('/oauth/consent?interaction_uid=abc_1&client_name=Evil&scope=admin')
    expect(await screen.findByRole('heading', { name: 'Connect an MCP application' })).toBeInTheDocument()
    expect(screen.getByText('Sign in to continue')).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/Evil|admin/)
  })

  async function typeEmail() {
    await userEvent.type(await screen.findByLabelText('Email'), 'a@b.co')
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }))
  }

  it('offers the shared sign-in and goes on with the same request after it', async () => {
    authState = { isAuthenticated: false, isLoading: false }
    mocks.post.mockResolvedValue({ data: { data: { requestId: 'r1' } } })
    mocks.loginWithCode.mockImplementation(async () => {
      authState = { isAuthenticated: true, isLoading: false }
      return {}
    })
    renderConsent()
    await typeEmail()
    expect(screen.getByRole('button', { name: 'Enter your password' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Google/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /GitHub/ })).toBeInTheDocument()
    expect(mocks.details).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'E-mail me a code' }))
    await userEvent.type(await screen.findByLabelText('8-digit code'), '01234567')
    expect(await screen.findByRole('heading', { name: 'Authorize Registered Client' })).toBeInTheDocument()
    expect(mocks.loginWithCode).toHaveBeenCalledWith({ email: 'a@b.co', code: '01234567' })
    expect(mocks.details).toHaveBeenCalledWith('abc_1')
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it('offers the passkey too, and goes on with the same request after it', async () => {
    const device = installPasskeyDevice()
    forgetPasskeysEnabled()
    mocks.get.mockResolvedValue({ data: { data: { enabled: true } } })
    authState = { isAuthenticated: false, isLoading: false }
    mocks.loginWithPasskey.mockImplementation(async () => {
      authState = { isAuthenticated: true, isLoading: false }
      return {}
    })
    renderConsent()
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in with a passkey' }))
    expect(await screen.findByRole('heading', { name: 'Authorize Registered Client' })).toBeInTheDocument()
    expect(mocks.details).toHaveBeenCalledWith('abc_1')
    expect(mocks.navigate).not.toHaveBeenCalled()
    device.remove()
    forgetPasskeysEnabled()
  })

  it('signs in with a provider that comes back to this request', async () => {
    authState = { isAuthenticated: false, isLoading: false }
    renderConsent()
    await userEvent.click(await screen.findByRole('button', { name: /Google/ }))
    await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith(expect.stringContaining('/api/auth/oauth/google/start?')))
    expect(takeReturnPath()).toBe(CONSENT)
  })

  it('says that sign-ups are closed without leaving the request', async () => {
    authState = { isAuthenticated: false, isLoading: false }
    mocks.post.mockResolvedValue({ data: { data: { requestId: 'r1' } } })
    mocks.loginWithCode.mockRejectedValue(axiosError(403, { error: { message: { code: 'SIGNUP_CLOSED', message: 'x' } } }))
    renderConsent()
    await typeEmail()
    await userEvent.click(screen.getByRole('button', { name: 'E-mail me a code' }))
    await userEvent.type(await screen.findByLabelText('8-digit code'), '01234567')
    expect(await screen.findByRole('heading', { name: 'Sign-ups are closed' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Back to sign in' }))
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it('keeps one form with e-mail and password and no code in the desktop build', async () => {
    const auth = { onOAuthCode: () => () => {}, onOAuthIgnored: () => () => {}, rendererReady: () => {}, rendererNotReady: () => {} }
    Object.assign(window, { electronAPI: { auth, platform: 'linux', isMaximized: async () => false, onMaximizedChange: () => () => {} } })
    authState = { isAuthenticated: false, isLoading: false }
    renderConsent()
    expect(await screen.findByLabelText('Email')).toBeInTheDocument()
    expect(screen.getByLabelText('Password')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /code/i })).toBeNull()
  })

  it('loads the server label and permits a tenant even when the web session has no team', async () => {
    renderConsent()
    expect(await screen.findByRole('heading', { name: 'Authorize Registered Client' })).toBeInTheDocument()
    expect(mocks.details).toHaveBeenCalledWith('abc_1')
    expect(screen.getByLabelText('Tenant')).toHaveValue('tenant-a')
    await waitFor(() => expect(approve()).toBeEnabled())
    // Approve is never focused automatically.
    expect(document.activeElement).not.toBe(approve())
    expect(mocks.decide).not.toHaveBeenCalled()
  })

  it('shows the unverified application name notice', async () => {
    mocks.details.mockResolvedValue({ ...view, client: { id: 'client', display_name: '<b>Evil</b> ' + 'x'.repeat(200) } })
    renderConsent()
    expect(
      await screen.findByText('Application names are supplied by the client and are not verified by Allye.'),
    ).toBeInTheDocument()
    const heading = screen.getByRole('heading', { level: 2 })
    expect(heading.textContent?.startsWith('Authorize <b>Evil</b>')).toBe(true)
    expect(heading.textContent?.endsWith('…')).toBe(true)
    expect(heading.querySelector('b')).toBeNull()
    expect(heading.textContent?.length).toBeLessThan(100)
  })

  it('shows the resource and the scope descriptions', async () => {
    renderConsent()
    expect(await screen.findByText('https://mcp.allye.app/mcp')).toBeInTheDocument()
    expect(screen.getByText('Use Allye tools within your existing permissions')).toBeInTheDocument()
    expect(screen.getByText('custom:scope')).toBeInTheDocument()
  })

  it('shows the access duration and revoke notice', async () => {
    renderConsent()
    expect(await screen.findByText(/Access lasts up to 90 days from approval/)).toBeInTheDocument()
    expect(screen.getByText(/You can revoke this connection in Security settings/)).toBeInTheDocument()
  })

  it('requires an explicit tenant choice when several memberships are eligible', async () => {
    mocks.details.mockResolvedValue(twoTenants)
    renderConsent()
    const select = await screen.findByLabelText('Tenant')
    expect(select).toHaveValue('')
    expect(approve()).toBeDisabled()
    expect(within(select).getByRole('option', { name: 'Tenant B — two-factor authentication required' })).toBeInTheDocument()
    await userEvent.selectOptions(select, 'tenant-a')
    expect(approve()).toBeEnabled()
  })

  it('offers switch account that returns to the consent path', async () => {
    renderConsent()
    await screen.findByRole('heading', { name: 'Authorize Registered Client' })
    expect(screen.getByText('Signed in as Test User')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Switch account' }))
    expect(mocks.logout).toHaveBeenCalledWith(CONSENT)
  })

  it('offers denial and account switching when there are no eligible tenants', async () => {
    mocks.details.mockResolvedValue({ ...view, eligible_tenants: [] })
    renderConsent()
    expect(await screen.findByText(/No tenants are available for this account/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Deny' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Switch account' })).toBeEnabled()
    expect(approve()).toBeDisabled()
  })

  it('disables decisions while pending and until a tenant is chosen', async () => {
    mocks.details.mockResolvedValue(twoTenants)
    mocks.decide.mockReturnValue(new Promise(() => {}))
    renderConsent()
    const select = await screen.findByLabelText('Tenant')
    expect(approve()).toBeDisabled()
    await userEvent.selectOptions(select, 'tenant-a')
    await userEvent.click(approve())
    await waitFor(() => expect(approve()).toBeDisabled())
    expect(screen.getByRole('button', { name: 'Deny' })).toBeDisabled()
    expect(mocks.decide).toHaveBeenCalledTimes(1)
    expect(mocks.decide).toHaveBeenCalledWith('abc_1', { decision: 'approve', tenant_id: 'tenant-a', csrf_token: CSRF })
  })

  it('shows the returning to your application state', async () => {
    renderConsent()
    await screen.findByRole('heading', { name: 'Authorize Registered Client' })
    await userEvent.click(screen.getByRole('button', { name: 'Deny' }))
    expect(await screen.findByText('Returning to your application...')).toBeInTheDocument()
    expect(mocks.assign).toHaveBeenCalledWith(REDIRECT)
  })

  it('shows the coded server message when password login fails', async () => {
    authState = { isAuthenticated: false, isLoading: false }
    mocks.login.mockRejectedValue(
      axiosError(401, { error: { message: { code: 'INVALID_CREDENTIALS', message: 'Bad credentials' } } }),
    )
    renderConsent()
    await typeEmail()
    await userEvent.click(screen.getByRole('button', { name: 'Enter your password' }))
    await userEvent.type(screen.getByLabelText('Password'), 'secret123')
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(await screen.findByText('Bad credentials')).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/status code/)
  })

  it('shows the coded server message when the interaction cannot load', async () => {
    mocks.details.mockRejectedValue(new OAuthInteractionError(400, 'interaction_invalid'))
    renderConsent()
    expect(
      await screen.findByText(
        'This authorization request expired or was already used. Start a new connection in your application.',
      ),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  it('keeps the consent available after an operational failure', async () => {
    mocks.decide.mockRejectedValue(new OAuthInteractionError(503, 'temporarily_unavailable'))
    renderConsent()
    await screen.findByRole('heading', { name: 'Authorize Registered Client' })
    await userEvent.click(approve())
    expect(await screen.findByText(/Authorization is temporarily unavailable/)).toBeInTheDocument()
    await waitFor(() => expect(mocks.details).toHaveBeenCalledTimes(2))
    expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument()
    expect(mocks.assign).not.toHaveBeenCalled()
  })

  it('shows the generic message when the decision fails unexpectedly', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.decide.mockRejectedValue(new Error('boom Request failed with status code 500'))
    renderConsent()
    await screen.findByRole('heading', { name: 'Authorize Registered Client' })
    await userEvent.click(approve())
    expect(await screen.findByText('Authorization could not be completed. Try again.')).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/boom|status code/)
    expect(JSON.stringify(log.mock.calls)).not.toContain(CSRF)
    log.mockRestore()
  })

  it('shows the redirect host as plain text under returns to and keeps the resource host', async () => {
    renderConsent()
    await screen.findByRole('heading', { name: 'Authorize Registered Client' })
    expect(screen.getByText('// RETURNS TO')).toBeInTheDocument()
    const host = screen.getByText('client.example.com')
    expect(host.closest('p')?.textContent).toBe('After you approve, you will be sent to client.example.com.')
    expect(host.className).toContain('break-all')
    expect(host.closest('p')?.className).toContain('font-mono')
    // Plain text: not an anchor, no href, no link role in the screen.
    expect(host.closest('a')).toBeNull()
    expect(host.hasAttribute('href')).toBe(false)
    expect(screen.queryByRole('link')).toBeNull()
    expect(host.closest('p')?.querySelector('[href]')).toBeNull()
    // The resource host stays as the secondary line of the card (AC-08).
    expect(screen.getByText('mcp.allye.app')).toBeInTheDocument()
    expect(screen.getByText('// REQUESTED ACCESS')).toBeInTheDocument()
    expect(screen.queryByText('an app on this device')).toBeNull()
    // The host sits above the Approve action.
    expect(
      screen.getByText('// RETURNS TO').compareDocumentPosition(approve()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('shows a punycode host undecoded and as text only', async () => {
    mocks.details.mockResolvedValue({ ...view, redirect_host: 'xn--80ak6aa92e.com' })
    renderConsent()
    expect(await screen.findByText('xn--80ak6aa92e.com')).toBeInTheDocument()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('shortens a very long redirect host on label boundaries', async () => {
    const long = `${'a'.repeat(30)}.${'b'.repeat(30)}.${'c'.repeat(30)}.${'d'.repeat(30)}.evilgoogle.com`
    mocks.details.mockResolvedValue({ ...view, redirect_host: long })
    renderConsent()
    await screen.findByText('// RETURNS TO')
    const text = screen.getByText(/evilgoogle\.com/).textContent ?? ''
    expect(text).toContain('…')
    expect(text).toContain('evilgoogle.com')
    expect(text).not.toMatch(/…google\.com/)
    expect(text.length).toBeLessThan(long.length)
  })

  it.each([['', 'a native app link (no website host)']])('shows the native app copy for host %j', async (host, copy) => {
    mocks.details.mockResolvedValue({ ...view, redirect_host: host })
    renderConsent()
    expect(await screen.findByText(copy)).toBeInTheDocument()
    expect(screen.getByText('// RETURNS TO').parentElement?.textContent).toContain(`After you approve, you will be sent to ${copy}.`)
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('treats a missing redirect host field like an empty host', async () => {
    const { redirect_host: _omitted, ...rest } = view
    mocks.details.mockResolvedValue(rest)
    renderConsent()
    expect(await screen.findByText('a native app link (no website host)')).toBeInTheDocument()
    expect(approve()).toBeInTheDocument()
  })

  it.each(['localhost', 'LOCALHOST', 'localhost.', '127.0.0.1', '[::1]'])('shows the device hint for loopback host %s', async (host) => {
    mocks.details.mockResolvedValue({ ...view, redirect_host: host })
    renderConsent()
    expect(await screen.findByText(host)).toBeInTheDocument()
    expect(screen.getByText('an app on this device')).toBeInTheDocument()
  })

  it.each(['localhost.evil.com', '127.evil.com', '2130706433', '0x7f.1'])('shows no device hint for lookalike host %s', async (host) => {
    mocks.details.mockResolvedValue({ ...view, redirect_host: host })
    renderConsent()
    expect(await screen.findByText(host)).toBeInTheDocument()
    expect(screen.queryByText('an app on this device')).toBeNull()
  })

  it('renders only the open in a new tab notice when framed', () => {
    Object.defineProperty(window, 'top', { configurable: true, get: () => ({}) })
    const getItem = vi.spyOn(Storage.prototype, 'getItem')
    renderConsent()
    expect(screen.getByText('Open in a new tab')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Deny' })).toBeNull()
    expect(screen.queryByLabelText('Email')).toBeNull()
    expect(mocks.details).not.toHaveBeenCalled()
    expect(mocks.decide).not.toHaveBeenCalled()
    expect(mocks.login).not.toHaveBeenCalled()
    expect(mocks.assign).not.toHaveBeenCalled()
    expect(mocks.sudoStart).not.toHaveBeenCalled()
    expect(getItem).not.toHaveBeenCalled()
    getItem.mockRestore()
  })

  it('renders the logo lockup and mark inside the auth frame', async () => {
    const { container } = renderConsent()
    await screen.findByRole('heading', { name: 'Authorize Registered Client' })
    expect(container.querySelector('[data-variant="lockup"]')).not.toBeNull()
    expect(container.querySelector('[data-variant="mark"]')).not.toBeNull()
  })

  it('does not render prototype access denied or granted states', async () => {
    renderConsent()
    await screen.findByRole('heading', { name: 'Authorize Registered Client' })
    await userEvent.click(approve())
    await screen.findByText('Returning to your application...')
    expect(document.body.textContent).not.toMatch(/access granted|access denied|You can close this window/i)
  })

  it('shows the loading authorization status', async () => {
    mocks.details.mockReturnValue(new Promise(() => {}))
    renderConsent()
    expect(await screen.findByRole('status')).toHaveTextContent('Loading authorization...')
  })

  describe('an organization that demands a second factor the person does not have', () => {
    const reauthRequired = () => axiosError(403, { error: { message: { code: 'REAUTH_REQUIRED', message: 'server text' } } })

    async function approveWithMfa() {
      mocks.details.mockResolvedValue(twoTenants)
      mocks.decide.mockRejectedValue(new OAuthInteractionError(403, 'mfa_required'))
      mocks.setupSession.mockRejectedValueOnce(reauthRequired()).mockResolvedValueOnce('setup-1')
      mocks.get.mockResolvedValue({ data: { data: { enrolled: false } } })
      renderConsent()
      await userEvent.selectOptions(await screen.findByLabelText('Tenant'), 'tenant-b')
      await userEvent.click(approve())
      return screen.findByLabelText('Password')
    }

    it('asks for the confirmation, then opens the set-up that returns to this request', async () => {
      const password = await approveWithMfa()
      expect(mocks.navigate).not.toHaveBeenCalled()
      expect(screen.getByRole('button', { name: 'E-mail me a code instead' })).toBeInTheDocument()
      mocks.post.mockResolvedValue({ data: { data: { accessToken: 'new', refreshToken: 'new-r' } } })
      await userEvent.type(password, 'secret123{Enter}')
      await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith(`/mfa/setup?redirect=${encodeURIComponent(CONSENT)}`))
      expect(mocks.setupSession).toHaveBeenCalledTimes(2)
      expect(getMfaTicket()).toEqual({ ticket: 'setup-1', purpose: 'setup' })
      expect(mocks.decide).toHaveBeenCalledTimes(1)
    })

    it('keeps the request and the chosen organization when the person cancels', async () => {
      await approveWithMfa()
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(await screen.findByText('Confirm that it is you to continue.')).toBeInTheDocument()
      expect(screen.getByLabelText('Tenant')).toHaveValue('tenant-b')
      expect(approve()).toBeEnabled()
      expect(mocks.setupSession).toHaveBeenCalledTimes(1)
      expect(mocks.navigate).not.toHaveBeenCalled()
    })
  })

  it('shows no retry for an invalid interaction uid', async () => {
    renderConsent('/oauth/consent?interaction_uid=a&interaction_uid=b')
    await screen.findByText('Invalid authorization request. Start a new connection in your application.')
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('shows the tenant helper copy and the requested access card', async () => {
    renderConsent()
    expect(await screen.findByText('// REQUESTED ACCESS')).toBeInTheDocument()
    expect(
      screen.getByText('This connection stays in the selected tenant. Teams are selected separately for each operation.'),
    ).toBeInTheDocument()
  })
})
