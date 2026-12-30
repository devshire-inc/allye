import fs from 'node:fs'
import path from 'node:path'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AxiosError } from 'axios'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ORIGINAL_TOP = Object.getOwnPropertyDescriptor(window, 'top') as PropertyDescriptor
const mocks = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }))
vi.mock('@/services/api', () => ({
  api: { post: mocks.post, get: mocks.get },
  default: { post: mocks.post, get: mocks.get },
}))

vi.mock('@/contexts/auth.context', () => ({ useAuth: () => ({ login: vi.fn() }) }))

import CreateAccount from '../CreateAccount'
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

const coded = (status: number, code: string, extra: Record<string, unknown> = {}) =>
  axiosError(status, { error: { message: { code, ...extra } } })

const INFO = { data: { data: { email: 'ana@example.com', termsVersion: 't1', privacyVersion: 'p1' } } }

function LoginProbe() {
  const location = useLocation()
  return <pre data-testid="login-state">{JSON.stringify(location.state)}</pre>
}

function renderScreen(hash = '#token=tok-1') {
  window.history.replaceState(null, '', '/create-account' + hash)
  return render(
    <MemoryRouter initialEntries={['/create-account']}>
      <Routes>
        <Route path="/create-account" element={<CreateAccount />} />
        <Route path="/login" element={<LoginProbe />} />
      </Routes>
    </MemoryRouter>,
  )
}

async function fillForm(password = 'secret123') {
  const user = userEvent.setup()
  await user.type(await screen.findByLabelText('Name'), 'Ana')
  await user.type(screen.getByLabelText('Password'), password)
  await user.type(screen.getByLabelText('Confirm Password'), password)
  return user
}

const submitButton = () => screen.getByRole('button', { name: /create account|creating account/i })

