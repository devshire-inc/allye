import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import axios, { AxiosError } from 'axios'
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { mockApiResponse } from '@/test/mocks/api'
import { createMockAccessToken, createMockTeamMembership, createMockTenant, createMockUser } from '@/test/mocks/factories'

// ALY-315 D-01: the sign-in screens with the real AuthProvider and the real guards, as App.tsx mounts them. The guards
// replace the screen while the session is loading, so only the three together show whether a refused sign-in leaves the
// form and its message.

const { mockApi } = vi.hoisted(() => ({ mockApi: { get: vi.fn(), post: vi.fn() } }))
vi.mock('@/services/api', () => ({
  default: mockApi,
  api: mockApi,
  setOnTokenRefreshCallback: vi.fn(),
  setOnSudoRequiredCallback: vi.fn(),
}))
vi.mock('@/lib/sse-service', () => ({
  sseService: { connect: vi.fn(), disconnect: vi.fn(), isConnected: vi.fn(() => false), on: vi.fn(), off: vi.fn() },
}))

vi.mock('@/lib/session-takeover', async (original) => ({ ...(await original<object>()), loadPageAgain: vi.fn() }))

import { GuestRoute, ProtectedRoute } from '@/components/auth/ProtectedRoute'
import { AuthProvider, useAuth } from '@/contexts/auth.context'
import { setCache } from '@/lib/cache'
import { clearMfaTicket, getMfaTicket } from '@/lib/mfa-ticket-store'
import { oauthService, OAuthInteractionError } from '@/services/oauth.service'
import { loadPageAgain, resetSessionTakeoverForTests } from '@/lib/session-takeover'
import { sseService } from '@/lib/sse-service'
import { ROUTE_IDS, UiRoute } from '@v2/switch'

const EMAIL = 'person@example.com'
const PASSWORD = 'secret123'
const CONSENT = '/oauth/consent?interaction_uid=abc_1'

function refusal(status: number, code: string, message: unknown): AxiosError {
  return new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: '',
    data: { error: { code, message } },
    headers: {},
    config: { headers: {} } as never,
  })
}

const OPEN_USER = 'open-user'

function profile(userId = OPEN_USER) {
  const team = { id: 'team-1', name: 'Team' }
  return mockApiResponse({
    user: createMockUser({ id: userId }),
    tenant: createMockTenant(),
    teams: [createMockTeamMembership(team)],
    team,
    permissions: [],
    termsAcceptance: { required: false },
  })
}

function Where() {
  const { pathname, search } = useLocation()
  return <output aria-label="address">{pathname + search}</output>
}

/** A page of the app with a query whose key names no person, like the access keys list. */
function InsidePage() {
  const { data } = useQuery({ queryKey: ['pats', 'list'], queryFn: async () => `data of ${localStorage.getItem('access_token')}`, staleTime: 60_000 })
  const { login, logout } = useAuth()
  const both = () => {
    login({ email: EMAIL, password: PASSWORD }).catch(() => {})
    setTimeout(() => logout(), 20)
  }
  return <><p>Inside</p><p>{data}</p><button onClick={both}>Sign in and sign out</button></>
}

function open(url: string) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AuthProvider>
        <MemoryRouter initialEntries={[url]}>
          <Where />
          <Link to="/elsewhere">Leave</Link>
          <Link to="/login">Back</Link>
          <Link to="/projects">Inside the app</Link>
          <Link to={CONSENT}>Consent</Link>
          <Routes>
            <Route path="/elsewhere" element={<p>Elsewhere</p>} />
            <Route path="/login" element={<GuestRoute><UiRoute id={ROUTE_IDS.login} /></GuestRoute>} />
            <Route path="/oauth/consent" element={<UiRoute id={ROUTE_IDS.oauthConsent} />} />
            <Route path="/mfa/verify" element={<><p>Verification code</p><UiRoute id={ROUTE_IDS.mfaVerify} /></>} />
            <Route element={<ProtectedRoute />}>
              <Route path="*" element={<InsidePage />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </AuthProvider>
    </QueryClientProvider>,
  )
}

