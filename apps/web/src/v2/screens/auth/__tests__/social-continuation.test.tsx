import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AxiosError } from 'axios'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { toast } from '@v2/ui'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { QUEUED_MESSAGE } from '@/lib/api/access-errors'
import { takeVerifier } from '@/lib/oauth-pkce'

const mocks = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), assign: vi.fn(), loginWithSocialTokens: vi.fn() }))
vi.mock('@/services/api', () => ({
  api: { post: mocks.post, get: mocks.get },
  default: { post: mocks.post, get: mocks.get },
}))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => ({ login: vi.fn(), loginWithSocialTokens: mocks.loginWithSocialTokens }),
}))

import AuthCallback from '../AuthCallback'
import CreateAccount from '../CreateAccount'
import Login from '../Login'
import { readSocialIntent } from '../lib/social-intent-store'

const CODE = 'c'.repeat(43)
const VERIFIER = 'v'.repeat(43)
const TERMS_REQUIRED = {
  data: {
    data: {
      outcome: 'terms_required',
      intent: 'intent-1',
      email: 'ana@example.com',
      name: 'Ana Prefill',
      termsVersion: 't1',
      privacyVersion: 'p1',
    },
  },
}

function axiosError(status: number, data: unknown): AxiosError {
  return new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: '',
    data,
    headers: {},
    config: { headers: {} } as never,
  })
}
const coded = (status: number, code: string, extra: Record<string, unknown> = {}) =>
  axiosError(status, { error: { message: { code, ...extra } } })

function Where() {
  const l = useLocation()
  return <p data-testid="where">{l.pathname + l.search}</p>
}

function renderAt(entry: string) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/create-account" element={<CreateAccount />} />
        <Route path="/auth/callback" element={<AuthCallback />} />
        <Route path="/login" element={<Login />} />
        <Route path="/" element={<p>Home screen</p>} />
        <Route path="/projects" element={<p>Projects screen</p>} />
        <Route path="/live" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  )
}

function arriveAtCallback(returnPath = '/projects') {
  sessionStorage.setItem('allye_oauth_verifier', VERIFIER)
  sessionStorage.setItem('allye_oauth_return', returnPath)
  window.history.replaceState({}, '', `/auth/callback?code=${CODE}`)
  return renderAt('/auth/callback')
}

async function reachTermsStep(returnPath?: string) {
  mocks.post.mockResolvedValueOnce(TERMS_REQUIRED)
  arriveAtCallback(returnPath)
  return await screen.findByLabelText('Name')
}

