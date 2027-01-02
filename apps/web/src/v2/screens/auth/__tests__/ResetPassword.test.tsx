import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AxiosError } from 'axios'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ORIGINAL_TOP = Object.getOwnPropertyDescriptor(window, 'top') as PropertyDescriptor
const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))
vi.mock('@/services/api', () => ({ api: { post: mocks.post }, default: { get: mocks.get, post: mocks.post } }))

import { forgetPasskeysEnabled } from '@/lib/api/passkeys'

import ResetPassword from '../ResetPassword'

function axiosError(status: number, data: unknown): AxiosError {
  return new AxiosError('Request failed with status code ' + status, 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: '',
    data,
    headers: {},
    config: { headers: {} } as never,
  })
}

function renderScreen(url = '/reset-password?t=tok-1') {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[url]}>
        <ResetPassword />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

async function fill(password = 'secret123', confirm = password) {
  const user = userEvent.setup()
  await user.type(screen.getByLabelText('New Password'), password)
  await user.type(screen.getByLabelText('Confirm Password'), confirm)
  await user.click(screen.getByRole('button', { name: 'Reset Password' }))
}

describe('ResetPassword', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.history.replaceState(null, '', '/')
  })
  afterEach(() => {
    Object.defineProperty(window, 'top', ORIGINAL_TOP)
  })

  it('renders the form heading when a token is present', () => {
    renderScreen()
    expect(screen.getByRole('heading', { level: 1, name: 'Reset your password' })).toBeInTheDocument()
    expect(screen.getByText('Enter your new password below.')).toBeInTheDocument()
  })

  it.each([true, false])('says that passkeys stay when the server has them: %s', async (enabled) => {
    forgetPasskeysEnabled()
    mocks.get.mockResolvedValue({ data: { data: { enabled } } })
    renderScreen()
    await waitFor(() => expect(mocks.get).toHaveBeenCalledWith('/api/auth/passkeys/availability'))
    const reminder = 'If you have passkeys, they still work. Check them in Settings > Security and remove those of lost devices and any you did not add.'
    if (enabled) expect(await screen.findByText(reminder)).toBeInTheDocument()
    else expect(screen.queryByText(reminder)).toBeNull()
    forgetPasskeysEnabled()
  })

  it('renders password fields and submit button with a token', () => {
    renderScreen()
    expect(screen.getByLabelText('New Password')).toHaveAttribute('autocomplete', 'new-password')
    expect(screen.getByLabelText('Confirm Password')).toBeInTheDocument()
    expect(screen.getByRole('list', { name: 'Password requirements' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reset Password' })).toBeInTheDocument()
  })

  it('renders the back to login link in the form state', () => {
    renderScreen()
    expect(screen.getByRole('link', { name: 'Back to login' })).toHaveAttribute('href', '/login')
  })

  it('reads the link token and posts it on submit', async () => {
    mocks.post.mockResolvedValue({ data: { message: 'ok' } })
    renderScreen('/reset-password?t=from-query')
    await fill()
    await waitFor(() =>
      expect(mocks.post).toHaveBeenCalledWith('/api/auth/reset-password', {
        linkToken: 'from-query',
        newPassword: 'secret123',
      }),
    )
    expect(mocks.post).toHaveBeenCalledTimes(1)
    expect(localStorage.length).toBe(0)
  })

  it.each(['?token=old', '#access_token=from-hash&type=recovery'])(
    'AC-11: %s is removed from the URL, sends nothing and shows the expired link',
    async (tail) => {
      window.history.replaceState(null, '', `/reset-password${tail}`)
      renderScreen(`/reset-password${tail.split('#')[0]}`)
      expect(await screen.findByRole('heading', { level: 1, name: 'Link expired' })).toBeInTheDocument()
      expect(window.location.search + window.location.hash).toBe('')
      expect(screen.queryByLabelText('New Password')).toBeNull()
      expect(mocks.post).not.toHaveBeenCalled()
    },
  )

  it('makes no request on load and strips ?t= from the URL', async () => {
    window.history.replaceState(null, '', '/reset-password?t=tok-1&keep=1')
    renderScreen('/reset-password?t=tok-1&keep=1')
    await waitFor(() => expect(window.location.search).toBe('?keep=1'))
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it('sends no referrer while mounted', () => {
    const view = renderScreen()
    expect(document.head.querySelector('meta[name="referrer"][content="no-referrer"]')).not.toBeNull()
    view.unmount()
    expect(document.head.querySelector('meta[name="referrer"]')).toBeNull()
  })

  it('does not post twice on a double submit', async () => {
    mocks.post.mockReturnValue(new Promise(() => {}))
    renderScreen()
    await fill()
    const button = await screen.findByRole('button', { name: /Resetting/ })
    await userEvent.setup().click(button)
    expect(mocks.post).toHaveBeenCalledTimes(1)
  })

  it('toggles new password visibility', async () => {
    renderScreen()
    const user = userEvent.setup()
    const field = screen.getByLabelText('New Password')
    expect(field).toHaveAttribute('type', 'password')
    await user.click(screen.getAllByRole('button', { name: 'Show password' })[0])
    expect(field).toHaveAttribute('type', 'text')
  })

  it('toggles confirm password visibility', async () => {
    renderScreen()
    const user = userEvent.setup()
    const field = screen.getByLabelText('Confirm Password')
    await user.click(screen.getAllByRole('button', { name: 'Show password' })[1])
    expect(field).toHaveAttribute('type', 'text')
  })

  it('shows password validation messages', async () => {
    renderScreen()
    await fill('short', 'other')
    expect(await screen.findByText('Password must be at least 8 characters')).toBeInTheDocument()
    expect(screen.getByText('Passwords do not match')).toBeInTheDocument()
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it('submits the reset and shows the success state', async () => {
    mocks.post.mockResolvedValue({ data: { message: 'ok' } })
    renderScreen()
    await fill()
    expect(await screen.findByRole('heading', { level: 1, name: 'Password reset successfully' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Go to Login' })).toHaveAttribute('href', '/login')
  })

  it('shows the resetting state while pending', async () => {
    mocks.post.mockReturnValue(new Promise(() => {}))
    renderScreen()
    await fill()
    expect(await screen.findByRole('button', { name: /Resetting/ })).toHaveAttribute('aria-disabled', 'true')
  })

  it('shows the expired state when no token is provided', () => {
    renderScreen('/reset-password')
    expect(screen.getByRole('heading', { level: 1, name: 'Link expired' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Request New Link' })).toHaveAttribute('href', '/forgot-password')
    expect(screen.getByRole('link', { name: 'Back to Login' })).toHaveAttribute('href', '/login')
  })

  it('shows the coded server message when reset fails', async () => {
    mocks.post.mockRejectedValue(axiosError(409, { statusCode: 409, code: 'LINK_USED', message: 'used' }))
    renderScreen()
    await fill()
    expect(
      await screen.findByText('This link has expired or was already used. Request a new one.'),
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Request a new link' })).toHaveAttribute('href', '/forgot-password')
    expect(document.body.textContent).not.toMatch(/status code/)
  })

  it('shows the fallback message when reset fails without an API message', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.post.mockRejectedValue(new Error('boom'))
    renderScreen()
    await fill()
    expect(
      await screen.findByText('Failed to reset password. The link may have expired.'),
    ).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/boom|secret123/)
    log.mockRestore()
  })

  it('shows a message after a network error and keeps the form usable', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.post.mockRejectedValue(new AxiosError('Network Error', 'ERR_NETWORK'))
    renderScreen()
    await fill()
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reset Password' })).toBeEnabled()
    log.mockRestore()
  })

  it('shows the mail messages for MAIL_UNAVAILABLE and MAIL_RATE_LIMITED', async () => {
    mocks.post.mockRejectedValue(axiosError(503, { statusCode: 503, code: 'MAIL_UNAVAILABLE', message: 'x' }))
    const first = renderScreen()
    await fill()
    expect(await screen.findByText('We could not send the email. Try again in a few minutes.')).toBeInTheDocument()
    first.unmount()
    mocks.post.mockRejectedValue(axiosError(429, { statusCode: 429, code: 'MAIL_RATE_LIMITED', message: 'x' }))
    renderScreen()
    await fill()
    expect(await screen.findByText('Too many emails sent. Wait a few minutes and try again.')).toBeInTheDocument()
  })

  it('renders only the open in a new tab notice when framed', () => {
    window.history.replaceState(null, '', '/#access_token=hash-tok')
    Object.defineProperty(window, 'top', { configurable: true, get: () => ({}) })
    renderScreen('/reset-password')
    expect(screen.getByText('Open in a new tab')).toBeInTheDocument()
    expect(screen.queryByLabelText('New Password')).toBeNull()
    expect(window.location.hash).toBe('#access_token=hash-tok')
  })

  it('renders the logo lockup and mark inside the auth frame', () => {
    const { container } = renderScreen()
    expect(container.querySelector('[data-variant="lockup"]')).not.toBeNull()
    expect(container.querySelector('[data-variant="mark"]')).not.toBeNull()
  })
})
