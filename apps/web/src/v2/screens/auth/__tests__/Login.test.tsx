import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AxiosError } from 'axios'
import { StrictMode } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ORIGINAL_TOP = Object.getOwnPropertyDescriptor(window, 'top') as PropertyDescriptor

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  navigate: vi.fn(),
  login: vi.fn(),
  assign: vi.fn(),
  socialBlocked: false,
}))
// The shipped list is empty and a constant: the hidden state is proved through the live hook (AC-22).
vi.mock('@/lib/pwa/social-standalone', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pwa/social-standalone')>()),
  useSocialSignInBlocked: () => mocks.socialBlocked,
}))
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => mocks.navigate,
}))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => ({ login: mocks.login }) }))
vi.mock('@/services/api', () => ({ default: { get: mocks.get, post: mocks.post } }))

import { forgetPasskeysEnabled } from '@/lib/api/passkeys'
import { landingUrl } from '@/lib/landing-url'
import { storeVerifier, takeReturnPath, takeVerifier } from '@/lib/oauth-pkce'
import { SOCIAL_BLOCKED_STANDALONE_TEXT } from '@/lib/pwa/social-standalone'

import { installPasskeyDevice } from '@/test/passkey-device'

import Login from '../Login'

function axiosError(status: number, data: unknown): AxiosError {
  return new AxiosError('Request failed with status code ' + status, 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: '',
    data,
    headers: {},
    config: { headers: {} } as never,
  })
}

function renderLogin(url: string | { pathname: string; search?: string; state: unknown } = '/login') {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <Login />
    </MemoryRouter>,
  )
}

/** Goes to the password step. */
async function toPassword(email = 'a@b.co') {
  const user = userEvent.setup()
  await user.type(screen.getByLabelText('Email'), email)
  await user.click(screen.getByRole('button', { name: 'Continue' }))
  await user.click(await screen.findByRole('button', { name: 'Enter your password' }))
  return user
}

async function fill(email = 'a@b.co', password = 'secret123') {
  const user = await toPassword(email)
  await user.type(screen.getByLabelText('Password'), password)
  return user
}

