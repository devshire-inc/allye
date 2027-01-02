import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AxiosError, type InternalAxiosRequestConfig } from 'axios'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AuthProvider } from '@/contexts/auth.context'
import { clearMfaTicket, getMfaTicket } from '@/lib/mfa-ticket-store'
import { resetSessionTakeoverForTests } from '@/lib/session-takeover'
import { forgetPasskeysEnabled } from '@/lib/api/passkeys'
import api from '@/services/api'
import { cancelled, installPasskeyDevice, SIGN_IN_OPTIONS, type FakePasskeyDevice } from '@/test/passkey-device'
import { createMockAccessToken } from '@/test/mocks/factories'

import Login from '../Login'

// The real session and the real request client: only the server is a fake, behind the axios adapter.

type Answer = { status: number; data?: unknown; message?: unknown } | 'offline'
const CODE = '01234567'
const ORIGINAL_ADAPTER = api.defaults.adapter

let sent: { url: string; body: Record<string, unknown>; credentials: boolean }[]
let verify: (body: Record<string, unknown>) => Answer
let askAnswer: () => Answer
let asked: number
let passkeysOn: boolean
let verifyPasskey: () => Answer
let loginAnswer: () => Answer

const sentTo = (path: string) => sent.filter(({ url }) => url === path)
const wrong: Answer = { status: 401, message: { statusCode: 401, code: 'CODE_INVALID', message: 'server text' } }
const session: Answer = { status: 200, data: { accessToken: createMockAccessToken('u1', 'a'), refreshToken: 'r' } }

function serve(config: InternalAxiosRequestConfig): Answer {
  const body = config.data ? (JSON.parse(config.data as string) as Record<string, unknown>) : {}
  sent.push({ url: config.url ?? '', body, credentials: config.withCredentials === true })
  if (config.url === '/api/auth/code') return askAnswer()
  if (config.url === '/api/auth/code/verify') return verify(body)
  if (config.url === '/api/auth/login') return loginAnswer()
  if (config.url === '/api/auth/passkeys/availability') return { status: 200, data: { enabled: passkeysOn } }
  if (config.url === '/api/auth/passkeys/sign-in/options') return { status: 200, data: SIGN_IN_OPTIONS }
  if (config.url === '/api/auth/passkeys/sign-in/verify') return verifyPasskey()
  const user = { id: 'u1', email: 'ana@b.co', name: 'Ana' }
  return { status: 200, data: { user, tenant: { id: 't', name: 'T', type: 'org' }, teams: [{ id: 'team', name: 'Team', role: 'owner' }], permissions: [] } }
}

const Where = () => {
  const { pathname, search } = useLocation()
  return <p data-testid="where">{pathname + search}</p>
}

function open(url = '/login') {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <AuthProvider>
        <MemoryRouter initialEntries={[url]}>
          <Where />
          <Routes>
            <Route path="/login" element={<Login />} />
            <Route path="*" element={<p>another page</p>} />
          </Routes>
        </MemoryRouter>
      </AuthProvider>
    </QueryClientProvider>,
  )
}

const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
const field = () => screen.getByLabelText('8-digit code') as HTMLInputElement
const enter = async (code = CODE) => {
  fireEvent.change(field(), { target: { value: code } })
  await pass(0)
}
async function chooseEmail(email = 'ana@b.co') {
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: email } })
  press('Continue')
  await pass(0)
}
async function toCode(email?: string) {
  await chooseEmail(email)
  press('E-mail me a code')
  await pass(0)
}

