import { useEffect, useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor } from '@testing-library/react'
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthProvider, useAuth } from '@/contexts/auth.context'
import { loadPageAgain, resetSessionTakeoverForTests, stopRequests } from '@/lib/session-takeover'
import { api } from '@/services/api'
import { kbService } from '@/services/kb.service'
import { oauthService } from '@/services/oauth.service'
import { setCache } from '@/lib/cache'
import { makeDraftMirror, resetLocalDraftsForTests } from '@/lib/local-drafts'
import { accountService } from '@/services/account.service'
import { createMockAccessToken, createMockTeamMembership, createMockTenant, createMockUser } from '@/test/mocks/factories'
import { SSEService } from '@/lib/sse-service'
import { useAutosave } from '@v2/patterns/document/autosave'
import { useKbPageSession } from '../kb-page-session'

// ALY-316 (AC-06, AC-07): the real session provider, request layer and editors; only the network and the page load are
// replaced. Every request must carry the token of the person whose text it holds.

vi.mock('@/lib/session-takeover', async (original) => ({ ...(await original<object>()), loadPageAgain: vi.fn() }))
vi.mock('@/lib/sse-service', async (original) => ({
  ...(await original<object>()),
  sseService: { connect: vi.fn(), disconnect: vi.fn(), isConnected: vi.fn(() => false), on: vi.fn(), off: vi.fn() },
}))

const AUTHOR = createMockAccessToken('author', 'open')
const page = { id: 'p1', revision: 1, title: 'T', content_md: 'old' } as never

interface Sent { method: string; url: string; body: string; token: string }
let sent: Sent[]
let held: { url: string; answer: (status: number) => void }[]
let holdWrites: boolean
let nextToken: string
let expired: string | null
let profileAnswer: Promise<unknown> | null

const writesOf = (url: string) => sent.filter((r) => r.method !== 'get' && r.url.includes(url))

function network(config: InternalAxiosRequestConfig) {
  const url = config.url ?? ''
  const method = config.method ?? 'get'
  sent.push({ method, url, body: String(config.data ?? ''), token: String(config.headers.Authorization ?? '').replace('Bearer ', '') })
  const reply = (data: unknown) => ({ data: { data }, status: 200, statusText: '', headers: {}, config })
  if (url.endsWith('/auth/login')) return Promise.resolve(reply({ accessToken: nextToken, refreshToken: 'next-r' }))
  if (expired !== null && method !== 'get' && String(config.headers.Authorization).endsWith(expired)) {
    return Promise.reject(new AxiosError('expired', 'ERR_BAD_REQUEST', config, undefined, { ...reply({}), status: 401 } as never))
  }
  if (url.endsWith('/auth/profile') && profileAnswer) return profileAnswer.then(() => reply({}))
  if (url.endsWith('/auth/profile')) {
    const team = { id: 'team-1', name: 'Team' }
    return Promise.resolve(reply({ user: createMockUser({ id: 'author' }), tenant: createMockTenant(), teams: [createMockTeamMembership(team)], team, permissions: [] }))
  }
  if (method === 'get' || !holdWrites) return Promise.resolve(reply({ revision: 2, version: 2, updated_at: 'x' }))
  return new Promise((resolve, reject) => {
    held.push({
      url,
      answer: (status) => (status === 200 ? resolve(reply({})) : reject(new AxiosError('failed', 'ERR_BAD_REQUEST', config, undefined, { ...reply({}), status } as never))),
    })
  })
}

let auth: ReturnType<typeof useAuth>
let show: (view: 'kb' | 'autosave' | 'none') => void
let editKb: (text: string) => void
let type: (text: string) => void

function KbEditor() {
  const { session } = useKbPageSession(page, true)
  useEffect(() => {
    session?.attach({ getMarkdown: () => 'old', applyMarkdown: () => true, setEditable() {}, headings: () => [], insertMarkdown() {}, focus() {} } as never)
    editKb = (text) => session!.edit(text)
  }, [session])
  return <p>kb {session ? 'ready' : ''}</p>
}

function AutosaveField() {
  const [value, setValue] = useState('zero')
  type = setValue
  useAutosave({
    enabled: true, entityKey: 'e', epoch: 1, value, base: null, idleMs: 5,
    isSame: (a: string, b: string) => a === b,
    classify: () => ({ kind: 'failed' }),
    save: async (text: string) => { await api.patch('/api/field', { text }) },
  } as never)
  return <p>field</p>
}

