import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AxiosError } from 'axios'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ORIGINAL_TOP = Object.getOwnPropertyDescriptor(window, 'top') as PropertyDescriptor

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  loginWithSocialTokens: vi.fn(),
  verify: vi.fn(),
  complete: vi.fn(),
}))
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => mocks.navigate,
}))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => ({ loginWithSocialTokens: mocks.loginWithSocialTokens }) }))
vi.mock('@/lib/api/auth-bridge', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  mfaVerify: mocks.verify,
  mfaComplete: mocks.complete,
}))

import { clearMfaTicket, getMfaTicket, setMfaTicket } from '@/lib/mfa-ticket-store'
import MfaVerify from '../MfaVerify'

const RETURN_PATH = '/oauth/consent?interaction_uid=bound-uid&client_name=forged'

function axiosError(status: number, data: unknown): AxiosError {
  return new AxiosError('Request failed with status code ' + status, 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: '',
    data,
    headers: {},
    config: { headers: {} } as never,
  })
}

function renderVerify(url = '/mfa/verify') {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <MfaVerify />
    </MemoryRouter>,
  )
}

async function enterCode(code = '123456') {
  const user = userEvent.setup()
  await user.type(await screen.findByLabelText('6-digit code'), code)
  return user
}

describe('MfaVerify', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    clearMfaTicket()
    setMfaTicket('ticket-1', 'login_mfa')
    mocks.verify.mockResolvedValue(undefined)
    mocks.complete.mockResolvedValue({ accessToken: 'app-access', refreshToken: 'app-refresh' })
    mocks.loginWithSocialTokens.mockResolvedValue(undefined)
  })
  afterEach(() => {
    Object.defineProperty(window, 'top', ORIGINAL_TOP)
  })

  it('is ready with a ticket and sends no request until a code is entered', async () => {
    renderVerify()
    expect(await screen.findByLabelText('6-digit code')).toBeInTheDocument()
    expect(mocks.verify).not.toHaveBeenCalled()
    expect(mocks.complete).not.toHaveBeenCalled()
  })

  it('renders the code entry and verify button', async () => {
    renderVerify()
    expect(await screen.findByRole('heading', { level: 1, name: 'Two-factor authentication' })).toBeInTheDocument()
    expect(screen.getByLabelText('6-digit code')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Verify' })).toBeInTheDocument()
  })

  it('verifies when the sixth digit is entered', async () => {
    mocks.complete.mockReturnValue(new Promise(() => {}))
    renderVerify()
    const user = await enterCode('12345')
    expect(screen.getByRole('button', { name: 'Verify' })).toBeDisabled()
    await user.type(screen.getByLabelText('6-digit code'), '6')
    await waitFor(() => expect(mocks.verify).toHaveBeenCalledWith('ticket-1', '123456'))
    expect(await screen.findByRole('button', { name: 'Verifying...' })).toHaveAttribute('aria-disabled', 'true')
  })

  it('shows the lost device hint', async () => {
    renderVerify()
    expect(await screen.findByText('Lost your device? Contact your administrator to reset MFA.')).toBeInTheDocument()
  })

  it('returns successful MFA to the bound interaction', async () => {
    renderVerify(`/mfa/verify?redirect=${encodeURIComponent(RETURN_PATH)}`)
    await enterCode()
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/oauth/consent?interaction_uid=bound-uid'))
    expect(mocks.loginWithSocialTokens).toHaveBeenCalledWith('app-access', 'app-refresh', '/oauth/consent?interaction_uid=bound-uid')
    expect(getMfaTicket()).toBeNull()
  })

  it('returns a missing ticket to the same interaction', async () => {
    clearMfaTicket()
    renderVerify(`/mfa/verify?redirect=${encodeURIComponent(RETURN_PATH)}`)
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/oauth/consent?interaction_uid=bound-uid'))
  })

  it('keeps a rejected second factor on the verification page', async () => {
    mocks.verify.mockRejectedValue(axiosError(401, { statusCode: 401, code: 'MFA_CODE_INVALID', message: 'x' }))
    renderVerify()
    await enterCode()
    expect(await screen.findByText('Invalid code. Please try again.')).toBeInTheDocument()
    expect(getMfaTicket()).toEqual({ ticket: 'ticket-1', purpose: 'login_mfa' })
    expect(screen.getByLabelText('6-digit code')).toHaveValue('')
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(mocks.loginWithSocialTokens).not.toHaveBeenCalled()
  })

  it('shows the coded server message when completion fails', async () => {
    mocks.complete.mockRejectedValue(axiosError(429, { statusCode: 429, code: 'MFA_LOCKED', message: 'x' }))
    renderVerify()
    await enterCode()
    expect(await screen.findByText('Too many wrong codes. Wait before you try again.')).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/status code/)
  })

  it('shows the generic message for an unexpected verify error', async () => {
    mocks.complete.mockRejectedValue(new Error('boom'))
    renderVerify()
    await enterCode()
    expect(await screen.findByText('Invalid code. Please try again.')).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('boom')
  })

  // The ticket is used up by then: only a new sign-in goes on (ALY-331 D-11)
  it.each([
    ['no connection', new AxiosError('Network Error', 'ERR_NETWORK'), '/mfa/verify', 'Back to login', '/login'],
    ['429', axiosError(429, {}), '/mfa/verify', 'Back to login', '/login'],
    ['503', axiosError(503, {}), `/mfa/verify?redirect=${encodeURIComponent(RETURN_PATH)}`, 'Back to authorization', '/oauth/consent?interaction_uid=bound-uid'],
    ['an unexpected failure', new Error('boom'), '/mfa/verify', 'Back to login', '/login'],
  ])('offers a new sign-in when the session cannot start after an accepted code: %s', async (_name, cause, url, label, href) => {
    mocks.loginWithSocialTokens.mockRejectedValue(cause)
    renderVerify(url)
    await enterCode()
    expect(await screen.findByRole('link', { name: label })).toHaveAttribute('href', href)
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/Invalid code|boom/)
    expect(screen.queryByLabelText('6-digit code')).toBeNull()
    expect(getMfaTicket()).toBeNull()
    expect(mocks.complete).toHaveBeenCalledTimes(1)
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it('renders only the open in a new tab notice when framed', () => {
    Object.defineProperty(window, 'top', { configurable: true, get: () => ({}) })
    renderVerify()
    expect(screen.getByText('Open in a new tab')).toBeInTheDocument()
    expect(mocks.verify).not.toHaveBeenCalled()
    expect(screen.queryByLabelText('6-digit code')).toBeNull()
  })

  it('renders the logo lockup and mark inside the auth frame', async () => {
    const { container } = renderVerify()
    await screen.findByLabelText('6-digit code')
    expect(container.querySelector('[data-variant="lockup"]')).not.toBeNull()
    expect(container.querySelector('[data-variant="mark"]')).not.toBeNull()
  })

  it('sends an expired ticket back to login with the expired message', async () => {
    mocks.verify.mockRejectedValue(axiosError(401, { statusCode: 401, code: 'MFA_TICKET_INVALID', message: 'x' }))
    renderVerify()
    await enterCode()
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith('/login', { replace: true, state: { notice: 'Your verification session expired. Sign in again.' } }),
    )
    expect(getMfaTicket()).toBeNull()
  })

  it('renders the authenticator app subtitle', async () => {
    renderVerify()
    expect(await screen.findByText('Enter the code from your authenticator app')).toBeInTheDocument()
  })
})