describe('Login', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.socialBlocked = false
    sessionStorage.clear()
    vi.stubGlobal('location', { ...window.location, assign: mocks.assign })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    Object.defineProperty(window, 'top', ORIGINAL_TOP)
  })

  it('renders the sign in heading and subtitle', () => {
    renderLogin()
    expect(screen.getByRole('heading', { level: 1, name: 'Sign in to your account' })).toBeInTheDocument()
    expect(screen.getByText('Enter your credentials to access your workspace')).toBeInTheDocument()
  })

  it('asks for the e-mail first, then for the password, with the focus on the field of the step', async () => {
    renderLogin()
    const email = screen.getByLabelText('Email')
    expect(email).toHaveAttribute('autocomplete', 'email')
    expect(email).toHaveFocus()
    expect(screen.queryByLabelText('Password')).toBeNull()
    await toPassword()
    expect(screen.getByText('a@b.co')).toBeInTheDocument()
    const password = screen.getByLabelText('Password')
    expect(password).toHaveAttribute('autocomplete', 'current-password')
    expect(password).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument()
  })

  it('renders social login buttons for Google and GitHub', () => {
    renderLogin()
    expect(screen.getByText('or continue with')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Google/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /GitHub/ })).toBeInTheDocument()
  })

  it('does not show the standalone social notice by default', () => {
    renderLogin()
    expect(screen.queryByText(SOCIAL_BLOCKED_STANDALONE_TEXT)).toBeNull()
  })

  it('keeps the passkey where the social buttons are hidden', async () => {
    const device = installPasskeyDevice()
    forgetPasskeysEnabled()
    mocks.get.mockResolvedValue({ data: { data: { enabled: true } } })
    mocks.socialBlocked = true
    renderLogin()
    expect(await screen.findByRole('button', { name: 'Sign in with a passkey' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Google/ })).toBeNull()
    device.remove()
    forgetPasskeysEnabled()
  })

  it('hides the social buttons and shows the D-12 text when standalone on a listed platform (AC-22)', () => {
    mocks.socialBlocked = true
    renderLogin()
    expect(screen.queryByRole('button', { name: /Google/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /GitHub/ })).toBeNull()
    expect(screen.queryByText('or continue with')).toBeNull()
    expect(
      screen.getByText("Social sign-in isn't available in the installed app on this device. Use your email and password."),
    ).toBeInTheDocument()
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
  })

  it('shows the signup closed state alone, without the standalone notice, when both apply', () => {
    mocks.socialBlocked = true
    renderLogin('/login?reason=signup_closed')
    expect(screen.queryByText(SOCIAL_BLOCKED_STANDALONE_TEXT)).toBeNull()
    expect(screen.getByRole('button', { name: 'Back to sign in' })).toBeInTheDocument()
  })

  it.each([
    ['password_changed', 'Your password was changed. Every device and AI tool connection was signed out. Sign in with your new password.'],
    ['password_updated', 'Your password was changed. Sign in with your new password.'],
  ])('says why after a password change (%s)', (reason, text) => {
    renderLogin(`/login?reason=${reason}`)
    expect(screen.getByRole('status')).toHaveTextContent(text)
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
  })

  describe('reminder of the passkeys', () => {
    const REMINDER =
      'If you have passkeys, they still work. Check them in Settings > Security and remove those of lost devices and any you did not add.'
    const serverHasPasskeys = (enabled: boolean) => mocks.get.mockResolvedValue({ data: { data: { enabled } } })
    beforeEach(() => forgetPasskeysEnabled())
    afterEach(() => {
      forgetPasskeysEnabled()
      Reflect.deleteProperty(window, 'electronAPI')
    })

    it.each(['password_changed', 'password_updated', 'signed_out_everywhere'])('follows %s', async (reason) => {
      serverHasPasskeys(true)
      renderLogin(`/login?reason=${reason}`)
      expect(await screen.findByText(REMINDER)).toBeInTheDocument()
      // Only once: a reload or another visit has no reason any more
      expect(mocks.navigate).toHaveBeenCalledWith('/login', { replace: true })
    })

    it('follows a password reset', async () => {
      serverHasPasskeys(true)
      renderLogin({ pathname: '/login', state: { notice: 'Your password was updated. Sign in with your new password.' } })
      expect(await screen.findByText(REMINDER)).toBeInTheDocument()
    })

    it.each(['/login', '/login?reason=sign_in_failed', { pathname: '/login', state: { notice: 'Your email is confirmed. Sign in to continue.' } }])(
      'is not on another visit: %j',
      async (url) => {
        const device = installPasskeyDevice()
        serverHasPasskeys(true)
        renderLogin(url)
        expect(await screen.findByRole('button', { name: 'Sign in with a passkey' })).toBeInTheDocument()
        expect(screen.queryByText(REMINDER)).toBeNull()
        device.remove()
      },
    )

    it('is not where the server has no passkeys', async () => {
      serverHasPasskeys(false)
      renderLogin('/login?reason=signed_out_everywhere')
      await waitFor(() => expect(mocks.get).toHaveBeenCalled())
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(screen.queryByText(REMINDER)).toBeNull()
      expect(screen.queryByRole('status')).toBeNull()
    })
  })

  it('renders the forgot password link in the password step', async () => {
    renderLogin()
    await toPassword()
    expect(screen.getByRole('link', { name: 'Forgot password?' })).toHaveAttribute('href', '/forgot-password')
  })

  it('renders the join the waitlist link to the landing', () => {
    renderLogin()
    const link = screen.getByRole('link', { name: 'Join the waitlist' })
    expect(link).toHaveAttribute('href', landingUrl('/'))
    expect(link).toHaveAttribute('target', '_blank')
    expect(link.getAttribute('rel')).toContain('noopener')
    expect(screen.queryByRole('link', { name: 'Contact us' })).not.toBeInTheDocument()
    expect(document.querySelector('a[href^="mailto:"]')).toBeNull()
  })

  it('renders the no account copy with the join the waitlist link', () => {
    renderLogin()
    const link = screen.getByRole('link', { name: 'Join the waitlist' })
    expect(link.parentElement).toHaveTextContent("Don't have an account? Join the waitlist")
  })

  it('toggles password visibility', async () => {
    renderLogin()
    const user = await toPassword()
    const password = screen.getByLabelText('Password')
    expect(password).toHaveAttribute('type', 'password')
    await user.click(screen.getByRole('button', { name: 'Show password' }))
    expect(password).toHaveAttribute('type', 'text')
    await user.click(screen.getByRole('button', { name: 'Hide password' }))
    expect(password).toHaveAttribute('type', 'password')
  })

  it('shows client validation messages and does not submit', async () => {
    const user = userEvent.setup()
    renderLogin()
    await user.type(screen.getByLabelText('Email'), 'not-an-email')
    await user.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await screen.findByText('Please enter a valid email address')).toBeInTheDocument()
    await user.clear(screen.getByLabelText('Email'))
    await toPassword()
    await user.type(screen.getByLabelText('Password'), 'short')
    await user.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(await screen.findByText('Password must be at least 8 characters')).toBeInTheDocument()
    expect(mocks.login).not.toHaveBeenCalled()
    await user.clear(screen.getByLabelText('Password'))
    await user.type(screen.getByLabelText('Password'), 'abcdefgh')
    await user.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(await screen.findByText('Password must contain at least one number')).toBeInTheDocument()
    await user.clear(screen.getByLabelText('Password'))
    await user.type(screen.getByLabelText('Password'), '12345678')
    await user.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(await screen.findByText('Password must contain at least one letter')).toBeInTheDocument()
    expect(mocks.login).not.toHaveBeenCalled()
  })

  it('submits valid credentials and navigates to the redirect target', async () => {
    mocks.login.mockResolvedValue({})
    renderLogin('/login?redirect=%2Fprojects%2Fx')
    const user = await fill()
    await user.click(screen.getByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/projects/x', { replace: true }))
    expect(mocks.login).toHaveBeenCalledWith({ email: 'a@b.co', password: 'secret123' })
  })

  it.each(['//evil', '\\\\evil', 'https://evil.example', 'javascript:alert(1)', '/hq//evil', '/a\u0000b', '///evil'])(
    'never navigates to the redirect %j',
    async (bad) => {
      mocks.login.mockResolvedValue({})
      renderLogin(`/login?redirect=${encodeURIComponent(bad)}`)
      const user = await fill()
      await user.click(screen.getByRole('button', { name: 'Sign in' }))
      await waitFor(() => expect(mocks.navigate).toHaveBeenCalled())
      for (const call of mocks.navigate.mock.calls) expect(call[0]).toBe('/')
    },
  )

  it('shows signing in state while the request is pending', async () => {
    mocks.login.mockReturnValue(new Promise(() => {}))
    renderLogin()
    const user = await fill()
    await user.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(await screen.findByRole('button', { name: /Signing in\.\.\./ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Google/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: /GitHub/ })).toBeDisabled()
  })

  it('shows the coded server message when credentials are rejected', async () => {
    mocks.login.mockRejectedValue(axiosError(401, { error: { message: 'Invalid email or password' } }))
    renderLogin()
    const user = await fill()
    await user.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(await screen.findByText(/Invalid email or password/)).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/status code/)
  })

  it('shows the email not verified notice for EMAIL_NOT_VERIFIED', async () => {
    mocks.login.mockRejectedValue(axiosError(401, { error: { message: { code: 'EMAIL_NOT_VERIFIED' } } }))
    mocks.post.mockResolvedValue({})
    renderLogin()
    const user = await fill()
    await user.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(await screen.findByText('Email not verified')).toBeInTheDocument()
    expect(screen.getByText('Please verify your email before logging in.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Resend verification email' }))
    await waitFor(() =>
      expect(mocks.post).toHaveBeenCalledWith('/api/auth/resend-verification', { email: 'a@b.co' }),
    )
    expect(await screen.findByRole('button', { name: /Email sent/ })).toBeDisabled()
  })

  it('reads EMAIL_NOT_VERIFIED from the normalized error code', async () => {
    // v1 read response.data.code; the v2 flow reads error.message.code, and the v1 shape does not trigger it.
    mocks.login.mockRejectedValue(axiosError(401, { code: 'EMAIL_NOT_VERIFIED' }))
    renderLogin()
    const user = await fill()
    await user.click(screen.getByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(mocks.login).toHaveBeenCalled())
    expect(screen.queryByText('Email not verified')).toBeNull()
  })

  it('shows the generic message for an unexpected login error', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.login.mockRejectedValue(new Error('boom Request failed with status code 500'))
    renderLogin()
    const user = await fill()
    await user.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/boom|status code|secret123/)
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret123')
    log.mockRestore()
  })

  it('renders the logo lockup and mark inside the auth frame', () => {
    const { container } = renderLogin()
    expect(container.querySelector('[data-variant="lockup"]')).not.toBeNull()
    expect(container.querySelector('[data-variant="mark"]')).not.toBeNull()
  })

  it('renders only the open in a new tab notice when framed', () => {
    Object.defineProperty(window, 'top', { configurable: true, get: () => ({}) })
    const getItem = vi.spyOn(Storage.prototype, 'getItem')
    renderLogin()
    expect(screen.getByText('Open in a new tab')).toBeInTheDocument()
    expect(screen.queryByLabelText('Email')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull()
    expect(getItem).not.toHaveBeenCalled()
    expect(mocks.post).not.toHaveBeenCalled()
    expect(mocks.assign).not.toHaveBeenCalled()
    getItem.mockRestore()
  })

  it('does not render prototype dev-only elements', () => {
    renderLogin()
    expect(screen.queryByText(/prototype flows/i)).toBeNull()
    expect(screen.queryByText(/wrongpass|newmfa|demo/i)).toBeNull()
  })

  it('starts social sign in at the API start URL with a PKCE challenge and a safe return path', async () => {
    renderLogin('/login?redirect=%2F%2Fevil')
    fireEvent.click(screen.getByRole('button', { name: /Google/ }))
    await waitFor(() => expect(mocks.assign).toHaveBeenCalled())
    const url = new URL(mocks.assign.mock.calls[0][0] as string, 'http://localhost')
    expect(url.pathname).toBe('/api/auth/oauth/google/start')
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(takeReturnPath()).toBe('/')
    expect(takeVerifier()).toBeTruthy()
  })

  it('shows the fixed success notice from the router state and clears the state', async () => {
    renderLogin({ pathname: '/login', state: { notice: 'Your email is confirmed. Sign in to continue.' } })
    expect(await screen.findByRole('status')).toHaveTextContent('Your email is confirmed. Sign in to continue.')
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/login', { replace: true, state: null }))
  })

  it.each([{ notice: 'Your verification session expired. Sign in again.' }, { queued: true }])(
    'keeps the redirect param when it clears the router state %j',
    async (state) => {
      renderLogin({ pathname: '/login', search: '?redirect=/accept-invite', state })
      expect(await screen.findByRole('status')).toBeInTheDocument()
      await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/login?redirect=/accept-invite', { replace: true, state: null }))
    },
  )

  it('ignores a notice that is not one of the fixed texts', () => {
    renderLogin({ pathname: '/login', state: { notice: '<b>Free text</b>' } })
    expect(screen.queryByRole('status')).toBeNull()
    expect(document.body.textContent).not.toContain('Free text')
    expect(mocks.navigate).not.toHaveBeenCalled()
  })
  describe('reason query', () => {
    const WAITLIST_COPY = "If you're already on the waitlist, hang tight — we'll email you when it's your turn. Not on the list yet?"

    it('shows the signup closed state instead of the form', () => {
      renderLogin('/login?reason=signup_closed')
      expect(screen.getByText(WAITLIST_COPY)).toBeInTheDocument()
      expect(screen.queryByLabelText('Email')).toBeNull()
      expect(screen.queryByRole('button', { name: /Google/ })).toBeNull()
      const link = screen.getByRole('link', { name: 'Join the waitlist' })
      expect(link).toHaveAttribute('href', landingUrl('/'))
      expect(link).toHaveAttribute('target', '_blank')
      expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    })

    it('returns to the login form from the signup closed state', async () => {
      const user = userEvent.setup()
      renderLogin('/login?reason=signup_closed')
      await user.click(screen.getByRole('button', { name: 'Back to sign in' }))
      expect(screen.getByLabelText('Email')).toBeInTheDocument()
      expect(screen.queryByText(WAITLIST_COPY)).toBeNull()
      expect(screen.getByRole('button', { name: /Google/ })).toBeInTheDocument()
    })

    it('shows a fixed alert and the form for sign_in_failed', () => {
      renderLogin('/login?reason=sign_in_failed')
      expect(screen.getByRole('alert')).toHaveTextContent("We couldn't complete your sign-in. Please try again.")
      expect(screen.getByLabelText('Email')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /Google/ })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /GitHub/ })).toBeInTheDocument()
    })

    it.each(['/login', '/login?reason=other', '/login?reason=%3Cscript%3Ealert(1)%3C%2Fscript%3E', '/login?reason='])(
      'shows no notice and never renders the raw value for %s',
      (url) => {
        renderLogin(url)
        expect(screen.queryByRole('alert')).toBeNull()
        expect(screen.queryByRole('status')).toBeNull()
        expect(screen.getByLabelText('Email')).toBeInTheDocument()
        expect(document.body.textContent).not.toMatch(/script|other/)
      },
    )

    it('strips the reason and keeps the redirect param', async () => {
      renderLogin('/login?reason=sign_in_failed&redirect=%2Fprojects%2Fx')
      await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/login?redirect=%2Fprojects%2Fx', { replace: true }))
    })

    it.each(['sign_in_failed', 'signup_closed'])('goes on to the invite after %s of a social sign-in that came from it', async (reason) => {
      storeVerifier('v'.repeat(43), '/accept-invite')
      render(
        <StrictMode>
          <MemoryRouter initialEntries={[`/login?reason=${reason}`]}>
            <Login />
          </MemoryRouter>
        </StrictMode>,
      )
      await waitFor(() => expect(mocks.navigate).toHaveBeenCalled())
      for (const call of mocks.navigate.mock.calls) expect(call).toEqual(['/login?redirect=/accept-invite', { replace: true }])
      expect(takeReturnPath()).toBeNull()
    })

    it.each(['/projects', '//evil.example', '/accept-invite?x=1'])('never follows the stored return path %s after a failed social sign-in', async (path) => {
      storeVerifier('v'.repeat(43), path)
      renderLogin('/login?reason=sign_in_failed')
      await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/login', { replace: true }))
    })

    it('leaves the stored return path alone without such a reason', () => {
      storeVerifier('v'.repeat(43), '/accept-invite')
      renderLogin('/login')
      expect(mocks.navigate).not.toHaveBeenCalled()
      expect(takeReturnPath()).toBe('/accept-invite')
    })

    it('strips an unknown reason too and does not navigate without a reason', async () => {
      renderLogin('/login?reason=zzz')
      await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/login', { replace: true }))
      mocks.navigate.mockClear()
      renderLogin('/login')
      expect(mocks.navigate).not.toHaveBeenCalled()
    })
  })
})