function App() {
  const [view, setView] = useState<'kb' | 'autosave' | 'none'>('none')
  show = setView
  auth = useAuth()
  if (auth.isLoading || !auth.isAuthenticated) return <p>loading</p>
  return <><p>signed in</p>{view === 'kb' ? <KbEditor /> : view === 'autosave' ? <AutosaveField /> : null}</>
}

async function openApp(view: 'kb' | 'autosave') {
  render(<QueryClientProvider client={new QueryClient()}><AuthProvider><App /></AuthProvider></QueryClientProvider>)
  await screen.findByText('signed in')
  act(() => show(view))
}

/** What the knowledge base kept on the device to offer again. */
const recoveryCopies = () => Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.key(i)!)
  .filter((key) => key.includes('recover:')).map((key) => sessionStorage.getItem(key)).join('\n')

const signIn = () => act(async () => {
  void auth.login({ email: 'b@example.com', password: 'secret' })
  await vi.waitFor(() => expect(loadPageAgain).toHaveBeenCalled(), { timeout: 4000 })
})

describe('unsaved text when another person signs in over the session', () => {
  const adapter = api.defaults.adapter
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    sessionStorage.clear()
    resetSessionTakeoverForTests()
    sent = []
    held = []
    holdWrites = false
    expired = null
    profileAnswer = null
    nextToken = createMockAccessToken('somebody-else', 'next')
    localStorage.setItem('access_token', AUTHOR)
    localStorage.setItem('refresh_token', 'open-r')
    api.defaults.adapter = network as never
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')))
  })
  afterEach(() => {
    api.defaults.adapter = adapter
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('saves the open knowledge base page as its author, then sends nothing more', async () => {
    await openApp('kb')
    await screen.findByText('kb ready')
    act(() => editKb('text of the author'))
    await signIn()

    const saves = writesOf('/pages/p1').filter((r) => r.body.includes('text of the author'))
    expect(saves.length).toBeGreaterThan(0)
    expect(saves.map((r) => r.token)).toEqual(saves.map(() => AUTHOR))
    expect(localStorage.getItem('access_token')).toBe(nextToken)
    expect(sent.filter((r) => r.token === nextToken)).toEqual([])
  })

  it('never sends the last text of a closed editor, nor repeats its request, as the new person', async () => {
    holdWrites = true
    await openApp('autosave')
    act(() => type('one'))
    await waitFor(() => expect(held).toHaveLength(1))
    act(() => type('two'))
    act(() => show('none'))
    const other = api.patch('/api/other', {}).catch((error: unknown) => error)
    await waitFor(() => expect(held).toHaveLength(2))
    await signIn() // the saves never answer: the wait ends by its limit

    const before = sent.length
    await act(async () => {
      held[0].answer(200)
      held[1].answer(401)
      await other
      await new Promise((resolve) => setTimeout(resolve, 60))
    })
    expect(sent).toHaveLength(before)
    expect(sent.filter((r) => r.token === nextToken)).toEqual([])
  })

  it('waits for a token refresh, so the save of an expired session still goes out as its author', async () => {
    const renewed = createMockAccessToken('author', 'renewed')
    vi.spyOn(axios, 'post').mockImplementation(() => new Promise((resolve) => {
      setTimeout(() => resolve({ data: { data: { accessToken: renewed, refreshToken: 'renewed-r' } } }), 400)
    }))
    await openApp('kb')
    await screen.findByText('kb ready')
    expired = AUTHOR
    act(() => editKb('text of the author'))
    await signIn()

    expect(writesOf('/pages/p1').filter((r) => r.body.includes('text of the author')).map((r) => r.token)).toEqual([AUTHOR, renewed])
    expect(localStorage.getItem('access_token')).toBe(nextToken)
    expect(recoveryCopies()).toBe('')
  })

  it('keeps the text on the device when its save does not end in time (D-02)', async () => {
    holdWrites = true
    await openApp('kb')
    await screen.findByText('kb ready')
    act(() => editKb('text of the author'))
    let kept = ''
    vi.mocked(loadPageAgain).mockImplementation(() => { kept = recoveryCopies() })
    await signIn()
    expect(kept).toContain('text of the author')
    expect(kept).toContain('author')
  })

  describe('when the other person signed in from another tab', () => {
    const fromAnotherTab = (token: string) => act(async () => {
      const oldValue = localStorage.getItem('access_token')
      localStorage.setItem('access_token', token)
      window.dispatchEvent(new StorageEvent('storage', { key: 'access_token', oldValue, newValue: token }))
    })

    it('stops, keeps the unsaved text and loads the page again', async () => {
      await openApp('kb')
      await screen.findByText('kb ready')
      act(() => editKb('text of the author'))
      const before = sent.length
      await fromAnotherTab(nextToken)
      expect(loadPageAgain).toHaveBeenCalledTimes(1)
      expect(screen.queryByText('signed in')).toBeNull()
      expect(sent).toHaveLength(before)
      expect(recoveryCopies()).toContain('text of the author')
    })

    it('does nothing when the token was only renewed', async () => {
      await openApp('kb')
      await fromAnotherTab(createMockAccessToken('author', 'renewed'))
      expect(loadPageAgain).not.toHaveBeenCalled()
      expect(screen.getByText('signed in')).toBeInTheDocument()
    })
  })

  // The other tab stored its tokens, but this one was not told yet, or never is (a page kept for the Back button)
  describe('before the event of the other tab (ALY-317)', () => {
    const storeElsewhere = (token: string) => {
      localStorage.setItem('access_token', token)
      localStorage.setItem('refresh_token', 'elsewhere-r')
    }
    const broughtBack = () => act(async () => {
      window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    })

    it('refuses the request, keeps the unsaved text and loads the page again', async () => {
      await openApp('kb')
      await screen.findByText('kb ready')
      act(() => editKb('text of the author'))
      const before = sent.length
      storeElsewhere(nextToken)
      const outcome = await act(() => api.patch('/api/other', {}).catch((error: unknown) => error))
      expect(axios.isCancel(outcome)).toBe(true)
      expect(sent).toHaveLength(before)
      expect(loadPageAgain).toHaveBeenCalledTimes(1)
      expect(screen.queryByText('signed in')).toBeNull()
      expect(recoveryCopies()).toContain('text of the author')
    })

    it.each([
      ['the closing save of the knowledge base', () => kbService.updatePageKeepalive('p1', { content_md: 'x' } as never)],
      ['a consent decision', () => oauthService.decideConsent('uid_1', { decision: 'deny', csrf_token: 'x' })],
      ['the live updates', async () => {
        const opened = vi.fn()
        vi.stubGlobal('EventSource', opened)
        new SSEService().connect(localStorage.getItem('access_token')!)
        expect(opened).not.toHaveBeenCalled()
      }],
      ['the token refresh of the live updates', () => (new SSEService() as unknown as { refreshToken(): Promise<unknown> }).refreshToken()],
    ])('refuses %s', async (_name, send) => {
      vi.stubEnv('VITE_OAUTH_ISSUER_URL', 'https://api.example.com/oauth/v2')
      await openApp('kb')
      const before = vi.mocked(fetch).mock.calls.length
      storeElsewhere(nextToken)
      await act(async () => { await send().catch(() => {}) })
      expect(vi.mocked(fetch).mock.calls).toHaveLength(before)
      expect(loadPageAgain).toHaveBeenCalledTimes(1)
      vi.unstubAllEnvs()
    })

    it('leaves the new tokens alone when a request of the earlier person comes back expired', async () => {
      const refresh = vi.spyOn(axios, 'post')
      holdWrites = true
      await openApp('kb')
      const other = api.patch('/api/other', {}).catch((error: unknown) => error)
      await waitFor(() => expect(held).toHaveLength(1))
      storeElsewhere(nextToken)
      await act(async () => {
        held[0].answer(401)
        await other
      })
      expect(refresh).not.toHaveBeenCalled()
      expect(localStorage.getItem('access_token')).toBe(nextToken)
      expect(loadPageAgain).toHaveBeenCalledTimes(1)
    })

    it('loads again as the browser brings the page back', async () => {
      await openApp('kb')
      await broughtBack()
      expect(loadPageAgain).not.toHaveBeenCalled()
      storeElsewhere(createMockAccessToken('author', 'renewed'))
      await broughtBack()
      expect(loadPageAgain).not.toHaveBeenCalled()
      storeElsewhere(nextToken)
      await broughtBack()
      expect(loadPageAgain).toHaveBeenCalledTimes(1)
    })

    it('loads again as a page comes back after its sign-out, or after one on a later page', async () => {
      await openApp('kb')
      localStorage.clear()
      await broughtBack()
      expect(loadPageAgain).toHaveBeenCalledTimes(1)

      storeElsewhere(AUTHOR)
      act(() => auth.logout())
      expect(loadPageAgain).toHaveBeenLastCalledWith('/login')
      storeElsewhere(nextToken)
      await broughtBack()
      expect(loadPageAgain).toHaveBeenLastCalledWith()
      expect(loadPageAgain).toHaveBeenCalledTimes(3)
    })

    it('ends a sign-out that waited for its last saves as the page is closed or left, once (ALY-320)', async () => {
      await openApp('kb')
      let saved!: () => void
      const release = makeDraftMirror({ kind: 'spec', user: 'author', tenant: 't', team: 'team-1', id: 's', field: 'f' } as never)
        .registerFlush(() => new Promise<void>((resolve) => { saved = resolve }))
      localStorage.setItem('allye.draft.v1:mine', 'text of the author')
      const ended = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/auth/logout'))
      act(() => auth.logout())
      expect(localStorage.getItem('access_token')).toBe(AUTHOR)
      act(() => { window.dispatchEvent(new Event('pagehide')) })
      expect(localStorage.getItem('access_token')).toBeNull()
      expect(localStorage.getItem('allye.draft.v1:mine')).toBeNull()
      expect(ended().map(([, init]) => [init?.keepalive, init?.body])).toEqual([[true, JSON.stringify({ token: 'open-r' })]])
      expect(loadPageAgain).not.toHaveBeenCalled() // the page is already leaving

      await broughtBack()
      await act(async () => {
        saved()
        await new Promise((resolve) => setTimeout(resolve, 20))
      })
      release()
      resetLocalDraftsForTests()
      expect(ended()).toHaveLength(1)
      expect(vi.mocked(loadPageAgain).mock.calls).toEqual([[]])
    })

    it('leaves the session open when the page is closed with no sign-out', async () => {
      await openApp('kb')
      act(() => { window.dispatchEvent(new Event('pagehide')) })
      expect(localStorage.getItem('access_token')).toBe(AUTHOR)
    })

    describe('leaves the tokens of the other person alone', () => {
      const theirsStay = () => {
        expect(localStorage.getItem('access_token')).toBe(nextToken)
        expect(localStorage.getItem('refresh_token')).toBe('elsewhere-r')
        expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/auth/logout'))).toEqual([])
      }

      it.each([['ended', false], ['was closed', true]])('in a sign-out that waited for its last saves until it %s', async (_name, closed) => {
        await openApp('kb')
        let saved!: () => void
        const release = makeDraftMirror({ kind: 'spec', user: 'author', tenant: 't', team: 'team-1', id: 's', field: 'f' } as never)
          .registerFlush(() => new Promise<void>((resolve) => { saved = resolve }))
        localStorage.setItem('allye.draft.v1:mine', 'text of the author')
        act(() => auth.logout())
        storeElsewhere(nextToken)
        await act(async () => {
          if (closed) window.dispatchEvent(new Event('pagehide'))
          else saved()
          await new Promise((resolve) => setTimeout(resolve, 20))
        })
        release()
        resetLocalDraftsForTests()
        theirsStay()
        expect(localStorage.getItem('allye.draft.v1:mine')).toBeNull()
        expect(auth.isAuthenticated).toBe(false)
      })

      it('as a two-step answer of the earlier person lands (ALY-318)', async () => {
        await openApp('kb')
        storeElsewhere(nextToken)
        await act(async () => {
          void auth.loginWithSocialTokens(createMockAccessToken('author', 'verified'), 'verified-r')
          await new Promise((resolve) => setTimeout(resolve, 20))
        })
        theirsStay()
        expect(vi.mocked(loadPageAgain).mock.calls).toEqual([[]])
      })

      it('as the answer of a password check lands', async () => {
        await openApp('kb')
        const answered = api.defaults.adapter
        api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
          storeElsewhere(nextToken)
          return { data: { data: { accessToken: createMockAccessToken('author', 'checked'), refreshToken: 'checked-r' } }, status: 200, statusText: '', headers: {}, config }
        }) as never
        await act(() => accountService.passwordReauth('a@example.com', 'secret').catch(() => {}))
        api.defaults.adapter = answered
        theirsStay()
        expect(loadPageAgain).toHaveBeenCalledTimes(1)
      })
    })

    it('sends as the person who signed in on this page', async () => {
      localStorage.clear()
      render(<QueryClientProvider client={new QueryClient()}><AuthProvider><App /></AuthProvider></QueryClientProvider>)
      await act(async () => { await auth.loginWithSocialTokens(AUTHOR, 'open-r') })
      expect(await screen.findByText('signed in')).toBeInTheDocument()
      await act(() => api.patch('/api/other', {}))
      expect(writesOf('/api/other').map((r) => r.token)).toEqual([AUTHOR])
      storeElsewhere(nextToken)
      await act(() => api.patch('/api/other', {}).catch(() => {}))
      expect(writesOf('/api/other')).toHaveLength(1)
      expect(loadPageAgain).toHaveBeenCalledTimes(1)
    })
  })

  it.each([
    ['with its event', true],
    ['before its event', false],
  ])('keeps a third sign-in from another tab during the wait for the last saves, %s (ALY-317)', async (_name, told) => {
    const third = createMockAccessToken('third', 'third')
    await openApp('kb')
    await act(async () => {
      void auth.loginWithSocialTokens(nextToken, 'next-r')
      await new Promise((resolve) => setTimeout(resolve, 20))
      localStorage.setItem('access_token', third)
      localStorage.setItem('refresh_token', 'third-r')
      if (told) window.dispatchEvent(new StorageEvent('storage', { key: 'access_token', oldValue: AUTHOR, newValue: third }))
      await new Promise((resolve) => setTimeout(resolve, 300))
    })
    expect(localStorage.getItem('access_token')).toBe(third)
    expect(localStorage.getItem('refresh_token')).toBe('third-r')
    expect(loadPageAgain).toHaveBeenCalledTimes(1)
  })

  it('loads the page again when the first profile load of the earlier person still runs', async () => {
    profileAnswer = new Promise(() => {})
    render(<QueryClientProvider client={new QueryClient()}><AuthProvider><App /></AuthProvider></QueryClientProvider>)
    await waitFor(() => expect(sent).toHaveLength(1))
    await act(async () => {
      void auth.loginWithSocialTokens(nextToken, 'next-r', '/projects')
      await vi.waitFor(() => expect(loadPageAgain).toHaveBeenCalledWith('/projects'))
    })
  })

  it('does not trust a stored profile of somebody else', async () => {
    const team = { id: 'team-1', name: 'Team' }
    setCache('profile_cache', { user: createMockUser({ id: 'somebody-else', name: 'Somebody Else' }), tenant: createMockTenant(), teams: [createMockTeamMembership(team)], team, permissions: ['projects:manage'] })
    let answer!: (value: unknown) => void
    profileAnswer = new Promise((resolve) => { answer = resolve })
    render(<QueryClientProvider client={new QueryClient()}><AuthProvider><App /></AuthProvider></QueryClientProvider>)
    await waitFor(() => expect(sent).toHaveLength(1))
    expect(auth.user).toBeNull()
    expect(auth.permissions).toEqual([])
    await act(async () => answer(null))
  })

  it('does not repeat a closing request after the stop', async () => {
    const rejected = () => new Response(JSON.stringify({ error: { code: 'TEAM_HEADER_REJECTED' } }), { status: 403 })
    const fetching = vi.fn(async () => {
      queueMicrotask(() => stopRequests())
      return rejected()
    })
    vi.stubGlobal('fetch', fetching)
    localStorage.setItem('allye_current_team_id', 'team-1')
    await kbService.updatePageKeepalive('p1', { content_md: 'x' } as never).catch(() => false)
    expect(fetching).toHaveBeenCalledTimes(1)
  })

  it('does not load the page again when the same person signs in', async () => {
    nextToken = createMockAccessToken('author', 'next')
    await openApp('kb')
    await act(async () => { await auth.login({ email: 'a@example.com', password: 'secret' }) })
    expect(await screen.findByText('signed in')).toBeInTheDocument()
    expect(loadPageAgain).not.toHaveBeenCalled()
    expect(localStorage.getItem('access_token')).toBe(nextToken)
  })

  // ALY-331 AC-09, AC-12, BR-03: the same person opens organization B; the session and the text belong to A
  describe('opening another organization', () => {
    const inA = createMockAccessToken('author', 'open', 'org-a')
    const inB = createMockAccessToken('author', 'switched', 'org-b')
    const draft = 'allye.draft.v1:org-a:author:team-1:spec-1:content'
    let refuse: { status: number; code: string } | null
    let beforeAnswer: (() => Promise<void>) | null

    beforeEach(() => {
      refuse = null
      beforeAnswer = null
      localStorage.setItem('access_token', inA)
      const others = api.defaults.adapter as (config: InternalAxiosRequestConfig) => Promise<unknown>
      api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
        const answer = (await (config.url?.endsWith('/auth/switch-organization') ? network({ ...config, url: '/api/ok', method: 'get' } as never) : others(config))) as { data: unknown }
        if (!config.url?.endsWith('/auth/switch-organization')) return answer
        await beforeAnswer?.()
        if (refuse) throw new AxiosError('refused', 'ERR_BAD_REQUEST', config, undefined, { ...answer, status: refuse.status, data: { error: { message: { code: refuse.code } } } } as never)
        return { ...answer, data: { data: { accessToken: inB, refreshToken: 'switched-r' } } }
      }) as never
      localStorage.setItem(draft, 'unsaved text')
    })
    const leaves = () => vi.waitFor(() => expect(loadPageAgain).toHaveBeenCalled(), { timeout: 4000 })

    it('saves the open page in the old one, then leaves for the start page with no team of the old one', async () => {
      await openApp('kb')
      await screen.findByText('kb ready')
      setCache('teams_list', [{ id: 'team-1' }])
      act(() => editKb('text of the author'))
      await act(async () => {
        void auth.switchOrganization('org-b')
        await leaves()
      })
      const saves = writesOf('/pages/p1').filter((r) => r.body.includes('text of the author'))
      expect(saves.length).toBeGreaterThan(0)
      expect(saves.map((r) => r.token)).toEqual(saves.map(() => inA))
      expect(sent.filter((r) => r.token === inB)).toEqual([])
      expect(screen.queryByText('signed in')).toBeNull()
      expect(vi.mocked(loadPageAgain).mock.calls).toEqual([['/']])
      expect([localStorage.getItem('access_token'), localStorage.getItem('refresh_token')]).toEqual([inB, 'switched-r'])
      expect(['allye_teams_list', 'allye_profile_cache', 'allye_current_team_id'].map((key) => localStorage.getItem(key))).toEqual([null, null, null])
      expect(localStorage.getItem(draft)).toBe('unsaved text')
      expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/auth/logout'))).toEqual([]) // the same sign-in goes on
    })

    it('goes on when the last save does not end in time, and keeps its text on the device', async () => {
      holdWrites = true
      await openApp('kb')
      await screen.findByText('kb ready')
      act(() => editKb('text of the author'))
      await act(async () => {
        void auth.switchOrganization('org-b')
        await leaves()
      })
      expect(localStorage.getItem('access_token')).toBe(inB)
      expect(recoveryCopies()).toContain('text of the author')
      expect(recoveryCopies()).not.toContain('org-b')
    })

    it.each([
      [404, 'ORGANIZATION_NOT_AVAILABLE'],
      [403, 'MFA_ENROLLMENT_REQUIRED'],
      [503, 'MFA_CHECK_UNAVAILABLE'],
    ])('keeps the session and the page after a refusal (%s %s)', async (status, code) => {
      refuse = { status, code }
      await openApp('kb')
      await act(async () => {
        await expect(auth.switchOrganization('org-b')).rejects.toMatchObject({ response: { status } })
      })
      expect(screen.getByText('signed in')).toBeInTheDocument()
      expect(localStorage.getItem('access_token')).toBe(inA)
      await act(() => api.patch('/api/other', {}))
      expect(writesOf('/api/other').map((r) => r.token)).toEqual([inA])
      expect(loadPageAgain).not.toHaveBeenCalled()
    })

    it('stores nothing when the person signed out in another tab meanwhile', async () => {
      await openApp('kb')
      await act(async () => {
        const switching = auth.switchOrganization('org-b').catch(() => {})
        localStorage.removeItem('access_token')
        localStorage.removeItem('refresh_token')
        await switching
      })
      expect(localStorage.getItem('access_token')).toBeNull()
      expect(loadPageAgain).toHaveBeenCalledTimes(1)
    })

    // The tokens are still stored while the last saves of a sign-out run, so only the page itself knows of it
    it('gives up when the person signs out here meanwhile', async () => {
      await openApp('kb')
      let saved!: () => void
      const release = makeDraftMirror({ kind: 'spec', user: 'author', tenant: 't', team: 'team-1', id: 's', field: 'f' } as never)
        .registerFlush(() => new Promise<void>((resolve) => { saved = resolve }))
      beforeAnswer = async () => auth.logout()
      let outcome: unknown
      await act(async () => {
        void auth.switchOrganization('org-b').catch((error: unknown) => { outcome = error })
        await vi.waitFor(() => expect(saved).toBeDefined())
        await new Promise((resolve) => setTimeout(resolve, 20))
      })
      expect(axios.isCancel(outcome)).toBe(true)
      expect(screen.getByText('signed in')).toBeInTheDocument() // the last saves of the sign-out still need the page
      await act(async () => {
        saved()
        await new Promise((resolve) => setTimeout(resolve, 20))
      })
      release()
      resetLocalDraftsForTests()
      expect(localStorage.getItem('access_token')).toBeNull()
      expect(vi.mocked(loadPageAgain).mock.calls).toEqual([['/login']])
    })

    it('leaves a newer sign-in of this page as it is', async () => {
      nextToken = createMockAccessToken('author', 'next', 'org-a')
      await openApp('kb')
      beforeAnswer = () => auth.login({ email: 'a@example.com', password: 'secret' }).then(() => {})
      let outcome: unknown
      await act(async () => {
        void auth.switchOrganization('org-b').catch((error: unknown) => { outcome = error })
        await new Promise((resolve) => setTimeout(resolve, 100))
      })
      expect([localStorage.getItem('access_token'), localStorage.getItem('refresh_token')]).toEqual([nextToken, 'next-r'])
      expect(axios.isCancel(outcome)).toBe(true)
      expect(loadPageAgain).not.toHaveBeenCalled()
    })

    it.each([
      ['told by the event', true],
      ['as its next request leaves', false],
    ])('makes another tab load again on the start page before it sends anything, %s', async (_name, told) => {
      await openApp('kb')
      await screen.findByText('kb ready')
      act(() => editKb('text of the author'))
      const before = sent.length
      localStorage.setItem('access_token', inB)
      localStorage.setItem('refresh_token', 'switched-r')
      await act(async () => {
        if (told) window.dispatchEvent(new StorageEvent('storage', { key: 'access_token', oldValue: inA, newValue: inB }))
        else await api.patch('/api/other', {}).catch(() => {})
      })
      expect(sent).toHaveLength(before)
      expect(vi.mocked(loadPageAgain).mock.calls).toEqual([['/']])
      expect(screen.queryByText('signed in')).toBeNull()
      expect(recoveryCopies()).toContain('text of the author')
    })

    it('still ends the session of the person who signs out, when another tab switched during the last saves', async () => {
      await openApp('kb')
      let saved!: () => void
      const release = makeDraftMirror({ kind: 'spec', user: 'author', tenant: 't', team: 'team-1', id: 's', field: 'f' } as never)
        .registerFlush(() => new Promise<void>((resolve) => { saved = resolve }))
      act(() => auth.logout())
      localStorage.setItem('access_token', inB)
      localStorage.setItem('refresh_token', 'switched-r')
      await act(async () => {
        saved()
        await new Promise((resolve) => setTimeout(resolve, 20))
      })
      release()
      resetLocalDraftsForTests()
      expect(localStorage.getItem('access_token')).toBeNull()
      expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/auth/logout')).map(([, init]) => init?.body)).toEqual([JSON.stringify({ token: 'switched-r' })])
    })
  })
})
