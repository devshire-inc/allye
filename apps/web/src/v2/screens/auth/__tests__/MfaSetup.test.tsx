import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AxiosError } from 'axios'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ORIGINAL_TOP = Object.getOwnPropertyDescriptor(window, 'top') as PropertyDescriptor

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  loginWithSocialTokens: vi.fn(),
  enroll: vi.fn(),
  verifyEnrollment: vi.fn(),
  complete: vi.fn(),
}))
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => mocks.navigate,
}))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => ({ loginWithSocialTokens: mocks.loginWithSocialTokens }) }))
vi.mock('@/lib/api/auth-bridge', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  mfaEnroll: mocks.enroll,
  mfaVerifyEnrollment: mocks.verifyEnrollment,
  mfaComplete: mocks.complete,
}))

import { clearMfaTicket, getMfaTicket, setMfaTicket } from '@/lib/mfa-ticket-store'
import MfaSetup from '../MfaSetup'

const SECRET = 'JBSWY3DPEHPK3PXP'
const URI = `otpauth://totp/Allye?secret=${SECRET}`

function axiosError(status: number, data: unknown): AxiosError {
  return new AxiosError('Request failed with status code ' + status, 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: '',
    data,
    headers: {},
    config: { headers: {} } as never,
  })
}


function renderSetup(url = '/mfa/setup') {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <MfaSetup />
    </MemoryRouter>,
  )
}

async function toVerifyStep() {
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: "I've scanned the QR code" }))
  return user
}

