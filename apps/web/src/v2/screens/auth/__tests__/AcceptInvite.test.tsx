import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AxiosError } from 'axios'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ORIGINAL_TOP = Object.getOwnPropertyDescriptor(window, 'top') as PropertyDescriptor
const mocks = vi.hoisted(() => ({
  /** Every request but the preview, which has its own answer. */
  post: vi.fn(),
  preview: vi.fn(),
  get: vi.fn(),
  auth: { isAuthenticated: false, isLoading: false, logout: vi.fn(), refreshProfile: vi.fn() },
}))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => mocks.auth }))
vi.mock('@/services/api', () => {
  const post = (url: string, ...rest: unknown[]) => (url.endsWith('/preview') ? mocks.preview : mocks.post)(url, ...rest)
  const api = { post, get: mocks.get }
  return { api, default: api, holdSignInRedirect: vi.fn() }
})

import AcceptInvite from '../AcceptInvite'
import { clearPendingInvite, holdJoinPass, savePendingInvite } from '../lib/pending-invite-store'

const invited = (step: 'password' | 'sign_in', organizationName = 'Acme') => ({ data: { data: { organizationName, step } } })

function axiosError(status: number, data: unknown): AxiosError {
  return new AxiosError('Request failed with status code ' + status, 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: '',
    data,
    headers: {},
    config: { headers: {} } as never,
  })
}

function renderScreen(url = '/accept-invite?t=inv-1') {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[url]}>
        <AcceptInvite />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

/** The password form, once the preview answered. */
async function renderForm() {
  const view = renderScreen()
  await screen.findByLabelText('Password')
  return view
}

const VERSIONS = { data: { data: { terms: 't1', privacy: 'p1' } } }

async function tick(user = userEvent.setup()) {
  const box = screen.getByRole('checkbox')
  await waitFor(() => expect(box).toBeEnabled())
  await user.click(box)
  return user
}

async function fill(password = 'secret123', confirm = password, accept = true) {
  const user = userEvent.setup()
  await user.type(screen.getByLabelText('Password'), password)
  await user.type(screen.getByLabelText('Confirm Password'), confirm)
  if (accept) await tick(user)
  await user.click(screen.getByRole('button', { name: 'Activate Account' }))
}

