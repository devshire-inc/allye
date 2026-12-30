import { act, renderHook, waitFor } from '@testing-library/react'
import { AxiosError } from 'axios'
import { StrictMode, createElement, type PropsWithChildren } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  /** Every request but the preview, which has its own answer. */
  post: vi.fn(),
  preview: vi.fn(),
  navigate: vi.fn(),
  hold: vi.fn(),
  auth: { isAuthenticated: false, isLoading: false, logout: vi.fn(), refreshProfile: vi.fn() },
}))
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => mocks.navigate,
}))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => mocks.auth }))
vi.mock('@/services/api', () => {
  const post = (url: string, ...rest: unknown[]) => (url.endsWith('/preview') ? mocks.preview : mocks.post)(url, ...rest)
  return { api: { post }, default: { post }, holdSignInRedirect: mocks.hold }
})

const V = { terms: 't1', privacy: 'p1' }
const TERMS = { acceptedTerms: true, termsVersion: 't1', privacyVersion: 'p1' }

import { SessionRejectedError } from '@/lib/token-refresh'
import { useAcceptInvite } from '../../hooks/use-accept-invite'
import { clearPendingInvite, holdJoinPass, joinPassFor, readPendingInvite, savePendingInvite } from '../../lib/pending-invite-store'

const SIGN_IN = '/login?redirect=/accept-invite'
const invited = (step: 'password' | 'sign_in') => ({ data: { data: { organizationName: 'Acme', step } } })

function apiError(status: number, message: unknown, url = '/api/auth/accept-invite'): AxiosError {
  const config = { headers: {}, url } as never
  const response = { status, statusText: '', data: { error: { statusCode: status, message } }, headers: {}, config }
  return new AxiosError('Request failed', 'ERR_BAD_REQUEST', config, undefined, response)
}

function wrapperFor(url: string, strict = false) {
  return ({ children }: PropsWithChildren) => {
    const router = createElement(MemoryRouter, { initialEntries: [url] }, children)
    return strict ? createElement(StrictMode, null, router) : router
  }
}