describe('MfaSetup', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    clearMfaTicket()
    setMfaTicket('ticket-1', 'setup')
    mocks.enroll.mockResolvedValue({ factorId: 'factor-1', uri: URI, secret: SECRET })
    mocks.verifyEnrollment.mockResolvedValue(undefined)
    mocks.complete.mockResolvedValue({ accessToken: 'app-access', refreshToken: 'app-refresh' })
    mocks.loginWithSocialTokens.mockResolvedValue(undefined)
  })
  afterEach(() => {
    Object.defineProperty(window, 'top', ORIGINAL_TOP)
  })

  it('shows the setting up state while enrolling', async () => {
    mocks.enroll.mockReturnValue(new Promise(() => {}))
    renderSetup()
    expect(await screen.findByText('Setting up two-factor authentication...')).toBeInTheDocument()
  })

  it('shows the QR scan step after enroll succeeds', async () => {
    const { container } = renderSetup()
    expect(await screen.findByRole('heading', { level: 1, name: 'Set up two-factor authentication' })).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'QR code' }).querySelector('svg')).not.toBeNull()
    expect(container.textContent).toContain(SECRET)
    expect(screen.getByRole('button', { name: "I've scanned the QR code" })).toBeInTheDocument()
  })

  it('returns to the scan step from verify', async () => {
    renderSetup()
    const user = await toVerifyStep()
    await user.type(screen.getByLabelText('6-digit code'), '12')
    await user.click(screen.getByRole('button', { name: 'Back to QR code' }))
    expect(screen.getByRole('button', { name: "I've scanned the QR code" })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: "I've scanned the QR code" }))
    expect(screen.getByLabelText('6-digit code')).toHaveValue('')
  })

  it('verifies when the sixth digit is entered', async () => {
    renderSetup()
    const user = await toVerifyStep()
    expect(screen.getByRole('button', { name: 'Verify & Continue' })).toBeDisabled()
    await user.type(screen.getByLabelText('6-digit code'), '12345')
    expect(screen.getByRole('button', { name: 'Verify & Continue' })).toBeDisabled()
    await user.type(screen.getByLabelText('6-digit code'), '6')
    await waitFor(() => expect(mocks.verifyEnrollment).toHaveBeenCalledWith('ticket-1', 'factor-1', '123456'))
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/'))
    expect(getMfaTicket()).toBeNull()
  })

  it('ends the signed-in session that the new one replaces (ALY-311)', async () => {
    const token = (auth_time: number) => `h.${btoa(JSON.stringify({ auth_time }))}.s`
    const fetchMock = vi.fn(() => Promise.resolve(new Response()))
    vi.stubGlobal('fetch', fetchMock)
    localStorage.setItem('refresh_token', token(100))
    mocks.complete.mockResolvedValue({ accessToken: 'app-access', refreshToken: token(200) })
    renderSetup()
    const user = await toVerifyStep()
    await user.type(screen.getByLabelText('6-digit code'), '123456')
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/'))

    expect(fetchMock).toHaveBeenCalledWith('/api/auth/logout', expect.objectContaining({ body: JSON.stringify({ token: token(100) }) }))
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('shows the enroll error and back to login', async () => {
    mocks.enroll.mockRejectedValue(axiosError(503, { statusCode: 503, code: 'MFA_UNAVAILABLE', message: 'Verification is temporarily unavailable. Try again shortly.' }))
    renderSetup()
    expect(await screen.findByText('Failed to set up MFA')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to login' })).toHaveAttribute('href', '/login')
  })

  it('keeps a rejected code on the page without completing login', async () => {
    mocks.verifyEnrollment.mockRejectedValue(axiosError(401, { statusCode: 401, code: 'MFA_CODE_INVALID', message: 'x' }))
    renderSetup()
    const user = await toVerifyStep()
    await user.type(screen.getByLabelText('6-digit code'), '000000')
    expect(await screen.findByText('Invalid code. Please try again.')).toBeInTheDocument()
    expect(screen.getByLabelText('6-digit code')).toHaveValue('')
    expect(mocks.complete).not.toHaveBeenCalled()
    expect(mocks.loginWithSocialTokens).not.toHaveBeenCalled()
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(getMfaTicket()).toEqual({ ticket: 'ticket-1', purpose: 'setup' })
  })

  it('shows the coded server message when completion fails', async () => {
    mocks.complete.mockRejectedValue(axiosError(429, { statusCode: 429, code: 'MFA_LOCKED', message: 'x' }))
    renderSetup()
    const user = await toVerifyStep()
    await user.type(screen.getByLabelText('6-digit code'), '123456')
    expect(await screen.findByText('Too many wrong codes. Wait before you try again.')).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/status code/)
  })

  it('shows the generic message for an unexpected verify error', async () => {
    mocks.complete.mockRejectedValue(new Error('boom'))
    renderSetup()
    const user = await toVerifyStep()
    await user.type(screen.getByLabelText('6-digit code'), '123456')
    expect(await screen.findByText('Invalid code. Please try again.')).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('boom')
  })

  // The ticket is used up by then: only a new sign-in goes on (ALY-331 D-11)
  it.each([
    ['no connection', new AxiosError('Network Error', 'ERR_NETWORK'), '/mfa/setup', 'Back to login', '/login'],
    ['503', axiosError(503, {}), `/mfa/setup?redirect=${encodeURIComponent('/oauth/consent?interaction_uid=bound-uid')}`, 'Back to authorization', '/oauth/consent?interaction_uid=bound-uid'],
    ['an unexpected failure', new Error('boom'), '/mfa/setup', 'Back to login', '/login'],
  ])('offers a new sign-in when the session cannot start after an accepted code: %s', async (_name, cause, url, label, href) => {
    mocks.loginWithSocialTokens.mockRejectedValue(cause)
    renderSetup(url)
    const user = await toVerifyStep()
    await user.type(screen.getByLabelText('6-digit code'), '123456')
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
    renderSetup()
    expect(screen.getByText('Open in a new tab')).toBeInTheDocument()
    expect(mocks.enroll).not.toHaveBeenCalled()
    expect(screen.queryByRole('img', { name: 'QR code' })).toBeNull()
  })

  it('renders the logo lockup and mark inside the auth frame', async () => {
    const { container } = renderSetup()
    await screen.findByRole('button', { name: "I've scanned the QR code" })
    expect(container.querySelector('[data-variant="lockup"]')).not.toBeNull()
    expect(container.querySelector('[data-variant="mark"]')).not.toBeNull()
  })

  it('sends an expired ticket back to login with the expired message', async () => {
    mocks.verifyEnrollment.mockRejectedValue(axiosError(401, { statusCode: 401, code: 'MFA_TICKET_INVALID', message: 'x' }))
    renderSetup()
    const user = await toVerifyStep()
    await user.type(screen.getByLabelText('6-digit code'), '123456')
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith('/login', { replace: true, state: { notice: 'Your verification session expired. Sign in again.' } }),
    )
    expect(getMfaTicket()).toBeNull()
  })

  it('shows the fallback message when enroll fails without a message', async () => {
    mocks.enroll.mockRejectedValue(new Error('boom'))
    renderSetup()
    expect(await screen.findByText('Failed to set up MFA')).toBeInTheDocument()
  })

  it('shows verifying and the verify and continue label', async () => {
    mocks.verifyEnrollment.mockReturnValue(new Promise(() => {}))
    renderSetup()
    const user = await toVerifyStep()
    expect(screen.getByRole('button', { name: 'Verify & Continue' })).toBeInTheDocument()
    await user.type(screen.getByLabelText('6-digit code'), '123456')
    expect(await screen.findByRole('button', { name: 'Verifying...' })).toHaveAttribute('aria-disabled', 'true')
  })

  it('renders the setup heading scan instruction manual code line and six digit prompt', async () => {
    renderSetup()
    expect(await screen.findByRole('heading', { level: 1, name: 'Set up two-factor authentication' })).toBeInTheDocument()
    expect(
      screen.getByText('Scan this QR code with your authenticator app (Google Authenticator, Authy, etc.)'),
    ).toBeInTheDocument()
    expect(screen.getByText("Can't scan? Enter this code manually:")).toBeInTheDocument()
    await toVerifyStep()
    expect(screen.getByText('Enter the 6-digit code from your authenticator app')).toBeInTheDocument()
  })
})