describe('AcceptInvite', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    clearPendingInvite()
    Object.assign(mocks.auth, { isAuthenticated: false, isLoading: false })
    mocks.auth.refreshProfile.mockResolvedValue(undefined)
    mocks.preview.mockResolvedValue(invited('password'))
    mocks.get.mockResolvedValue(VERSIONS)
    window.history.replaceState(null, '', '/')
  })
  afterEach(() => {
    Object.defineProperty(window, 'top', ORIGINAL_TOP)
  })

  it('renders the invited badge and heading with a token', async () => {
    await renderForm()
    expect(screen.getByText("You're invited!")).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Activate your account' })).toBeInTheDocument()
  })

  it('renders password fields and submit button with a token', async () => {
    await renderForm()
    expect(screen.getByLabelText('Password')).toHaveAttribute('autocomplete', 'new-password')
    expect(screen.getByLabelText('Confirm Password')).toBeInTheDocument()
    expect(screen.getByRole('list', { name: 'Password requirements' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Activate Account' })).toBeInTheDocument()
  })

  it('toggles password visibility on both fields', async () => {
    await renderForm()
    const user = userEvent.setup()
    const toggles = screen.getAllByRole('button', { name: 'Show password' })
    await user.click(toggles[0])
    expect(screen.getByLabelText('Password')).toHaveAttribute('type', 'text')
    await user.click(toggles[1])
    expect(screen.getByLabelText('Confirm Password')).toHaveAttribute('type', 'text')
  })

  it('shows password validation messages', async () => {
    await renderForm()
    await fill('short', 'other')
    expect(await screen.findByText('Password must be at least 8 characters')).toBeInTheDocument()
    expect(screen.getByText('Passwords do not match')).toBeInTheDocument()
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it('shows the activating and activated states', async () => {
    mocks.post.mockReturnValueOnce(new Promise(() => {}))
    const first = await renderForm()
    await fill()
    expect(await screen.findByRole('button', { name: /Activating account/ })).toHaveAttribute('aria-disabled', 'true')
    first.unmount()
    mocks.post.mockResolvedValueOnce({ data: { message: 'ok' } })
    await renderForm()
    await fill()
    expect(await screen.findByRole('heading', { level: 1, name: 'Account activated!' })).toBeInTheDocument()
  })

  it('shows the expired state when no token is provided', async () => {
    renderScreen('/accept-invite')
    expect(await screen.findByRole('heading', { level: 1, name: 'Invite link expired' })).toBeInTheDocument()
    expect(screen.getByText('This invite link has expired or is invalid.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to Login' })).toHaveAttribute('href', '/login')
  })

  it('shows the coded server message when activation fails', async () => {
    mocks.post.mockRejectedValue(axiosError(410, { statusCode: 410, code: 'LINK_EXPIRED', message: 'gone' }))
    await renderForm()
    await fill()
    expect(
      await screen.findByText('This link has expired or was already used. Request a new one.'),
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Request a new link' })).toHaveAttribute('href', '/login')
    expect(document.body.textContent).not.toMatch(/status code/)
  })

  it('shows the message of each link error code with the Request a new link action', async () => {
    for (const [status, code, text] of [
      [409, 'LINK_USED', 'This link has expired or was already used. Request a new one.'],
      [400, 'LINK_INVALID_TYPE', 'This link has expired or was already used. Request a new one.'],
    ] as const) {
      mocks.post.mockRejectedValue(axiosError(status, { statusCode: status, code, message: 'x' }))
      const view = await renderForm()
      await fill()
      expect(await screen.findByText(text)).toBeInTheDocument()
      expect(screen.getByRole('link', { name: 'Request a new link' })).toBeInTheDocument()
      view.unmount()
    }
  })

  it('shows the mail messages for MAIL_UNAVAILABLE and MAIL_RATE_LIMITED', async () => {
    mocks.post.mockRejectedValue(axiosError(503, { statusCode: 503, code: 'MAIL_UNAVAILABLE', message: 'x' }))
    const first = await renderForm()
    await fill()
    expect(await screen.findByText('We could not send the email. Try again in a few minutes.')).toBeInTheDocument()
    first.unmount()
    mocks.post.mockRejectedValue(axiosError(429, { statusCode: 429, code: 'MAIL_RATE_LIMITED', message: 'x' }))
    await renderForm()
    await fill()
    expect(await screen.findByText('Too many emails sent. Wait a few minutes and try again.')).toBeInTheDocument()
  })

  it('accepts nothing on load, strips ?t= and posts the link token, password and terms versions only on submit', async () => {
    window.history.replaceState(null, '', '/accept-invite?t=inv-1')
    mocks.post.mockResolvedValue({ data: { message: 'ok' } })
    await renderForm()
    await waitFor(() => expect(window.location.search).toBe(''))
    expect(mocks.post).not.toHaveBeenCalled()
    await fill()
    await waitFor(() =>
      expect(mocks.post).toHaveBeenCalledWith('/api/auth/accept-invite', {
        linkToken: 'inv-1',
        password: 'secret123',
        acceptedTerms: true,
        termsVersion: 't1',
        privacyVersion: 'p1',
      }),
    )
    expect(mocks.post).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem('access_token')).toBeNull()
  })

  it('renders the unticked terms checkbox with both links and keeps submit disabled until ticked and loaded', async () => {
    let resolve!: (value: typeof VERSIONS) => void
    mocks.get.mockReturnValue(new Promise((r) => (resolve = r)))
    await renderForm()
    const box = screen.getByRole('checkbox')
    expect(box).not.toBeChecked()
    expect(screen.getByRole('link', { name: 'Terms of Use' })).toHaveAttribute('target', '_blank')
    expect(screen.getByRole('link', { name: 'Privacy Policy' })).toBeInTheDocument()
    const submit = screen.getByRole('button', { name: 'Activate Account' })
    expect(submit).toBeDisabled()
    expect(box).toBeDisabled()
    resolve(VERSIONS)
    await waitFor(() => expect(box).toBeEnabled())
    expect(submit).toBeDisabled()
    await userEvent.setup().click(box)
    expect(submit).toBeEnabled()
    await userEvent.setup().click(box)
    expect(submit).toBeDisabled()
    expect(mocks.get).toHaveBeenCalledWith('/api/legal/versions')
  })

  it('shows the stale message on 409, refetches, keeps the passwords and unticks when the versions changed', async () => {
    mocks.get.mockResolvedValueOnce(VERSIONS).mockResolvedValue({ data: { data: { terms: 't2', privacy: 'p1' } } })
    mocks.post.mockRejectedValueOnce(
      axiosError(409, { error: { message: { code: 'TERMS_VERSION_STALE', termsVersion: 't2', privacyVersion: 'p1' } } }),
    )
    await renderForm()
    await fill()
    expect(await screen.findByText('The Terms were updated. Review and accept the new version.')).toBeInTheDocument()
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByRole('checkbox')).toBeEnabled())
    expect(screen.getByRole('checkbox')).not.toBeChecked()
    expect(screen.getByLabelText('Password')).toHaveValue('secret123')
    expect(screen.getByLabelText('Confirm Password')).toHaveValue('secret123')
    expect(screen.getByRole('button', { name: 'Activate Account' })).toBeDisabled()
    await userEvent.setup().click(screen.getByRole('checkbox'))
    mocks.post.mockResolvedValueOnce({ data: { message: 'ok' } })
    await userEvent.setup().click(screen.getByRole('button', { name: 'Activate Account' }))
    await waitFor(() =>
      expect(mocks.post).toHaveBeenLastCalledWith('/api/auth/accept-invite', {
        linkToken: 'inv-1',
        password: 'secret123',
        acceptedTerms: true,
        termsVersion: 't2',
        privacyVersion: 'p1',
      }),
    )
  })

  it('shows the not-accepted message on 422 and keeps the form usable', async () => {
    mocks.post.mockRejectedValueOnce(axiosError(422, { error: { message: { code: 'TERMS_NOT_ACCEPTED' } } }))
    await renderForm()
    await fill()
    expect(await screen.findByText('Accept the Terms of Use and Privacy Policy to continue.')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Accept the Terms of Use')
    expect(screen.getByLabelText('Password')).toHaveValue('secret123')
    expect(screen.queryByRole('heading', { name: 'Account activated!' })).toBeNull()
  })

  it('keeps the password values and disables submit while the versions reload', async () => {
    mocks.post.mockRejectedValueOnce(axiosError(409, { error: { message: { code: 'TERMS_VERSION_STALE' } } }))
    let resolve!: (value: typeof VERSIONS) => void
    mocks.get.mockResolvedValueOnce(VERSIONS).mockReturnValueOnce(new Promise((r) => (resolve = r)))
    await renderForm()
    await fill()
    await screen.findByText('The Terms were updated. Review and accept the new version.')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Activate Account' })).toBeDisabled())
    expect(screen.getByLabelText('Password')).toHaveValue('secret123')
    resolve(VERSIONS)
    await waitFor(() => expect(screen.getByRole('checkbox')).toBeEnabled())
    expect(screen.getByRole('checkbox')).toBeChecked()
    expect(screen.getByRole('button', { name: 'Activate Account' })).toBeEnabled()
    expect(screen.getByLabelText('Password')).toHaveValue('secret123')
  })

  it('shows a retry when the versions fail to load and keeps submit disabled', async () => {
    mocks.get.mockRejectedValueOnce(new Error('x'))
    await renderForm()
    expect(await screen.findByText('We could not load the current Terms. Try again.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Activate Account' })).toBeDisabled()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByRole('checkbox')).toBeEnabled())
    expect(screen.queryByText('We could not load the current Terms. Try again.')).toBeNull()
  })

  it('sends no referrer while mounted', async () => {
    const view = await renderForm()
    expect(document.head.querySelector('meta[name="referrer"][content="no-referrer"]')).not.toBeNull()
    view.unmount()
    expect(document.head.querySelector('meta[name="referrer"]')).toBeNull()
  })

  it('disables the submit button while the request is in flight (no double submit)', async () => {
    mocks.post.mockReturnValue(new Promise(() => {}))
    await renderForm()
    await fill()
    const button = await screen.findByRole('button', { name: /Activating account/ })
    await userEvent.setup().click(button)
    expect(mocks.post).toHaveBeenCalledTimes(1)
  })

  it('shows the fallback message when activation fails without an API message', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.post.mockRejectedValue(new Error('boom'))
    await renderForm()
    await fill()
    expect(
      await screen.findByText('Failed to activate account. Please try again or request a new invite.'),
    ).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/boom|secret123/)
    log.mockRestore()
  })

  it('shows a message after a network error and keeps the form usable', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.post.mockRejectedValue(new AxiosError('Network Error', 'ERR_NETWORK'))
    await renderForm()
    await fill()
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Activate Account' })).toBeEnabled()
    log.mockRestore()
  })

  it('renders only the open in a new tab notice when framed', () => {
    window.history.replaceState(null, '', '/#access_token=hash-tok')
    Object.defineProperty(window, 'top', { configurable: true, get: () => ({}) })
    renderScreen('/accept-invite')
    expect(screen.getByText('Open in a new tab')).toBeInTheDocument()
    expect(screen.queryByLabelText('Password')).toBeNull()
    expect(window.location.hash).toBe('#access_token=hash-tok')
  })

  it('renders the logo lockup and mark inside the auth frame', async () => {
    const { container } = await renderForm()
    await waitFor(() => expect(container.querySelector('[data-variant="lockup"]')).not.toBeNull())
    expect(container.querySelector('[data-variant="mark"]')).not.toBeNull()
  })

  // ALY-332 AC-08, AC-15, NFR-02
  it('names the organization on the password form', async () => {
    await renderForm()
    expect(screen.getByText('Acme')).toBeInTheDocument()
  })

  it('shows the organization name as plain text', async () => {
    mocks.preview.mockResolvedValue(invited('sign_in', '<img src=x> Acme'))
    renderScreen()
    expect(await screen.findByText('<img src=x> Acme')).toBeInTheDocument()
    expect(document.querySelector('img[src="x"]')).toBeNull()
  })

  it('asks a signed-out person with an account to sign in, without a password form or the terms', async () => {
    mocks.preview.mockResolvedValue(invited('sign_in'))
    renderScreen()
    expect(await screen.findByRole('button', { name: 'Sign in to join' })).toBeEnabled()
    expect(screen.getByText('Acme')).toBeInTheDocument()
    expect(screen.queryByLabelText('Password')).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Join' })).toBeNull()
  })

  it('joins a signed-in person by keyboard and announces it', async () => {
    mocks.auth.isAuthenticated = true
    mocks.preview.mockResolvedValue(invited('sign_in'))
    mocks.post.mockResolvedValue({ data: { data: { message: 'ok' } } })
    renderScreen()
    const button = await screen.findByRole('button', { name: 'Join' })
    expect(mocks.post).not.toHaveBeenCalled()
    button.focus()
    await userEvent.setup().keyboard('{Enter}')
    expect(await screen.findByRole('status')).toHaveTextContent('You joined Acme')
    expect(screen.getByRole('button', { name: 'Continue to Allye' })).toHaveFocus()
  })

  it('offers another account when the invite is for another person', async () => {
    mocks.auth.isAuthenticated = true
    mocks.preview.mockResolvedValue(invited('sign_in'))
    mocks.post.mockRejectedValue(axiosError(403, { error: { statusCode: 403, message: { code: 'INVITE_OTHER_PERSON', message: 'x' } } }))
    renderScreen()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Join' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('This invitation was sent to another person.')
    await user.click(screen.getByRole('button', { name: 'Use another account' }))
    expect(mocks.auth.logout).toHaveBeenCalledWith('/login?redirect=/accept-invite')
  })

  it('joins with the pass and says that the sign-in follows', async () => {
    savePendingInvite('inv-1')
    holdJoinPass('inv-1', 'jp')
    mocks.preview.mockResolvedValue(invited('sign_in'))
    mocks.post.mockResolvedValue({ data: { data: { message: 'ok' } } })
    renderScreen('/accept-invite')
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Join' }))
    expect(await screen.findByRole('status')).toHaveTextContent('You joined Acme. Redirecting you to sign in...')
  })

  it('shows why a cancelled invite cannot be used', async () => {
    mocks.preview.mockRejectedValue(
      axiosError(400, { error: { statusCode: 400, message: 'Your membership in this organization is not active.' } }),
    )
    renderScreen()
    expect(await screen.findByRole('alert')).toHaveTextContent('Your membership in this organization is not active.')
    expect(screen.getByRole('link', { name: 'Back to Login' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('offers a retry when the invite cannot be loaded', async () => {
    mocks.preview.mockRejectedValueOnce(new AxiosError('Network Error', 'ERR_NETWORK')).mockResolvedValue(invited('sign_in'))
    renderScreen()
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: 'Sign in to join' })).toBeInTheDocument()
  })

  it('says that an invitation was already used and offers the sign-in', async () => {
    mocks.preview.mockRejectedValue(axiosError(409, { error: { statusCode: 409, message: { code: 'LINK_USED', message: 'x' } } }))
    renderScreen()
    expect(await screen.findByRole('heading', { level: 1, name: 'Invitation already used' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login')
    expect(document.body.textContent).not.toMatch(/expired|new invite/i)
  })
})