describe('social continuation', () => {
  let errorToast: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    errorToast = vi.spyOn(toast, 'error').mockImplementation(() => '')
    mocks.loginWithSocialTokens.mockResolvedValue(undefined)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    window.history.replaceState(null, '', '/')
  })

  describe('callback outcomes', () => {
    it('queued goes to Login with the fixed message and starts no session', async () => {
      mocks.post.mockResolvedValueOnce({ data: { data: { outcome: 'queued', message: 'server text <b>x</b>' } } })
      arriveAtCallback()
      const status = await screen.findByText(QUEUED_MESSAGE)
      expect(status).toHaveAttribute('role', 'status')
      expect(screen.queryByText(/server text/)).toBeNull()
      expect(mocks.loginWithSocialTokens).not.toHaveBeenCalled()
    })

    it('terms_required re-stores the verifier and shows the terms step with an unticked box', async () => {
      const name = await reachTermsStep()
      expect(name).toHaveValue('Ana Prefill')
      expect(screen.getByLabelText('Email')).toHaveAttribute('readonly')
      expect(screen.getByRole('checkbox')).not.toBeChecked()
      expect(screen.getByRole('button', { name: /continue|finish|create/i })).toBeDisabled()
      expect(readSocialIntent()).toMatchObject({ intent: 'intent-1', codeVerifier: VERIFIER, returnPath: '/projects' })
      expect(window.location.href).not.toContain('intent-1')
    })

    it('shows an email mismatch inline on the callback failure view', async () => {
      mocks.post.mockRejectedValueOnce(coded(403, 'ACCESS_EMAIL_MISMATCH'))
      arriveAtCallback()
      expect(await screen.findByText(/Use the email this access was issued for/)).toBeInTheDocument()
      expect(errorToast).not.toHaveBeenCalled()
    })

    it('clears a lingering intent on an access failure', async () => {
      sessionStorage.setItem('allye_social_intent', '{}')
      mocks.post.mockRejectedValueOnce(coded(410, 'INTENT_EXPIRED'))
      arriveAtCallback()
      await screen.findByText(/This sign-in step expired/)
      expect(sessionStorage.getItem('allye_social_intent')).toBeNull()
    })

    it('shows an expired intent inline on the callback failure view', async () => {
      mocks.post.mockRejectedValueOnce(coded(410, 'INTENT_EXPIRED'))
      arriveAtCallback()
      expect(await screen.findByText(/This sign-in step expired/)).toBeInTheDocument()
    })
  })

  describe('terms step', () => {
    async function tickAndSubmit(user: ReturnType<typeof userEvent.setup>) {
      await user.click(screen.getByRole('checkbox'))
      await user.click(screen.getByRole('button', { name: /continue|finish|create/i }))
    }

    it('completes, exchanges with the stored verifier, starts the session and goes to the return path', async () => {
      const name = await reachTermsStep()
      const user = userEvent.setup()
      await user.clear(name)
      await user.type(name, 'Ana Edited')
      mocks.post.mockResolvedValueOnce({ data: { data: { code: 'new-code' } } })
      mocks.post.mockResolvedValueOnce({ data: { data: { accessToken: 'a', refreshToken: 'r' } } })
      await tickAndSubmit(user)
      expect(await screen.findByText('Projects screen')).toBeInTheDocument()
      expect(mocks.post).toHaveBeenCalledWith('/api/access/social/complete', {
        intent: 'intent-1',
        acceptedTerms: true,
        termsVersion: 't1',
        privacyVersion: 'p1',
        name: 'Ana Edited',
      })
      expect(mocks.post).toHaveBeenLastCalledWith('/api/auth/oauth/exchange', { code: 'new-code', codeVerifier: VERIFIER })
      expect(mocks.loginWithSocialTokens).toHaveBeenCalledWith('a', 'r', '/projects')
      expect(readSocialIntent()).toBeNull()
    })

    it.each([
      ['/live?session=abcd', '/live?session=abcd'],
      ['/live', '/live'],
    ])('a Live session return path %s ends on %s (ALY-275 AC-12)', async (returnPath, expected) => {
      const name = await reachTermsStep(returnPath)
      const user = userEvent.setup()
      await user.clear(name)
      await user.type(name, 'Ana')
      mocks.post.mockResolvedValueOnce({ data: { data: { code: 'new-code' } } })
      mocks.post.mockResolvedValueOnce({ data: { data: { accessToken: 'a', refreshToken: 'r' } } })
      await tickAndSubmit(user)
      expect((await screen.findByTestId('where')).textContent).toBe(expected)
    })

    it('a queued completion shows the fixed message on Login and clears the store', async () => {
      await reachTermsStep()
      mocks.post.mockResolvedValueOnce({ data: { data: { outcome: 'queued', message: 'ignored' } } })
      await tickAndSubmit(userEvent.setup())
      expect(await screen.findByText(QUEUED_MESSAGE)).toHaveAttribute('role', 'status')
      expect(readSocialIntent()).toBeNull()
      expect(mocks.loginWithSocialTokens).not.toHaveBeenCalled()
    })

    it('a stale version refreshes the versions, unticks the box and keeps the intent', async () => {
      await reachTermsStep()
      const user = userEvent.setup()
      const aged = { ...JSON.parse(sessionStorage.getItem('allye_social_intent')!), savedAt: Date.now() - 60_000 }
      sessionStorage.setItem('allye_social_intent', JSON.stringify(aged))
      const savedAtBefore = aged.savedAt
      mocks.post.mockRejectedValueOnce(coded(409, 'TERMS_VERSION_STALE', { termsVersion: 't2', privacyVersion: 'p2' }))
      await tickAndSubmit(user)
      expect(await screen.findByText('The Terms were updated. Review and accept the new version.')).toBeInTheDocument()
      expect(screen.getByRole('checkbox')).not.toBeChecked()
      expect(readSocialIntent()).toMatchObject({ intent: 'intent-1', termsVersion: 't2', privacyVersion: 'p2' })
      expect(JSON.parse(sessionStorage.getItem('allye_social_intent')!).savedAt).toBe(savedAtBefore)
      mocks.post.mockResolvedValueOnce({ data: { data: { code: 'c2' } } })
      mocks.post.mockResolvedValueOnce({ data: { data: { accessToken: 'a', refreshToken: 'r' } } })
      await tickAndSubmit(user)
      await screen.findByText('Projects screen')
      expect(mocks.post).toHaveBeenCalledWith(
        '/api/access/social/complete',
        expect.objectContaining({ termsVersion: 't2', privacyVersion: 'p2' }),
      )
    })

    it('moves focus to the box after a stale version and after not accepted', async () => {
      await reachTermsStep()
      const user = userEvent.setup()
      mocks.post.mockRejectedValueOnce(coded(409, 'TERMS_VERSION_STALE', { termsVersion: 't2', privacyVersion: 'p2' }))
      await tickAndSubmit(user)
      await screen.findByText('The Terms were updated. Review and accept the new version.')
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('checkbox')))
      ;(document.activeElement as HTMLElement).blur()
      mocks.post.mockRejectedValueOnce(coded(400, 'TERMS_NOT_ACCEPTED'))
      await tickAndSubmit(user)
      await screen.findByText('Accept the Terms of Use and Privacy Policy to continue.')
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('checkbox')))
    })

    it('moves focus to the inline error after a generic failure', async () => {
      await reachTermsStep()
      mocks.post.mockRejectedValueOnce(new Error('boom'))
      await tickAndSubmit(userEvent.setup())
      const message = await screen.findByText('We could not finish signing you in. Try again.')
      await waitFor(() => expect(document.activeElement).toContainElement(message))
    })

    it('an expired intent clears the store and offers a way back, with no toast', async () => {
      await reachTermsStep()
      mocks.post.mockRejectedValueOnce(coded(410, 'INTENT_EXPIRED'))
      await tickAndSubmit(userEvent.setup())
      expect(await screen.findByText('This sign-in step expired. Start again from the sign-in page.')).toBeInTheDocument()
      expect(readSocialIntent()).toBeNull()
      expect(errorToast).not.toHaveBeenCalled()
      await userEvent.setup().click(screen.getByRole('button', { name: /sign in/i }))
      expect(await screen.findByLabelText('Password')).toBeInTheDocument()
    })

    it('locks the submit while a completion is in flight', async () => {
      await reachTermsStep()
      mocks.post.mockReturnValue(new Promise(() => {}))
      const user = userEvent.setup()
      await tickAndSubmit(user)
      await waitFor(() => expect(screen.getByRole('button', { name: /continu/i })).toHaveAttribute('aria-busy', 'true'))
      expect(mocks.post.mock.calls.filter((c) => c[0] === '/api/access/social/complete')).toHaveLength(1)
    })
  })
})
