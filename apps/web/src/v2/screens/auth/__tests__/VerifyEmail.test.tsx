import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AxiosError } from 'axios'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ORIGINAL_TOP = Object.getOwnPropertyDescriptor(window, 'top') as PropertyDescriptor
const mocks = vi.hoisted(() => ({ post: vi.fn() }))
vi.mock('@/services/api', () => ({ api: { post: mocks.post }, default: { post: mocks.post } }))

import VerifyEmail from '../VerifyEmail'

function axiosError(status: number, data: unknown): AxiosError {
  return new AxiosError('Request failed with status code ' + status, 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: '',
    data,
    headers: {},
    config: { headers: {} } as never,
  })
}

function renderScreen(url = '/verify-email?t=tok-1') {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <VerifyEmail />
    </MemoryRouter>,
  )
}

const FIXED = 'Invalid or expired verification token. Please try again or request a new verification email.'

describe('VerifyEmail', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.history.replaceState(null, '', '/')
  })
  afterEach(() => {
    Object.defineProperty(window, 'top', ORIGINAL_TOP)
  })

  async function confirm() {
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Confirm email' }))
  }

  it('renders the verifying state', async () => {
    mocks.post.mockReturnValue(new Promise(() => {}))
    renderScreen()
    await confirm()
    expect(await screen.findByRole('heading', { level: 1, name: 'Verifying your email' })).toBeInTheDocument()
    expect(screen.getByText('Please wait while we verify your email address...')).toBeInTheDocument()
  })

  it('makes no request on load: it asks for a click, strips ?t= and posts {linkToken} on Confirm', async () => {
    window.history.replaceState(null, '', '/verify-email?t=tok-1')
    mocks.post.mockResolvedValue({ data: { message: 'ok' } })
    renderScreen()
    expect(await screen.findByRole('button', { name: 'Confirm email' })).toBeInTheDocument()
    expect(window.location.search).toBe('')
    expect(mocks.post).not.toHaveBeenCalled()
    await confirm()
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/auth/verify-email', { linkToken: 'tok-1' }))
    expect(mocks.post).toHaveBeenCalledTimes(1)
  })

  it('sends no referrer while mounted', async () => {
    const view = renderScreen()
    await screen.findByRole('button', { name: 'Confirm email' })
    expect(document.head.querySelector('meta[name="referrer"][content="no-referrer"]')).not.toBeNull()
    view.unmount()
    expect(document.head.querySelector('meta[name="referrer"]')).toBeNull()
  })

  it('shows the email verified state', async () => {
    mocks.post.mockResolvedValue({ data: { message: 'ok' } })
    renderScreen()
    await confirm()
    expect(await screen.findByRole('heading', { level: 1, name: 'Email verified!' })).toBeInTheDocument()
  })

  it('shows the error state when no token is present', async () => {
    renderScreen('/verify-email')
    expect(await screen.findByRole('heading', { level: 1, name: 'Verification failed' })).toBeInTheDocument()
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it('shows the error description and back to login link', async () => {
    renderScreen('/verify-email')
    expect(await screen.findByText(FIXED)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to Login' })).toHaveAttribute('href', '/login')
  })

  it('shows the coded server message when verification fails', async () => {
    mocks.post.mockRejectedValue(axiosError(410, { statusCode: 410, code: 'LINK_EXPIRED', message: 'gone' }))
    renderScreen()
    await confirm()
    expect(
      await screen.findByText('This link has expired or was already used. Request a new one.'),
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Request a new link' })).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/status code/)
  })

  it('shows the server message instead of the fixed v1 text', async () => {
    mocks.post.mockRejectedValue(axiosError(410, { statusCode: 410, code: 'LINK_EXPIRED', message: 'gone' }))
    renderScreen()
    await confirm()
    expect(await screen.findByText('This link has expired or was already used. Request a new one.')).toBeInTheDocument()
    expect(screen.queryByText(FIXED)).toBeNull()
  })

  it('says the email is already confirmed when the link was already used', async () => {
    mocks.post.mockRejectedValue(axiosError(409, { statusCode: 409, code: 'LINK_USED', message: 'used' }))
    renderScreen()
    await confirm()
    expect(await screen.findByText('Your email is already confirmed')).toBeInTheDocument()
  })

  it('shows a message and keeps Confirm enabled after a network error', async () => {
    mocks.post.mockRejectedValue(new AxiosError('Network Error', 'ERR_NETWORK'))
    renderScreen()
    await confirm()
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Confirm email' })).toBeEnabled()
    expect(screen.queryByRole('heading', { level: 1, name: 'Verification failed' })).toBeNull()
  })

  it('shows the rate limit message and keeps Confirm enabled for retry', async () => {
    mocks.post.mockRejectedValue(axiosError(429, { statusCode: 429, code: 'MAIL_RATE_LIMITED', message: 'x' }))
    renderScreen()
    await confirm()
    expect(await screen.findByText('Too many emails sent. Wait a few minutes and try again.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Confirm email' })).toBeEnabled()
    expect(screen.queryByRole('heading', { level: 1, name: 'Verification failed' })).toBeNull()
  })

  it('keeps the terminal state for an expired link', async () => {
    mocks.post.mockRejectedValue(axiosError(410, { statusCode: 410, code: 'LINK_EXPIRED', message: 'gone' }))
    renderScreen()
    await confirm()
    expect(await screen.findByRole('heading', { level: 1, name: 'Verification failed' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Confirm email' })).toBeNull()
  })

  it('renders only the open in a new tab notice when framed', () => {
    Object.defineProperty(window, 'top', { configurable: true, get: () => ({}) })
    renderScreen()
    expect(screen.getByText('Open in a new tab')).toBeInTheDocument()
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it('renders the logo lockup and mark inside the auth frame', async () => {
    const { container } = renderScreen()
    await screen.findByRole('button', { name: 'Confirm email' })
    expect(container.querySelector('[data-variant="lockup"]')).not.toBeNull()
    expect(container.querySelector('[data-variant="mark"]')).not.toBeNull()
  })
})