describe('useAcceptInvite', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    sessionStorage.clear()
    clearPendingInvite()
    Object.assign(mocks.auth, { isAuthenticated: false, isLoading: false })
    mocks.auth.refreshProfile.mockResolvedValue(undefined)
    mocks.preview.mockResolvedValue(invited('password'))
    mocks.post.mockResolvedValue({ data: { message: 'Account activated' } })
    window.history.replaceState({}, '', '/hq/accept-invite')
  })
  afterEach(() => {
    vi.useRealTimers()
    window.history.replaceState({}, '', '/')
  })

  it('loads the organization and the step with the link token, and accepts nothing on load', async () => {
    window.history.replaceState({}, '', '/hq/accept-invite?t=link-tok')
    const { result } = renderHook(() => useAcceptInvite(), { wrapper: wrapperFor('/accept-invite?t=link-tok') })
    await waitFor(() => expect(result.current.status).toBe('form'))
    expect(mocks.preview).toHaveBeenCalledTimes(1)
    expect(mocks.preview).toHaveBeenCalledWith('/api/auth/accept-invite/preview', { linkToken: 'link-tok' })
    expect(result.current.organizationName).toBe('Acme')
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it('posts the link token with the password only on submit', async () => {
    const { result } = renderHook(() => useAcceptInvite(), { wrapper: wrapperFor('/accept-invite?t=link-tok') })
    await waitFor(() => expect(result.current.status).toBe('form'))
    await act(() => result.current.submit('Passw0rd!', V))
    expect(mocks.post).toHaveBeenCalledTimes(1)
    expect(mocks.post).toHaveBeenCalledWith('/api/auth/accept-invite', { linkToken: 'link-tok', password: 'Passw0rd!', ...TERMS })
  })

  it('strips the link token from the URL', async () => {
    window.history.replaceState({}, '', '/hq/accept-invite?t=link-tok&keep=1')
    const { result } = renderHook(() => useAcceptInvite(), { wrapper: wrapperFor('/accept-invite?t=link-tok&keep=1') })
    await waitFor(() => expect(result.current.status).toBe('form'))
    expect(window.location.search).toBe('?keep=1')
  })

  it.each(['?token=old', '#access_token=hash-token&type=invite', '?token=old#access_token=hash-token'])(
    'AC-11: %s is removed from the URL, sends nothing and is not valid',
    async (tail) => {
      window.history.replaceState({}, '', `/hq/accept-invite${tail}`)
      const query = tail.split('#')[0]
      const { result } = renderHook(() => useAcceptInvite(), { wrapper: wrapperFor(`/accept-invite${query}`, true) })
      await waitFor(() => expect(result.current.status).toBe('expired'))
      expect(window.location.search + window.location.hash).toBe('')
      await act(() => result.current.submit('Passw0rd!', V))
      expect(mocks.post).not.toHaveBeenCalled()
      expect(mocks.preview).not.toHaveBeenCalled()
    },
  )

  it('is expired when there is no token', async () => {
    const { result } = renderHook(() => useAcceptInvite(), { wrapper: wrapperFor('/accept-invite') })
    await waitFor(() => expect(result.current.status).toBe('expired'))
    await act(() => result.current.submit('Passw0rd!', V))
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it('ignores a second submit while the first is in flight', async () => {
    mocks.post.mockReturnValue(new Promise(() => {}))
    const { result } = renderHook(() => useAcceptInvite(), { wrapper: wrapperFor('/accept-invite?t=link-tok') })
    await waitFor(() => expect(result.current.status).toBe('form'))
    act(() => {
      void result.current.submit('Passw0rd!', V)
      void result.current.submit('Passw0rd!', V)
    })
    expect(mocks.post).toHaveBeenCalledTimes(1)
  })

  it('navigates to login with a success notice after the invite is accepted', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { result } = renderHook(() => useAcceptInvite(), { wrapper: wrapperFor('/accept-invite?t=link-tok') })
    await waitFor(() => expect(result.current.status).toBe('form'))
    await act(() => result.current.submit('Passw0rd!', V))
    expect(result.current.status).toBe('success')
    expect(mocks.navigate).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2100)
    expect(mocks.navigate).toHaveBeenCalledWith('/login', { state: { notice: 'Your account is ready. Sign in to continue.' } })
  })

  it('exposes the table message when the link is expired', async () => {
    mocks.post.mockRejectedValue(
      new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, {
        status: 410,
        statusText: '',
        data: { statusCode: 410, code: 'LINK_EXPIRED', message: 'x' },
        headers: {},
        config: { headers: {} } as never,
      }),
    )
    const { result } = renderHook(() => useAcceptInvite(), { wrapper: wrapperFor('/accept-invite?t=link-tok') })
    await waitFor(() => expect(result.current.status).toBe('form'))
    await act(() => result.current.submit('Passw0rd!', V))
    expect(result.current.error?.title).toBe('This link has expired or was already used. Request a new one.')
    expect(result.current.status).toBe('form')
  })

  it('exposes the terms message on 409 and 422 without an error or navigation', async () => {
    for (const [status, data, text] of [
      [409, { error: { message: { code: 'TERMS_VERSION_STALE', termsVersion: 't2', privacyVersion: 'p2' } } }, 'The Terms were updated. Review and accept the new version.'],
      [422, { error: { message: { code: 'TERMS_NOT_ACCEPTED' } } }, 'Accept the Terms of Use and Privacy Policy to continue.'],
    ] as const) {
      mocks.post.mockRejectedValueOnce(
        new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, {
          status,
          statusText: '',
          data,
          headers: {},
          config: { headers: {} } as never,
        }),
      )
      const { result } = renderHook(() => useAcceptInvite(), { wrapper: wrapperFor('/accept-invite?t=link-tok') })
      await waitFor(() => expect(result.current.status).toBe('form'))
      let outcome: string | undefined
      await act(async () => {
        outcome = await result.current.submit('Passw0rd!', V)
      })
      expect(outcome).toBe('terms')
      expect(result.current.termsError).toBe(text)
      expect(result.current.error).toBeNull()
      expect(result.current.status).toBe('form')
      expect(mocks.navigate).not.toHaveBeenCalled()
    }
  })

  // ALY-332: a person who already has an account signs in and joins with a click.
  async function open(url = '/accept-invite?t=link-tok', status = 'sign_in') {
    const hook = renderHook(() => useAcceptInvite(), { wrapper: wrapperFor(url) })
    await waitFor(() => expect(hook.result.current.status).toBe(status))
    return hook
  }

  describe('the step sign_in', () => {
    beforeEach(() => {
      mocks.preview.mockResolvedValue(invited('sign_in'))
      mocks.post.mockResolvedValue({ data: { data: { message: 'ok' } } })
    })

    it('keeps the link token in the tab only for this step, so a page reload finds the invite again', async () => {
      const first = await open()
      expect(readPendingInvite()).toBe('link-tok')
      first.unmount()
      await open('/accept-invite')
      expect(mocks.preview).toHaveBeenLastCalledWith('/api/auth/accept-invite/preview', { linkToken: 'link-tok' })
      expect(mocks.post).not.toHaveBeenCalled()
    })

    it('stores no link token for the password form', async () => {
      savePendingInvite('older')
      mocks.preview.mockResolvedValue(invited('password'))
      await open(undefined, 'form')
      expect(sessionStorage.length).toBe(0)
    })

    it('never uses a stored link token with a password: it is dropped and the mail is needed again', async () => {
      savePendingInvite('link-tok')
      mocks.preview.mockResolvedValue(invited('password'))
      const { result } = await open('/accept-invite', 'expired')
      expect(result.current.error?.title).toBe('Open the link in your invitation email again.')
      expect(readPendingInvite()).toBeNull()
      await act(() => result.current.submit('Passw0rd!', V))
      expect(mocks.post).not.toHaveBeenCalled()
    })

    it('leads a signed-out person to the sign-in that comes back here', async () => {
      const { result } = await open()
      sessionStorage.clear()
      await act(() => result.current.signIn())
      expect(readPendingInvite()).toBe('link-tok')
      expect(mocks.navigate).toHaveBeenCalledWith(SIGN_IN)
      expect(mocks.auth.logout).not.toHaveBeenCalled()
    })

    it('ends a dead session that is still stored before the sign-in', async () => {
      localStorage.setItem('access_token', 'dead')
      mocks.auth.refreshProfile.mockRejectedValue(new SessionRejectedError('over'))
      const { result } = await open()
      await act(() => result.current.signIn())
      expect(mocks.auth.logout).toHaveBeenCalledWith(SIGN_IN)
      expect(mocks.navigate).not.toHaveBeenCalled()
    })

    it('takes up a session that another tab opened meanwhile instead of ending it', async () => {
      localStorage.setItem('access_token', 'new')
      const { result } = await open()
      await act(() => result.current.signIn())
      expect(mocks.auth.refreshProfile).toHaveBeenCalledTimes(1)
      expect(mocks.auth.logout).not.toHaveBeenCalled()
      expect(mocks.navigate).not.toHaveBeenCalled()
    })

    it('keeps an ended session from leaving for the plain sign-in page while the invite is open', async () => {
      const hook = await open()
      expect(mocks.hold.mock.calls).toEqual([[true]])
      hook.unmount()
      expect(mocks.hold).toHaveBeenLastCalledWith(false)
    })

    it('waits for the session before it shows a step', async () => {
      mocks.auth.isLoading = true
      const hook = renderHook(() => useAcceptInvite(), { wrapper: wrapperFor('/accept-invite?t=link-tok') })
      await waitFor(() => expect(readPendingInvite()).toBe('link-tok'))
      expect(hook.result.current.status).toBe('loading')
      Object.assign(mocks.auth, { isAuthenticated: true, isLoading: false })
      hook.rerender()
      expect(hook.result.current.status).toBe('join')
    })
  })

  describe('joining', () => {
    beforeEach(() => {
      mocks.preview.mockResolvedValue(invited('sign_in'))
      mocks.post.mockResolvedValue({ data: { data: { message: 'ok' } } })
      mocks.auth.isAuthenticated = true
    })

    it('joins the signed-in person only on the click, once, then reloads the profile and drops the token', async () => {
      const { result } = await open(undefined, 'join')
      expect(mocks.post).not.toHaveBeenCalled()
      await act(async () => {
        await Promise.all([result.current.join(), result.current.join()])
      })
      expect(mocks.post.mock.calls).toEqual([['/api/auth/accept-invite/join', { linkToken: 'link-tok' }]])
      expect(mocks.auth.refreshProfile).toHaveBeenCalledTimes(1)
      expect(result.current.status).toBe('joined')
      expect(readPendingInvite()).toBeNull()
      expect(mocks.navigate).not.toHaveBeenCalled()
    })

    it('has joined also when the profile cannot be loaded', async () => {
      mocks.auth.refreshProfile.mockRejectedValue(new Error('offline'))
      const { result } = await open(undefined, 'join')
      await act(() => result.current.join())
      expect(result.current).toMatchObject({ status: 'joined', error: null })
    })

    it('another person signs out first, and the invite waits for the next sign-in', async () => {
      mocks.post.mockRejectedValue(apiError(403, { code: 'INVITE_OTHER_PERSON', message: 'x' }))
      const { result } = await open(undefined, 'join')
      expect(result.current.canSwitchAccount).toBe(false)
      await act(() => result.current.join())
      expect(result.current).toMatchObject({ status: 'join', canSwitchAccount: true })
      expect(mocks.auth.logout).not.toHaveBeenCalled()
      act(() => result.current.switchAccount())
      expect(mocks.auth.logout).toHaveBeenCalledWith(SIGN_IN)
      expect(readPendingInvite()).toBe('link-tok')
    })

    it('a session that ended leads to the sign-in and keeps the invite', async () => {
      mocks.post.mockRejectedValue(apiError(400, 'invalid', '/api/auth/refresh-token'))
      const { result } = await open(undefined, 'join')
      await act(() => result.current.join())
      expect(mocks.auth.logout).toHaveBeenCalledWith(SIGN_IN)
      expect(readPendingInvite()).toBe('link-tok')
    })

    it('loads the step again when the account changed, and drops the token when it is no longer sign_in', async () => {
      mocks.post.mockRejectedValue(apiError(409, { code: 'INVITE_STEP_CHANGED', message: 'x' }))
      const { result } = await open(undefined, 'join')
      mocks.preview.mockResolvedValue(invited('password'))
      await act(() => result.current.join())
      expect(result.current.status).toBe('form')
      expect(readPendingInvite()).toBeNull()
    })

    it.each([
      [410, { code: 'LINK_EXPIRED', message: 'x' }],
      [409, { code: 'LINK_USED', message: 'x' }],
      [400, 'Your membership in this organization is not active.'],
    ])('a link that is over (%i) drops the token', async (status, message) => {
      mocks.post.mockRejectedValue(apiError(status, message, '/api/auth/accept-invite/join'))
      const { result } = await open(undefined, 'join')
      await act(() => result.current.join())
      expect(result.current.status).toBe('expired')
      expect(readPendingInvite()).toBeNull()
      expect(mocks.auth.logout).not.toHaveBeenCalled()
    })

    it('a passing failure keeps the invite and the button', async () => {
      mocks.post.mockRejectedValue(new AxiosError('Network Error', 'ERR_NETWORK'))
      const { result } = await open(undefined, 'join')
      await act(() => result.current.join())
      expect(result.current).toMatchObject({ status: 'join', pending: false })
      expect(result.current.error).not.toBeNull()
      expect(readPendingInvite()).toBe('link-tok')
    })
  })

  describe('with the pass of a sign-in that opened no session (AC-18)', () => {
    beforeEach(() => {
      mocks.preview.mockResolvedValue(invited('sign_in'))
      savePendingInvite('link-tok')
      holdJoinPass('link-tok', 'jp')
    })

    it('joins with the pass on the click and then asks for the sign-in', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      const { result } = await open('/accept-invite', 'join')
      expect(mocks.post).not.toHaveBeenCalled()
      await act(() => result.current.join())
      expect(mocks.post.mock.calls).toEqual([
        ['/api/auth/accept-invite', { linkToken: 'link-tok', joinPass: 'jp' }, { skipAuthRecovery: true }],
      ])
      expect(result.current.status).toBe('joined_signed_out')
      expect(mocks.auth.refreshProfile).not.toHaveBeenCalled()
      expect(readPendingInvite()).toBeNull()
      expect(joinPassFor('link-tok')).toBeNull()
      await vi.advanceTimersByTimeAsync(2100)
      expect(mocks.navigate).toHaveBeenCalledWith('/login', { state: { notice: 'You joined the organization. Sign in to continue.' } })
    })

    it('an expired pass leads back to the sign-in with the same invite, and ends no session', async () => {
      mocks.post.mockRejectedValue(apiError(401, { code: 'JOIN_PASS_INVALID', message: 'x' }))
      const { result } = await open('/accept-invite', 'join')
      await act(() => result.current.join())
      expect(result.current.status).toBe('sign_in')
      expect(result.current.error?.title).toBe('Your sign-in for this invitation has expired. Sign in again to join.')
      expect(readPendingInvite()).toBe('link-tok')
      expect(joinPassFor('link-tok')).toBeNull()
      expect(mocks.auth.logout).not.toHaveBeenCalled()
    })
  })

  describe('a preview that fails', () => {
    it.each([
      [410, { code: 'LINK_EXPIRED', message: 'x' }],
      [410, { code: 'INVITE_TENANT_GONE', message: 'x' }],
      [400, 'Your membership in this organization is not active.'],
    ])('drops a stored token when the link is over (%i)', async (status, message) => {
      savePendingInvite('link-tok')
      mocks.preview.mockRejectedValue(apiError(status, message))
      await open('/accept-invite', 'expired')
      expect(readPendingInvite()).toBeNull()
    })

    it('keeps the invite after a passing failure and loads it on a retry', async () => {
      savePendingInvite('link-tok')
      mocks.preview.mockRejectedValueOnce(new AxiosError('Network Error', 'ERR_NETWORK')).mockResolvedValue(invited('sign_in'))
      const { result } = await open('/accept-invite', 'failed')
      expect(result.current.error).not.toBeNull()
      expect(readPendingInvite()).toBe('link-tok')
      await act(() => result.current.retry())
      expect(result.current).toMatchObject({ status: 'sign_in', error: null })
    })
  })
})