describe('CreateAccount', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.post.mockImplementation(async (url: string) => {
      if (url === '/api/access/link/inspect') return INFO
      return { data: { data: { created: true, email: 'ana@example.com' } } }
    })
  })
  afterEach(() => {
    Object.defineProperty(window, 'top', ORIGINAL_TOP)
    window.history.replaceState(null, '', '/')
  })

  it('removes the token from the address bar before the inspect request is sent', async () => {
    const order: string[] = []
    const replace = vi.spyOn(window.history, 'replaceState').mockImplementation((...args) => {
      order.push('replace:' + String(args[2]))
    })
    mocks.post.mockImplementation(async (url: string) => {
      order.push('post:' + url)
      return INFO
    })
    window.location.hash = '#token=tok-1'
    render(
      <MemoryRouter>
        <CreateAccount />
      </MemoryRouter>,
    )
    await screen.findByLabelText('Name')
    replace.mockRestore()
    expect(order[0]).toMatch(/^replace:/)
    expect(order[0]).not.toContain('tok-1')
    expect(order.indexOf('post:/api/access/link/inspect')).toBeGreaterThan(0)
    expect(mocks.post).toHaveBeenCalledWith('/api/access/link/inspect', { linkToken: 'tok-1' })
  })

  it('leaves no hash or token in the address bar and never puts it in a query string', async () => {
    renderScreen()
    await screen.findByLabelText('Name')
    expect(window.location.hash).toBe('')
    expect(window.location.href).not.toContain('tok-1')
    expect(window.location.search).toBe('')
  })

  it('shows the invalid link message and sends no request when the fragment has no token', async () => {
    renderScreen('')
    expect(await screen.findByText('This link is not valid. Open the link from your access email.')).toBeInTheDocument()
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument()
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it('does not read the token from the query string', async () => {
    window.history.replaceState(null, '', '/create-account?t=abc')
    render(
      <MemoryRouter initialEntries={['/create-account?t=abc']}>
        <CreateAccount />
      </MemoryRouter>,
    )
    expect(await screen.findByText(/This link is not valid/)).toBeInTheDocument()
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it('shows a status while inspecting', () => {
    mocks.post.mockReturnValue(new Promise(() => {}))
    renderScreen()
    expect(screen.getByRole('status')).toHaveTextContent('Checking your link')
  })

  it('renders a read-only email, labelled name and password fields and an unticked terms checkbox with landing links', async () => {
    renderScreen()
    const email = await screen.findByLabelText('Email')
    expect(email).toHaveValue('ana@example.com')
    expect(email).toHaveAttribute('readonly')
    expect(screen.getByLabelText('Name')).toBeInTheDocument()
    expect(screen.getByLabelText('Password')).toBeInTheDocument()
    expect(screen.getByRole('checkbox')).not.toBeChecked()
    const terms = screen.getByRole('link', { name: 'Terms of Use' })
    expect(terms.getAttribute('href')).toMatch(/\/terms$/)
    expect(terms).toHaveAttribute('target', '_blank')
    expect(terms).toHaveAttribute('rel', expect.stringContaining('noopener'))
    expect(screen.getByRole('link', { name: 'Privacy Policy' }).getAttribute('href')).toMatch(/\/privacy$/)
  })

  it('shows no Google or GitHub buttons nor the password divider for a valid link (ALY-252 AC-04)', async () => {
    renderScreen()
    await screen.findByLabelText('Name')
    expect(screen.queryByRole('button', { name: /google|github/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/or use a password/i)).not.toBeInTheDocument()
    expect(screen.getByLabelText('Password')).toBeInTheDocument()
  })

  it('shows no gate hint, wave cap or queue position', async () => {
    renderScreen()
    await screen.findByLabelText('Name')
    expect(document.body.textContent ?? '').not.toMatch(/wave|queue|waitlist|position|cap\b/i)
  })

  it('keeps submit disabled until the form is valid and the terms are ticked', async () => {
    const user = await (async () => {
      renderScreen()
      return fillForm()
    })()
    expect(submitButton()).toBeDisabled()
    await user.click(screen.getByRole('checkbox'))
    await waitFor(() => expect(submitButton()).toBeEnabled())
    await user.click(screen.getByRole('checkbox'))
    await waitFor(() => expect(submitButton()).toBeDisabled())
  })

  it('keeps submit disabled while the password is invalid even if ticked and shows the field error', async () => {
    renderScreen()
    const user = await fillForm('short')
    await user.click(screen.getByRole('checkbox'))
    await waitFor(() => expect(screen.getByText('Password must be at least 8 characters')).toBeInTheDocument())
    expect(submitButton()).toBeDisabled()
    expect(screen.getByLabelText('Password')).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getAllByRole('alert').length).toBeGreaterThan(0)
  })

  it('sends acceptedTerms true with the inspected versions and navigates to login with email and notice', async () => {
    renderScreen()
    const user = await fillForm()
    await user.click(screen.getByRole('checkbox'))
    await waitFor(() => expect(submitButton()).toBeEnabled())
    await user.click(submitButton())
    await waitFor(() =>
      expect(mocks.post).toHaveBeenCalledWith('/api/access/redeem', {
        linkToken: 'tok-1',
        name: 'Ana',
        password: 'secret123',
        acceptedTerms: true,
        termsVersion: 't1',
        privacyVersion: 'p1',
      }),
    )
    const state = JSON.parse((await screen.findByTestId('login-state')).textContent ?? '{}')
    expect(state.email).toBe('ana@example.com')
    expect(state.notice).toBe('Your account was created. Sign in to continue.')
  })

  it('sends a single request on a double click', async () => {
    let release: (value: unknown) => void = () => {}
    mocks.post.mockImplementation(async (url: string) => {
      if (url === '/api/access/link/inspect') return INFO
      return new Promise((resolve) => {
        release = resolve
      })
    })
    renderScreen()
    const user = await fillForm()
    await user.click(screen.getByRole('checkbox'))
    await waitFor(() => expect(submitButton()).toBeEnabled())
    await user.dblClick(submitButton())
    release({ data: { data: { created: true, email: 'ana@example.com' } } })
    await screen.findByTestId('login-state')
    expect(mocks.post.mock.calls.filter(([url]) => url === '/api/access/redeem')).toHaveLength(1)
  })

  it('takes the new versions of a stale terms error, unticks the box and shows the prompt', async () => {
    renderScreen()
    const user = await fillForm()
    await user.click(screen.getByRole('checkbox'))
    mocks.post.mockImplementationOnce(async () => {
      throw coded(409, 'TERMS_VERSION_STALE', { termsVersion: 't2', privacyVersion: 'p2' })
    })
    await waitFor(() => expect(submitButton()).toBeEnabled())
    await user.click(submitButton())
    expect(await screen.findByText('The Terms were updated. Review and accept the new version.')).toBeInTheDocument()
    expect(screen.getByRole('checkbox')).not.toBeChecked()
    expect(submitButton()).toBeDisabled()
    await user.click(screen.getByRole('checkbox'))
    await waitFor(() => expect(submitButton()).toBeEnabled())
    await user.click(submitButton())
    await waitFor(() =>
      expect(mocks.post).toHaveBeenLastCalledWith(
        '/api/access/redeem',
        expect.objectContaining({ termsVersion: 't2', privacyVersion: 'p2', acceptedTerms: true }),
      ),
    )
  })

  it('moves focus to the terms checkbox after TERMS_VERSION_STALE', async () => {
    renderScreen()
    const user = await fillForm()
    await user.click(screen.getByRole('checkbox'))
    mocks.post.mockImplementationOnce(async () => {
      throw coded(409, 'TERMS_VERSION_STALE', { termsVersion: 't2', privacyVersion: 'p2' })
    })
    await waitFor(() => expect(submitButton()).toBeEnabled())
    await user.click(submitButton())
    await screen.findByText('The Terms were updated. Review and accept the new version.')
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('checkbox')))
  })

  it('moves focus to the terms checkbox after TERMS_NOT_ACCEPTED', async () => {
    renderScreen()
    const user = await fillForm()
    await user.click(screen.getByRole('checkbox'))
    mocks.post.mockImplementationOnce(async () => {
      throw coded(422, 'TERMS_NOT_ACCEPTED')
    })
    await waitFor(() => expect(submitButton()).toBeEnabled())
    await user.click(submitButton())
    await screen.findByText('Accept the Terms of Use and Privacy Policy to continue.')
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('checkbox')))
  })

  it('moves focus to the inline error after a generic submit failure', async () => {
    renderScreen()
    const user = await fillForm()
    await user.click(screen.getByRole('checkbox'))
    mocks.post.mockImplementationOnce(async () => {
      throw new Error('boom')
    })
    await waitFor(() => expect(submitButton()).toBeEnabled())
    await user.click(submitButton())
    const message = await screen.findByText('We could not create your account. Try again.')
    await waitFor(() => expect(document.activeElement).toBe(message.closest('[tabindex="-1"]')))
  })

  it('shows the not accepted message inline for TERMS_NOT_ACCEPTED', async () => {
    renderScreen()
    const user = await fillForm()
    await user.click(screen.getByRole('checkbox'))
    mocks.post.mockImplementationOnce(async () => {
      throw coded(422, 'TERMS_NOT_ACCEPTED')
    })
    await waitFor(() => expect(submitButton()).toBeEnabled())
    await user.click(submitButton())
    const alert = await screen.findByText('Accept the Terms of Use and Privacy Policy to continue.')
    expect(alert).toHaveAttribute('role', 'alert')
  })

  it.each([
    ['LINK_EXPIRED', 410, 'This link has expired. Request a new access link from the waitlist.'],
    ['LINK_INVALID_TYPE', 400, 'This link is not valid. Open the link from your access email.'],
    ['ACCESS_REVOKED', 403, 'This access link is no longer valid.'],
    ['LINK_USED', 409, 'This link was already used. Sign in instead.'],
  ])('shows %s as an inline message with no form when inspecting', async (code, status, message) => {
    mocks.post.mockRejectedValueOnce(coded(status, code))
    renderScreen()
    expect(await screen.findByText(message)).toBeInTheDocument()
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument()
  })

  it('offers a request-new-link anchor for an expired link and a login link for a used link', async () => {
    mocks.post.mockRejectedValueOnce(coded(410, 'LINK_EXPIRED'))
    const first = renderScreen()
    const request = await screen.findByRole('link', { name: 'Request a new access link' })
    expect(request.getAttribute('href')).toMatch(/^https?:\/\/[^/]+\/$/)
    expect(request).not.toHaveAttribute('target')
    first.unmount()
    mocks.post.mockRejectedValueOnce(coded(409, 'ACCESS_ALREADY_REDEEMED'))
    renderScreen()
    expect(await screen.findByRole('link', { name: 'Go to Login' })).toHaveAttribute('href', '/login')
  })

  it('shows a neutral retry on a network failure and inspects again on retry', async () => {
    mocks.post.mockRejectedValueOnce(new Error('Network Error'))
    renderScreen()
    expect(await screen.findByText('We could not check this link. Try again.')).toBeInTheDocument()
    await userEvent.setup().click(screen.getByRole('button', { name: /retry|try again/i }))
    expect(await screen.findByLabelText('Name')).toBeInTheDocument()
    expect(mocks.post).toHaveBeenCalledTimes(2)
    expect(mocks.post).toHaveBeenLastCalledWith('/api/access/link/inspect', { linkToken: 'tok-1' })
  })

  it('shows the sign-in message with a login link when a submit gets ACCESS_ALREADY_REDEEMED', async () => {
    renderScreen()
    const user = await fillForm()
    await user.click(screen.getByRole('checkbox'))
    mocks.post.mockImplementationOnce(async () => {
      throw coded(409, 'ACCESS_ALREADY_REDEEMED')
    })
    await waitFor(() => expect(submitButton()).toBeEnabled())
    await user.click(submitButton())
    expect(await screen.findByText('Your account was created. Sign in instead.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Go to Login' })).toHaveAttribute('href', '/login')
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument()
  })

  it('keeps the form and shows a generic inline error for an unknown submit failure', async () => {
    renderScreen()
    const user = await fillForm()
    await user.click(screen.getByRole('checkbox'))
    mocks.post.mockImplementationOnce(async () => {
      throw new Error('boom')
    })
    await waitFor(() => expect(submitButton()).toBeEnabled())
    await user.click(submitButton())
    expect(await screen.findByText('We could not create your account. Try again.')).toBeInTheDocument()
    expect(screen.getByLabelText('Name')).toHaveValue('Ana')
  })

  it('renders only the neutral frame notice and sends nothing when framed', () => {
    Object.defineProperty(window, 'top', { configurable: true, get: () => ({}) })
    renderScreen()
    expect(screen.getByText('Open in a new tab')).toBeInTheDocument()
    expect(mocks.post).not.toHaveBeenCalled()
  })

})

describe('Login after account creation', () => {
  it('prefills the email and shows the success notice', async () => {
    render(
      <MemoryRouter initialEntries={[{ pathname: '/login', state: { email: 'ana@example.com', notice: 'Your account was created. Sign in to continue.' } }]}>
        <Login />
      </MemoryRouter>,
    )
    expect(await screen.findByText('Your account was created. Sign in to continue.')).toBeInTheDocument()
    expect(screen.getByLabelText('Email')).toHaveValue('ana@example.com')
  })
})

describe('public/_headers', () => {
  it('serves Referrer-Policy: no-referrer for every path', () => {
    const file = fs.readFileSync(path.resolve(import.meta.dirname, '../../../../../public/_headers'), 'utf8')
    expect(file).toMatch(/^\/\*\s*\n\s+Referrer-Policy: no-referrer\s*$/m)
  })
})