async function signIn() {
  const user = userEvent.setup()
  await user.type(await screen.findByLabelText('Email'), EMAIL)
  // The sign-in page asks step by step, the consent page in one form
  if (screen.queryByLabelText('Password') === null) {
    await user.click(screen.getByRole('button', { name: 'Continue' }))
    await user.click(await screen.findByRole('button', { name: 'Enter your password' }))
  }
  await user.type(screen.getByLabelText('Password'), PASSWORD)
  await user.click(screen.getByRole('button', { name: 'Sign in' }))
  return user
}

describe('sign-in with the real session and guards (ALY-315)', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    localStorage.clear()
    sessionStorage.clear()
    clearMfaTicket()
    resetSessionTakeoverForTests()
  })
  afterEach(() => {
    localStorage.clear()
  })

  describe.each([
    ['the sign-in page', '/login'],
    ['the AI tool consent page', CONSENT],
  ])('%s', (_name, url) => {
    it.each([
      ['a wrong password', refusal(401, 'UNAUTHORIZED', 'Invalid email or password')],
      ['too many attempts', refusal(429, 'TOO_MANY_REQUESTS', 'Too many requests')],
      ['a server failure', refusal(500, 'INTERNAL_ERROR', 'Internal error')],
      ['no network', new AxiosError('Network Error', 'ERR_NETWORK')],
    ])('keeps the form, the email and a message after %s, and lets the person try again', async (_case, failure) => {
      mockApi.post.mockRejectedValueOnce(failure)
      open(url)
      const user = await signIn()

      expect(await screen.findByRole('alert')).not.toBeEmptyDOMElement()
      if (url === '/login') expect(screen.getByText(EMAIL)).toBeInTheDocument()
      else expect(screen.getByLabelText('Email')).toHaveValue(EMAIL)
      expect(screen.getByLabelText('Password')).toHaveValue(PASSWORD)
      expect(screen.getByRole('button', { name: 'Sign in' })).toBeEnabled()

      mockApi.post.mockRejectedValueOnce(failure)
      await user.click(screen.getByRole('button', { name: 'Sign in' }))
      await waitFor(() => expect(mockApi.post).toHaveBeenCalledTimes(2))
    })

    it('opens the verification code page when the account asks for one', async () => {
      mockApi.post.mockResolvedValueOnce(mockApiResponse({ mfaRequired: true, mfaEnrolled: true, mfaTicket: 'ticket' }))
      open(url)
      await signIn()
      expect(await screen.findByText('Verification code')).toBeInTheDocument()
    })
  })

  it('offers a new verification email when the address is not verified', async () => {
    mockApi.post.mockRejectedValueOnce(refusal(403, 'EMAIL_NOT_VERIFIED', { code: 'EMAIL_NOT_VERIFIED', email: EMAIL }))
    open('/login')
    await signIn()
    expect(await screen.findByRole('button', { name: 'Resend verification email' })).toBeInTheDocument()
  })

  it('opens the requested page after a sign-in that works', async () => {
    mockApi.post.mockResolvedValueOnce(mockApiResponse({ accessToken: 'a', refreshToken: 'r' }))
    mockApi.get.mockResolvedValue(profile())
    open('/login?redirect=%2Fprojects')
    await signIn()
    expect(await screen.findByText('Inside')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByLabelText('address')).toHaveTextContent('/projects'))
  })

  // The form is back while an earlier answer is still on its way (the person left the page and returned).
  describe('a slow answer of an earlier sign-in', () => {
    async function twoSignIns(lateAnswer: unknown) {
      let answerFirst!: (value: unknown) => void
      mockApi.post.mockReturnValueOnce(new Promise((resolve) => { answerFirst = resolve }))
      open('/login')
      const user = await signIn()
      await user.click(screen.getByRole('link', { name: 'Leave' }))
      await user.click(screen.getByRole('link', { name: 'Back' }))

      mockApi.post.mockResolvedValueOnce(mockApiResponse({ accessToken: 'second', refreshToken: 'second-r' }))
      mockApi.get.mockResolvedValue(profile())
      await signIn()
      expect(await screen.findByText('Inside')).toBeInTheDocument()
      const loads = mockApi.get.mock.calls.length

      await act(async () => answerFirst(lateAnswer))
      return loads
    }

    it('does not replace the session of the newer one', async () => {
      const loads = await twoSignIns(mockApiResponse({ accessToken: 'first', refreshToken: 'first-r' }))
      expect(localStorage.getItem('access_token')).toBe('second')
      expect(localStorage.getItem('refresh_token')).toBe('second-r')
      expect(mockApi.get).toHaveBeenCalledTimes(loads)
      expect(screen.getByText('Inside')).toBeInTheDocument()
    })

    it('does not move the newer one to the verification code page', async () => {
      await twoSignIns(mockApiResponse({ mfaRequired: true, mfaEnrolled: true, mfaTicket: 'first-ticket' }))
      expect(screen.getByText('Inside')).toBeInTheDocument()
      expect(getMfaTicket()).toBeNull()
    })
  })

  it('hides the form while the profile of an accepted sign-in loads, so no other sign-in can start', async () => {
    let answerProfile!: (value: unknown) => void
    mockApi.post.mockResolvedValueOnce(mockApiResponse({ accessToken: 'a', refreshToken: 'r' }))
    mockApi.get.mockReturnValue(new Promise((resolve) => { answerProfile = resolve }))
    open('/login')
    await signIn()
    await waitFor(() => expect(screen.queryByLabelText('Password')).toBeNull())
    await act(async () => answerProfile(profile()))
    expect(await screen.findByText('Inside')).toBeInTheDocument()
  })

  // ALY-316: the consent page asks for a sign-in while the tab still holds a session (its short token expired).
  describe('a sign-in over an open session', () => {
    beforeEach(() => {
      localStorage.setItem('access_token', 'open')
      localStorage.setItem('refresh_token', 'open-r')
      vi.spyOn(oauthService, 'getConsentInteraction').mockRejectedValue(new OAuthInteractionError(401, 'invalid_identity'))
    })
    afterEach(() => {
      vi.restoreAllMocks()
    })

    it.each([
      ['a wrong password', refusal(401, 'UNAUTHORIZED', 'Invalid email or password')],
      ['no network', new AxiosError('Network Error', 'ERR_NETWORK')],
    ])('keeps that session after %s, and the app opens without a reload', async (_case, failure) => {
      mockApi.get.mockResolvedValue(profile())
      mockApi.post.mockRejectedValueOnce(failure)
      open(CONSENT)
      const user = await signIn()
      expect(await screen.findByRole('alert')).not.toBeEmptyDOMElement()

      await user.click(screen.getByRole('link', { name: 'Inside the app' }))
      expect(await screen.findByText('Inside')).toBeInTheDocument()
      expect(localStorage.getItem('access_token')).toBe('open')
    })

    it('keeps that session when the person leaves the verification code page', async () => {
      mockApi.get.mockResolvedValue(profile())
      mockApi.post.mockResolvedValueOnce(mockApiResponse({ mfaRequired: true, mfaEnrolled: true, mfaTicket: 'ticket' }))
      open(CONSENT)
      const user = await signIn()
      expect(await screen.findByText('Verification code')).toBeInTheDocument()

      await user.click(screen.getByRole('link', { name: 'Inside the app' }))
      expect(await screen.findByText('Inside')).toBeInTheDocument()
    })

    it('finishes a profile load that was on its way when the sign-in was refused', async () => {
      // The stored profile opens the page at once, and its network answer (with the terms flag) comes later
      setCache('profile_cache', profile().data.data)
      let answerProfile!: (value: unknown) => void
      mockApi.get.mockReturnValue(new Promise((resolve) => { answerProfile = resolve }))
      mockApi.post.mockRejectedValueOnce(refusal(401, 'UNAUTHORIZED', 'Invalid email or password'))
      open(CONSENT)
      const user = await signIn()
      expect(await screen.findByText('Invalid email or password')).toBeInTheDocument()

      await act(async () => answerProfile(profile()))
      await user.click(screen.getByRole('link', { name: 'Inside the app' }))
      expect(await screen.findByText('Inside')).toBeInTheDocument()
    })

    it('shows no page of the app before the profile of an accepted sign-in by the same person is known', async () => {
      mockApi.get.mockResolvedValueOnce(profile())
      let answerProfile!: (value: unknown) => void
      mockApi.post.mockResolvedValueOnce(mockApiResponse({ accessToken: createMockAccessToken(OPEN_USER, 'new'), refreshToken: 'new-r' }))
      open(CONSENT)
      await screen.findByLabelText('Email')
      mockApi.get.mockReturnValue(new Promise((resolve) => { answerProfile = resolve }))
      const user = await signIn()
      await waitFor(() => expect(localStorage.getItem('access_token')).toMatch(/^new\./))

      await user.click(screen.getByRole('link', { name: 'Inside the app' }))
      expect(screen.queryByText('Inside')).toBeNull()
      await act(async () => answerProfile(profile()))
      expect(await screen.findByText('Inside')).toBeInTheDocument()
      expect(loadPageAgain).not.toHaveBeenCalled()
    })

    // Another person can sign in over the open session, with no sign-out. The page loads again.
    describe('by another person', () => {
      const accepted = () => mockApiResponse({ accessToken: 'new', refreshToken: 'new-r' })
      const mfa = () => mockApiResponse({ mfaRequired: true, mfaEnrolled: true, mfaTicket: 'ticket' })
      beforeEach(() => {
        // A real answer takes a moment, so the guards render the loading state first
        mockApi.get.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(profile()), 5)))
      })

      /** What the browser does next: a new document at `url`, with only the storage left. */
      async function afterTheReload(url: string) {
        await waitFor(() => expect(loadPageAgain).toHaveBeenCalledTimes(1))
        expect(screen.queryByText('Inside')).toBeNull()
        expect(localStorage.getItem('refresh_token')).toBe('new-r')
        expect(localStorage.getItem('allye_profile_cache')).toBeNull()
        cleanup()
        resetSessionTakeoverForTests()
        open(url)
        expect(await screen.findByText('data of new')).toBeInTheDocument()
      }

      it('loads the page again after a refused sign-in and a visit to the app', async () => {
        mockApi.post.mockRejectedValueOnce(refusal(401, 'UNAUTHORIZED', 'Invalid email or password'))
        open(CONSENT)
        const user = await signIn()
        await screen.findByText('Invalid email or password')
        await user.click(screen.getByRole('link', { name: 'Inside the app' }))
        expect(await screen.findByText('data of open')).toBeInTheDocument()

        await user.click(screen.getByRole('link', { name: 'Consent' }))
        mockApi.post.mockResolvedValueOnce(accepted())
        await signIn()
        await afterTheReload('/projects')
        expect(loadPageAgain).toHaveBeenCalledWith(undefined)
        expect(sseService.disconnect).toHaveBeenCalled()
      })

      it('loads the page again when the answer arrives with a page of the app open', async () => {
        let answer!: (value: unknown) => void
        mockApi.post.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
        open(CONSENT)
        const user = await signIn()
        await user.click(screen.getByRole('link', { name: 'Inside the app' }))
        expect(await screen.findByText('data of open')).toBeInTheDocument()

        await act(async () => answer(accepted()))
        await afterTheReload('/projects')
      })

      it('goes back to the consent page after a verification code', async () => {
        mockApi.post.mockImplementation(async (url: string) => (url.endsWith('/login') ? mfa() : url.endsWith('/complete') ? accepted() : mockApiResponse({})))
        open(CONSENT)
        const user = await signIn()
        await user.type(await screen.findByLabelText(/code/i), '123456')
        await afterTheReload('/projects')
        expect(loadPageAgain).toHaveBeenCalledWith(CONSENT)
      })

      it('stores nothing when a sign-out starts while the last saves are on their way', async () => {
        open('/projects')
        await screen.findByText('data of open')
        // No sign-out button on this screen: the late answer and the sign-out meet in the session provider
        mockApi.post.mockResolvedValueOnce(accepted())
        await userEvent.setup().click(screen.getByRole('button', { name: 'Sign in and sign out' }))
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)) })
        expect(localStorage.getItem('access_token')).toBeNull()
        expect(vi.mocked(loadPageAgain).mock.calls).toEqual([['/login']]) // only the sign-out leaves
      })
    })

    it('keeps the newer sign-in when the answer to an earlier verification code arrives late', async () => {
      let answer!: (value: unknown) => void
      let signIns = 0
      const newer = createMockAccessToken(OPEN_USER, 'newer')
      mockApi.get.mockImplementation(async () => profile())
      mockApi.post.mockImplementation((url: string) => {
        if (url.endsWith('/login')) return Promise.resolve(signIns++ ? mockApiResponse({ accessToken: newer, refreshToken: 'newer-r' }) : mockApiResponse({ mfaRequired: true, mfaEnrolled: true, mfaTicket: 'ticket' }))
        if (url.endsWith('/complete')) return new Promise((resolve) => { answer = resolve })
        return Promise.resolve(mockApiResponse({}))
      })
      open(CONSENT)
      const user = await signIn()
      await user.type(await screen.findByLabelText(/code/i), '123456')
      await waitFor(() => expect(answer).toBeDefined())
      await user.click(screen.getByRole('link', { name: 'Consent' }))
      await signIn()
      await waitFor(() => expect(localStorage.getItem('access_token')).toBe(newer))

      await act(async () => answer(mockApiResponse({ accessToken: 'late', refreshToken: 'late-r' })))
      expect(localStorage.getItem('access_token')).toBe(newer)
      expect(loadPageAgain).not.toHaveBeenCalled()
    })

    // ALY-331 AC-14, D-11: the sign-in lands in the oldest organization (A), and the open session is in B
    describe('by the same person, with a newer organization open', () => {
      const token = (organization: string, name: string) => createMockAccessToken(OPEN_USER, name, organization)
      const switched = token('org-b', 'switched')
      const inOrganization = (id: string) => {
        const answer = profile()
        answer.data.data.tenant = createMockTenant({ id })
        return answer
      }
      const refused = (status: number, code: string) => refusal(status, code, { code, message: 'The switch was refused' })
      beforeEach(() => {
        localStorage.setItem('access_token', token('org-b', 'open'))
        mockApi.get.mockImplementation(async () => inOrganization('org-b'))
        mockApi.post.mockResolvedValueOnce(mockApiResponse({ accessToken: token('org-a', 'landed'), refreshToken: 'landed-r' }))
        vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')))
      })
      afterEach(() => {
        vi.unstubAllGlobals()
      })

      it('keeps the open organization', async () => {
        vi.spyOn(axios, 'post').mockResolvedValue(mockApiResponse({ accessToken: switched, refreshToken: 'switched-r' }))
        open(CONSENT)
        await signIn()
        await waitFor(() => expect(localStorage.getItem('access_token')).toBe(switched))
        expect(localStorage.getItem('refresh_token')).toBe('switched-r')
        expect(loadPageAgain).not.toHaveBeenCalled()
      })

      it('stores nothing when the person signs out here meanwhile, and ends the new sign-in', async () => {
        let answer!: (value: unknown) => void
        vi.spyOn(axios, 'post').mockReturnValue(new Promise((resolve) => { answer = resolve }))
        open('/projects')
        await userEvent.setup().click(await screen.findByRole('button', { name: 'Sign in and sign out' }))
        await waitFor(() => expect(loadPageAgain).toHaveBeenCalledWith('/login'))
        await act(async () => answer(mockApiResponse({ accessToken: switched, refreshToken: 'switched-r' })))
        expect([localStorage.getItem('access_token'), localStorage.getItem('refresh_token')]).toEqual([null, null])
        expect(vi.mocked(fetch).mock.calls.map(([, init]) => init?.body)).toContain(JSON.stringify({ token: 'switched-r' }))
        expect(vi.mocked(loadPageAgain).mock.calls).toEqual([['/login']])
      })

      it('loads the page again where the sign-in landed when that organization is gone', async () => {
        vi.spyOn(axios, 'post').mockRejectedValue(refused(404, 'ORGANIZATION_NOT_AVAILABLE'))
        localStorage.setItem('allye_teams_list', 'teams of B')
        open(CONSENT)
        await signIn()
        await waitFor(() => expect(loadPageAgain).toHaveBeenCalledTimes(1))
        expect(localStorage.getItem('access_token')).toBe(token('org-a', 'landed'))
        expect(['allye_teams_list', 'allye_profile_cache', 'allye_current_team_id'].map((key) => localStorage.getItem(key))).toEqual([null, null, null])
      })

      it('keeps the open session and says why after any other refusal', async () => {
        vi.spyOn(axios, 'post').mockRejectedValue(refused(403, 'SUDO_REQUIRED'))
        open(CONSENT)
        const user = await signIn()
        expect(await screen.findByRole('alert')).toHaveTextContent('The switch was refused')
        expect(localStorage.getItem('access_token')).toBe(token('org-b', 'open'))
        expect(vi.mocked(fetch).mock.calls.map(([, init]) => init?.body)).toEqual([JSON.stringify({ token: 'landed-r' })])
        await user.click(screen.getByRole('link', { name: 'Inside the app' }))
        expect(await screen.findByText('Inside')).toBeInTheDocument()
      })
    })
  })
})
