import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AxiosError } from 'axios'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ post: vi.fn(), toast: vi.fn() }))
vi.mock('@/services/api', () => ({ api: { post: mocks.post }, default: { post: mocks.post } }))
vi.mock('sonner', () => ({ toast: Object.assign(mocks.toast, { error: mocks.toast, success: mocks.toast }) }))

import RedeemInvite, { RedeemInvite as Named } from '../RedeemInvite'

function axiosError(status: number, data: unknown): AxiosError {
  return new AxiosError('failed', 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: '',
    data,
    headers: {},
    config: { headers: {} } as never,
  })
}
const coded = (status: number, code: string) => axiosError(status, { error: { message: { code } } })

function renderAt(search = '') {
  return render(
    <MemoryRouter initialEntries={['/redeem-invite' + search]}>
      <Routes>
        <Route path="/redeem-invite" element={<RedeemInvite />} />
        <Route path="/login" element={<p>login page</p>} />
      </Routes>
    </MemoryRouter>,
  )
}

const codeInput = () => screen.getByLabelText('Invite code') as HTMLInputElement
const emailInput = () => screen.getByLabelText('Email') as HTMLInputElement
const submit = () => screen.getByRole('button', { name: /redeem|sending/i })

async function fill(email = 'ana@example.com', code?: string) {
  const user = userEvent.setup()
  if (code !== undefined) await user.type(codeInput(), code)
  await user.type(emailInput(), email)
  return user
}

describe('RedeemInvite', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.post.mockResolvedValue({ status: 202, data: { message: 'server text must not show' } })
  })

  it('exports named and default', () => {
    expect(Named).toBe(RedeemInvite)
  })

  it('prefills the code from ?code= in uppercase', () => {
    renderAt('?code=ab12-cd34-ef56')
    expect(codeInput().value).toBe('AB12-CD34-EF56')
  })

  it.each(['<script>alert(1)</script>', 'a b', 'x'.repeat(33), '%3Cimg%3E', ''])('ignores malicious code %j', (bad) => {
    renderAt('?code=' + encodeURIComponent(bad))
    expect(codeInput().value).toBe('')
  })

  it('never renders the query value outside the input', () => {
    const { container } = renderAt('?code=zz99')
    expect(container.textContent).not.toContain('ZZ99')
  })

  it('submits code and email', async () => {
    renderAt('?code=ab12-cd34')
    const user = await fill()
    await user.click(submit())
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1))
    expect(mocks.post).toHaveBeenCalledWith('/api/access/invite-code/redeem', { code: 'AB12-CD34', email: 'ana@example.com' })
  })

  it('disables submit while the form is invalid', async () => {
    renderAt()
    expect(submit()).toBeDisabled()
    const user = await fill('not-an-email', 'ABCD')
    expect(submit()).toBeDisabled()
    await user.clear(emailInput())
    await user.type(emailInput(), 'a@b.co')
    expect(submit()).toBeEnabled()
  })

  it('shows the fixed neutral confirmation and replaces the form', async () => {
    renderAt('?code=ab12')
    const user = await fill()
    await user.click(submit())
    const status = await screen.findByRole('status')
    expect(status).toHaveTextContent("Check your email — we'll send your access link there.")
    expect(screen.queryByText(/server text/)).toBeNull()
    expect(screen.queryByLabelText('Email')).toBeNull()
    expect(mocks.toast).not.toHaveBeenCalled()
  })

  it('INVITE_CODE_INVALID shows an inline alert with a waitlist link and focuses the code', async () => {
    mocks.post.mockRejectedValue(coded(400, 'INVITE_CODE_INVALID'))
    renderAt('?code=ab12')
    const user = await fill()
    await user.click(submit())
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('This invite code is not valid or was already used.')
    expect(screen.getByRole('link', { name: /join the waitlist/i })).toHaveAttribute('href', expect.stringMatching(/^https?:\/\//))
    expect(codeInput()).toHaveFocus()
    expect(mocks.toast).not.toHaveBeenCalled()
  })

  it('EMAIL_INVALID shows the message on the email field and focuses it', async () => {
    mocks.post.mockRejectedValue(coded(400, 'EMAIL_INVALID'))
    renderAt('?code=ab12')
    const user = await fill()
    await user.click(submit())
    await waitFor(() => expect(emailInput()).toHaveFocus())
    expect(emailInput()).toHaveAccessibleDescription('Enter a valid email address.')
  })

  it('INVITE_IP_THROTTLED is an inline retry message keeping the input', async () => {
    mocks.post.mockRejectedValue(coded(429, 'INVITE_IP_THROTTLED'))
    renderAt('?code=ab12')
    const user = await fill()
    await user.click(submit())
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many attempts. Try again in a few minutes.')
    expect(emailInput().value).toBe('ana@example.com')
    expect(codeInput().value).toBe('AB12')
    expect(submit()).toBeEnabled()
  })

  it('a network error keeps the input and allows another try', async () => {
    mocks.post.mockRejectedValueOnce(new Error('Network Error'))
    renderAt('?code=ab12')
    const user = await fill()
    await user.click(submit())
    expect(await screen.findByRole('alert')).toHaveTextContent(/try again/i)
    expect(emailInput().value).toBe('ana@example.com')
    await user.click(submit())
    expect(await screen.findByRole('status')).toBeInTheDocument()
    expect(mocks.post).toHaveBeenCalledTimes(2)
  })

  it('locks double submit to one request', async () => {
    let resolve!: (v: unknown) => void
    mocks.post.mockReturnValue(new Promise((r) => (resolve = r)))
    renderAt('?code=ab12')
    const user = await fill()
    await user.click(submit())
    await user.click(submit())
    expect(mocks.post).toHaveBeenCalledTimes(1)
    expect(submit()).toBeDisabled()
    resolve({ status: 202, data: {} })
    await screen.findByRole('status')
  })

  it('has labelled fields and a Sign in link', async () => {
    renderAt()
    expect(screen.getByLabelText('Invite code')).toBeInTheDocument()
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
    const user = userEvent.setup()
    await user.click(screen.getByRole('link', { name: 'Sign in' }))
    expect(await screen.findByText('login page')).toBeInTheDocument()
  })
})
