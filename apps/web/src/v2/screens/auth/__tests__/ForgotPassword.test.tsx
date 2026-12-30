import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AxiosError } from 'axios'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ORIGINAL_TOP = Object.getOwnPropertyDescriptor(window, 'top') as PropertyDescriptor
const mocks = vi.hoisted(() => ({ post: vi.fn() }))
vi.mock('@/services/api', () => ({ default: { post: mocks.post } }))

import ForgotPassword from '../ForgotPassword'

function axiosError(status: number, data: unknown): AxiosError {
  return new AxiosError('Request failed with status code ' + status, 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: '',
    data,
    headers: {},
    config: { headers: {} } as never,
  })
}

function renderScreen() {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/forgot-password']}>
        <ForgotPassword />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

async function submit(email = 'a@b.co') {
  const user = userEvent.setup()
  await user.type(screen.getByLabelText('Email'), email)
  await user.click(screen.getByRole('button', { name: 'Send Instructions' }))
}

describe('ForgotPassword', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })
  afterEach(() => {
    Object.defineProperty(window, 'top', ORIGINAL_TOP)
  })

  it('renders the heading and description', () => {
    renderScreen()
    expect(screen.getByRole('heading', { level: 1, name: 'Forgot your password?' })).toBeInTheDocument()
    expect(
      screen.getByText("No worries! Enter your email and we'll send you reset instructions."),
    ).toBeInTheDocument()
  })

  it('renders the email field and submit button', () => {
    renderScreen()
    expect(screen.getByLabelText('Email')).toHaveAttribute('autocomplete', 'email')
    expect(screen.getByRole('button', { name: 'Send Instructions' })).toBeInTheDocument()
  })

  it('renders the back to login link', () => {
    renderScreen()
    expect(screen.getByRole('link', { name: 'Back to login' })).toHaveAttribute('href', '/login')
  })

  it('shows the email validation message', async () => {
    renderScreen()
    await submit('not-an-email')
    expect(await screen.findByText('Please enter a valid email address')).toBeInTheDocument()
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it('submits the email and shows the sending state', async () => {
    mocks.post.mockReturnValue(new Promise(() => {}))
    renderScreen()
    await submit()
    expect(await screen.findByRole('button', { name: /Sending/ })).toHaveAttribute('aria-disabled', 'true')
    expect(mocks.post).toHaveBeenCalledWith('/api/auth/forgot-password', { email: 'a@b.co' })
  })

  it('shows the check your email state after submit', async () => {
    mocks.post.mockResolvedValue({ data: { message: 'ok' } })
    renderScreen()
    await submit()
    expect(await screen.findByRole('heading', { level: 1, name: 'Check your email' })).toBeInTheDocument()
    expect(screen.getByText(/Check your spam folder/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to Login' })).toHaveAttribute('href', '/login')
  })

  it('shows the coded server message when the API rejects the request', async () => {
    mocks.post.mockRejectedValue(axiosError(429, { error: { message: { code: 'RATE_LIMIT', message: 'Too many requests, wait a minute' } } }))
    renderScreen()
    await submit()
    expect(await screen.findByText(/Too many requests, wait a minute/)).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/status code/)
  })

  it('shows the generic toast when the error has no server message', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.post.mockRejectedValue(new Error('Network Error'))
    renderScreen()
    await submit()
    expect(
      await screen.findByText('Something went wrong. Please check your connection and try again.'),
    ).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/Network Error/)
    log.mockRestore()
  })

  it('shows the coded server message on screen and not the success state', async () => {
    mocks.post.mockRejectedValue(axiosError(400, { error: { message: { code: 'INVALID', message: 'Email is not allowed' } } }))
    renderScreen()
    await submit()
    expect(await screen.findByText(/Email is not allowed/)).toBeInTheDocument()
    expect(screen.queryByText('Check your email')).toBeNull()
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
  })

  it('renders the logo lockup and mark inside the auth frame', () => {
    const { container } = renderScreen()
    expect(container.querySelector('[data-variant="lockup"]')).not.toBeNull()
    expect(container.querySelector('[data-variant="mark"]')).not.toBeNull()
  })

  it('renders only the open in a new tab notice when framed', async () => {
    Object.defineProperty(window, 'top', { configurable: true, get: () => ({}) })
    renderScreen()
    expect(screen.getByText('Open in a new tab')).toBeInTheDocument()
    expect(screen.queryByLabelText('Email')).toBeNull()
    await waitFor(() => expect(mocks.post).not.toHaveBeenCalled())
  })
})