describe('sign-in steps', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-10-01T12:00:00Z'), shouldAdvanceTime: true })
    localStorage.clear()
    resetSessionTakeoverForTests()
    clearMfaTicket()
    sent = []
    asked = 0
    askAnswer = () => ({ status: 202, data: { requestId: `r${(asked += 1)}`, expiresAt: '2026-10-01T12:10:00.000Z' } })
    verify = () => session
    verifyPasskey = () => session
    loginAnswer = () => session
    passkeysOn = false
    forgetPasskeysEnabled()
    api.defaults.adapter = async (config) => {
      const answer = serve(config)
      if (answer === 'offline') throw new AxiosError('Network Error', 'ERR_NETWORK', config)
      const response = {
        status: answer.status,
        statusText: '',
        headers: {},
        config,
        data: answer.status < 400 ? { data: answer.data } : { error: { statusCode: answer.status, message: answer.message } },
      }
      if (answer.status >= 400) throw new AxiosError('Request failed', 'ERR_BAD_REQUEST', config, undefined, response)
      return response
    }
  })
  afterEach(() => {
    api.defaults.adapter = ORIGINAL_ADAPTER
    Reflect.deleteProperty(window, 'electronAPI')
    vi.useRealTimers()
  })

  it('after the e-mail offers the same two ways for every address and sends nothing', async () => {
    const first = open()
    await chooseEmail('known@b.co')
    expect(screen.getByRole('button', { name: 'Enter your password' })).toHaveFocus()
    expect(screen.getByRole('button', { name: 'E-mail me a code' })).toBeInTheDocument()
    const page = first.container.textContent
    press('Change e-mail')
    expect(screen.getByLabelText('Email')).toHaveValue('known@b.co')
    expect(screen.getByLabelText('Email')).toHaveFocus()
    await chooseEmail('nobody@b.co')
    expect(first.container.textContent).toBe(page?.replace('known@b.co', 'nobody@b.co'))
    expect(sent).toEqual([])
  })

  it('signs in with a pasted code, sent once, and opens the page the person wanted', async () => {
    open('/login?redirect=%2Fprojects%2Fx')
    await toCode()
    expect(screen.getByText(/We sent a code to/)).toHaveTextContent('We sent a code to ana@b.co')
    expect(screen.getByText(/Codes can be limited for a while: your password, Google and GitHub still work/)).toBeInTheDocument()
    expect(field()).toHaveFocus()
    await enter('0123 4567')
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/projects/x'))
    expect(sentTo('/api/auth/code/verify')).toEqual([{ url: '/api/auth/code/verify', body: { requestId: 'r1', code: CODE }, credentials: true }])
    expect(localStorage.getItem('refresh_token')).toBe('r')
    expect(sessionStorage.getItem('allye_sign_in_code')).toBeNull()
  })

  it('asks for the second factor before the page', async () => {
    verify = () => ({ status: 200, data: { mfaRequired: true, mfaEnrolled: true, mfaTicket: 'ticket' } })
    open('/login?redirect=%2Fprojects')
    await toCode()
    await enter()
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/mfa/verify?redirect=%2Fprojects'))
    expect(getMfaTicket()).toEqual({ ticket: 'ticket', purpose: 'login_mfa' })
    expect(localStorage.getItem('refresh_token')).toBeNull()
  })

  it('a wrong code is announced, empties the field and keeps the address; the next entry is one more try', async () => {
    verify = () => wrong
    open()
    await toCode()
    await enter()
    expect(screen.getByRole('alert')).toHaveTextContent('That code is not right or has expired')
    expect(field()).toHaveValue('')
    expect(field()).toHaveFocus()
    expect(field()).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText('ana@b.co')).toBeInTheDocument()
    await enter('11112222')
    expect(sentTo('/api/auth/code/verify').map(({ body }) => body.code)).toEqual([CODE, '11112222'])
  })

  it('after too many tries keeps the code, which can be sent again with the button', async () => {
    verify = () => ({ status: 429, message: { code: 'CODE_RATE_LIMITED', message: 'server text' } })
    open()
    await toCode()
    await enter()
    expect(screen.getByRole('alert')).toHaveTextContent('Too many tries. Wait a minute and try again.')
    expect(field()).toHaveValue(CODE)
    verify = () => session
    press('Sign in')
    await waitFor(() => expect(screen.getByText('another page')).toBeInTheDocument())
  })

  it('a new code can be asked for after a minute, and the earlier one still works', async () => {
    verify = ({ requestId }) => (requestId === 'r1' ? session : wrong)
    open()
    await toCode()
    expect(screen.getByRole('button', { name: /Send again/ })).toBeDisabled()
    await pass(59_000)
    expect(screen.getByRole('button', { name: /Send again/ })).toBeDisabled()
    await pass(1_000)
    press('Send again')
    await pass(0)
    expect(sentTo('/api/auth/code')).toHaveLength(2)
    expect(screen.getByRole('button', { name: /Send again in/ })).toBeDisabled()
    expect(field()).toHaveFocus()
    await enter()
    await waitFor(() => expect(screen.getByText('another page')).toBeInTheDocument())
    expect(sentTo('/api/auth/code/verify').map(({ body }) => body.requestId)).toEqual(['r2', 'r1'])
  })

  it('goes on with the open request within a minute: from the password, and after another address', async () => {
    open()
    await toCode()
    await pass(20_000)
    press('Use password instead')
    expect(screen.getByLabelText('Password')).toHaveFocus()
    press('E-mail me a code instead')
    await pass(0)
    expect(field()).toBeInTheDocument()
    press('Change e-mail')
    await toCode('bob@b.co')
    expect(screen.getByRole('button', { name: /Send again in (60|59) s/ })).toBeDisabled()
    press('Change e-mail')
    await toCode('ana@b.co')
    expect(sentTo('/api/auth/code').map(({ body }) => body.email)).toEqual(['ana@b.co', 'bob@b.co'])
    expect(screen.getByRole('button', { name: /Send again in (40|39) s/ })).toBeDisabled()
  })

  it('comes back to the code step after a reload, until the code expires, and the code is nowhere', async () => {
    verify = () => 'offline'
    const page = open()
    await toCode()
    await enter()
    expect(screen.getByRole('alert')).toHaveTextContent("Can't reach Allye.")
    const stored = JSON.stringify([{ ...sessionStorage }, sessionStorage.getItem('allye_sign_in_code'), window.location.href])
    expect(stored).toContain('ana@b.co')
    expect(stored).not.toContain(CODE)
    page.unmount()
    await pass(30_000)
    const reloaded = open()
    expect(screen.getByText('ana@b.co')).toBeInTheDocument()
    expect(field()).toHaveValue('')
    expect(screen.getByRole('button', { name: /Send again in (30|29) s/ })).toBeDisabled()
    expect(sentTo('/api/auth/code')).toHaveLength(1)
    reloaded.unmount()
    await pass(10 * 60_000)
    open()
    expect(screen.getByLabelText('Email')).toHaveValue('')
    expect(sessionStorage.getItem('allye_sign_in_code')).toBeNull()
  })

  it('opens the first step after a reload when the person had left the code step', async () => {
    const page = open()
    await toCode()
    press('Change e-mail')
    page.unmount()
    open()
    expect(screen.getByLabelText('Email')).toHaveValue('')
  })

  it.each([
    [{ status: 403, message: { code: 'INVITE_PENDING', message: 'server text' } }, 'Open the invitation in your e-mail first'],
    [{ status: 401, message: 'User not found or inactive' }, 'User not found or inactive'],
    [{ status: 503, message: { code: 'AUTH_UNAVAILABLE', message: 'server text' } }, 'Service temporarily unavailable.'],
  ])('starts again with the e-mail filled in after a right code and %j', async (answer, text) => {
    verify = () => answer
    open()
    await toCode()
    await enter()
    expect(screen.getByRole('alert')).toHaveTextContent(text)
    expect(screen.getByLabelText('Email')).toHaveValue('ana@b.co')
    expect(screen.getByLabelText('Email')).toHaveFocus()
    expect(sessionStorage.getItem('allye_sign_in_code')).toBeNull()
  })

  it('shows the page of closed sign-ups after a right code without an account', async () => {
    verify = () => ({ status: 403, message: { code: 'SIGNUP_CLOSED', message: 'server text' } })
    open()
    await toCode()
    await enter()
    expect(screen.getByRole('heading', { name: 'Sign-ups are closed' })).toBeInTheDocument()
  })

  it('says what else works when no code can be asked for, and the password still does', async () => {
    askAnswer = () => ({ status: 429, message: { code: 'CODE_RATE_LIMITED', message: 'server text' } })
    open()
    await toCode()
    expect(screen.getByRole('alert')).toHaveTextContent('Too many requests from your network. Try again in an hour, or use your password, Google or GitHub.')
    press('Enter your password')
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret123' } })
    press('Sign in')
    await waitFor(() => expect(screen.getByText('another page')).toBeInTheDocument())
    expect(sentTo('/api/auth/login')[0]).toMatchObject({ body: { email: 'ana@b.co', password: 'secret123' }, credentials: false })
  })

  it('a refused new request leaves the code step open for the code that came before', async () => {
    open()
    await toCode()
    await pass(61_000)
    press('Use password instead')
    askAnswer = () => ({ status: 429, message: { code: 'CODE_RATE_LIMITED', message: 'server text' } })
    press('E-mail me a code instead')
    await pass(0)
    expect(screen.getByRole('alert')).toHaveTextContent('Too many requests from your network.')
    await enter()
    await waitFor(() => expect(screen.getByText('another page')).toBeInTheDocument())
  })

  it('the desktop build keeps one form with e-mail and password and no code', async () => {
    const auth = { onOAuthCode: () => () => {}, onOAuthIgnored: () => () => {}, rendererReady: () => {}, rendererNotReady: () => {} }
    Object.assign(window, { electronAPI: { auth, platform: 'linux', isMaximized: async () => false, onMaximizedChange: () => () => {} } })
    open()
    await pass(0)
    expect(screen.queryByRole('button', { name: /code/i })).toBeNull()
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ana@b.co' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret123' } })
    press('Sign in')
    await waitFor(() => expect(screen.getByText('another page')).toBeInTheDocument())
    expect(sentTo('/api/auth/login')[0].body).toEqual({ email: 'ana@b.co', password: 'secret123' })
  })

  describe('with a passkey', () => {
    const NAME = 'Sign in with a passkey'
    const button = () => screen.queryByRole('button', { name: NAME })
    let device: FakePasskeyDevice
    beforeEach(() => {
      device = installPasskeyDevice()
      passkeysOn = true
    })
    afterEach(() => device.remove())

    it('signs in without e-mail, password or code and opens the page the person wanted', async () => {
      open('/login?redirect=%2Fprojects%2Fx')
      await pass(0)
      press(NAME)
      await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/projects/x'))
      expect(sentTo('/api/auth/passkeys/sign-in/verify')[0].body).toMatchObject({ requestId: 'request-1', response: { type: 'public-key' } })
      expect(localStorage.getItem('refresh_token')).toBe('r')
      expect(getMfaTicket()).toBeNull()
      expect(JSON.stringify([{ ...localStorage }, { ...sessionStorage }])).not.toContain('request-1')
    })

    it('is offered at every step', async () => {
      open()
      await pass(0)
      expect(button()).toBeInTheDocument()
      await chooseEmail()
      expect(button()).toBeInTheDocument()
      press('Enter your password')
      expect(button()).toBeInTheDocument()
      press('E-mail me a code instead')
      await pass(0)
      expect(field()).toBeInTheDocument()
      expect(button()).toBeInTheDocument()
    })

    it('a cancelled one is announced, keeps the step and leaves every other way usable', async () => {
      device.get.mockRejectedValueOnce(cancelled())
      open()
      await chooseEmail()
      press('Enter your password')
      press(NAME)
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('No passkey was used. Try again or sign in another way.'))
      expect(sentTo('/api/auth/passkeys/sign-in/verify')).toEqual([])
      expect(screen.getByRole('button', { name: /Google/ })).toBeEnabled()
      fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret123' } })
      press('Sign in')
      await waitFor(() => expect(screen.getByText('another page')).toBeInTheDocument())
    })

    it('while the device asks, the button says so and the form waits', async () => {
      device.get.mockReturnValueOnce(new Promise(() => {}))
      open()
      await chooseEmail()
      press('Enter your password')
      button()?.focus()
      press(NAME)
      await pass(0)
      expect(button()).toHaveAttribute('aria-busy', 'true')
      expect(button()).toHaveFocus()
      expect(screen.getByRole('button', { name: 'Sign in' })).toBeDisabled()
    })

    it('a refused one tells nothing about an account', async () => {
      verifyPasskey = () => ({ status: 401, message: { code: 'PASSKEY_INVALID', message: 'server text' } })
      open()
      await pass(0)
      press(NAME)
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('This passkey did not work. Try again or sign in another way.'))
      expect(localStorage.getItem('refresh_token')).toBeNull()
    })

    it('an account that is not active gets the refusal of a right password', async () => {
      verifyPasskey = () => ({ status: 401, message: 'User not found or inactive' })
      open()
      await pass(0)
      press(NAME)
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('User not found or inactive'))
    })

    it('a password that is not enough asks for the passkey and starts no set-up of an authenticator app', async () => {
      loginAnswer = () => ({ status: 401, message: { code: 'PASSKEY_REQUIRED', message: 'server text' } })
      open()
      await chooseEmail()
      press('Enter your password')
      fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret123' } })
      press('Sign in')
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Your organization requires two-step verification. Sign in with your passkey.'))
      expect(button()).toBeEnabled()
      expect(getMfaTicket()).toBeNull()
      expect(screen.getByTestId('where')).toHaveTextContent('/login')
    })

    it('there is no button where the server has no passkeys', async () => {
      passkeysOn = false
      open()
      await pass(0)
      expect(sentTo('/api/auth/passkeys/availability')).toHaveLength(1)
      expect(button()).toBeNull()
    })

    it('there is no button in a browser without passkeys, and nothing is asked', async () => {
      device.remove()
      open()
      await pass(0)
      expect(button()).toBeNull()
      expect(sent).toEqual([])
    })

    it('the desktop app has no button and says where the passkey works', async () => {
      const auth = { onOAuthCode: () => () => {}, onOAuthIgnored: () => () => {}, rendererReady: () => {}, rendererNotReady: () => {} }
      Object.assign(window, { electronAPI: { auth, platform: 'linux', isMaximized: async () => false, onMaximizedChange: () => () => {} } })
      loginAnswer = () => ({ status: 401, message: { code: 'PASSKEY_REQUIRED', message: 'server text' } })
      open()
      await pass(0)
      expect(button()).toBeNull()
      expect(sent).toEqual([])
      fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ana@b.co' } })
      fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret123' } })
      press('Sign in')
      await waitFor(() =>
        expect(screen.getByRole('alert')).toHaveTextContent(
          'Your organization requires two-step verification. Sign in with your passkey in the browser, or add an authenticator app there first.',
        ),
      )
    })
  })
})
