import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  DRAFT_FIELD_MAX_CHARS,
  DRAFT_KEY_PREFIX,
  DRAFT_TTL_DURABLE_MS,
  DRAFT_TTL_SESSION_MS,
  clearAll,
  clearForTeam,
  flushAll,
  makeDraftMirror,
  pendingFlushCount,
  resetLocalDraftsForTests,
  sweepExpiredDrafts,
  type DraftMirrorEvent,
  type DraftScope,
} from '@/lib/local-drafts'

const SCOPE: DraftScope = { tenant: 't1', user: 'u1', team: 'tm1', entity: 'spec-1', field: 'content', kind: 'spec' }
const KEY = `${DRAFT_KEY_PREFIX}t1:u1:tm1:spec-1:content`

const draftKeys = (storage: Storage): string[] =>
  Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? '').filter((k) => k.startsWith(DRAFT_KEY_PREFIX))

/** The test setup backs localStorage and sessionStorage with ONE store; the two-storage tests need their own. */
function separateSessionStorage(): void {
  const map = new Map<string, string>()
  const stub = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    get length() {
      return map.size
    },
  } as Storage
  Object.defineProperty(window, 'sessionStorage', { value: stub, configurable: true, writable: true })
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  localStorage.setItem('access_token', 'token')
  resetLocalDraftsForTests()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('local-drafts store (ALY-134.1)', () => {
  it('keys entries by tenant, user, team, entity and field and round-trips text and base', () => {
    const mirror = makeDraftMirror(SCOPE)
    expect(mirror.write('hello', 'base-1')).toBe(true)
    expect(localStorage.getItem(KEY)).not.toBeNull()
    const draft = mirror.read()
    expect(draft).toMatchObject({ text: 'hello', base: 'base-1' })
    expect(typeof draft?.seq).toBe('number')
    expect(typeof draft?.tabId).toBe('string')
  })

  it('refuses write() without an access token and creates no key (AC-14)', () => {
    localStorage.removeItem('access_token')
    const mirror = makeDraftMirror(SCOPE)
    expect(mirror.write('secret', null)).toBe(false)
    expect(draftKeys(localStorage)).toEqual([])
  })

  it('keeps a 70,000-character text and refuses 500,001 characters (AC-06)', () => {
    const mirror = makeDraftMirror(SCOPE)
    const big = 'x'.repeat(70_000)
    expect(mirror.write(big, null)).toBe(true)
    expect(mirror.read()?.text).toBe(big)
    expect(mirror.write('y'.repeat(DRAFT_FIELD_MAX_CHARS), null)).toBe(true)
    expect(mirror.write('z'.repeat(DRAFT_FIELD_MAX_CHARS + 1), null)).toBe(false)
    // the refused write left the previous entry alone
    expect(mirror.read()?.text.startsWith('y')).toBe(true)
  })

  it('returns false when the storage throws on quota', () => {
    const mirror = makeDraftMirror(SCOPE)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })
    expect(mirror.write('text', null)).toBe(false)
  })

  it('evicts the oldest other entries first to stay under the 1 MB store cap', () => {
    vi.useFakeTimers()
    const make = (entity: string) => makeDraftMirror({ ...SCOPE, entity })
    const a = make('a')
    const b = make('b')
    const c = make('c')
    vi.setSystemTime(1_000)
    expect(a.write('a'.repeat(450_000), null)).toBe(true)
    vi.setSystemTime(2_000)
    expect(b.write('b'.repeat(450_000), null)).toBe(true)
    vi.setSystemTime(3_000)
    expect(c.write('c'.repeat(450_000), null)).toBe(true)
    expect(a.read()).toBeNull() // the oldest went
    expect(b.read()).not.toBeNull()
    expect(c.read()).not.toBeNull()
  })

  it('drops malformed entries and entries of another user on read', () => {
    const mirror = makeDraftMirror(SCOPE)
    localStorage.setItem(KEY, '{not json')
    expect(mirror.read()).toBeNull()
    expect(localStorage.getItem(KEY)).toBeNull()

    localStorage.setItem(KEY, JSON.stringify({ v: 1, text: 42, base: null, at: 1, exp: Date.now() + 1000, tab: 't', seq: 1, kind: 'spec', tenant: 't1', user: 'u1' }))
    expect(mirror.read()).toBeNull()

    localStorage.setItem(KEY, JSON.stringify({ v: 1, text: 'x', base: 5, at: 1, exp: Date.now() + 1000, tab: 't', seq: 1, kind: 'spec', tenant: 't1', user: 'u1' }))
    expect(mirror.read()).toBeNull()

    localStorage.setItem(KEY, JSON.stringify({ v: 1, text: 'x', base: null, at: 1, exp: Date.now() + 1000, tab: 't', seq: 1, kind: 'spec', tenant: 't1', user: 'someone-else' }))
    expect(mirror.read()).toBeNull()
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  it('expires spec drafts after 7 days and sweeps expired entries when the first mirror opens', () => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000)
    const mirror = makeDraftMirror(SCOPE)
    mirror.write('old', null)
    vi.setSystemTime(10_000 + DRAFT_TTL_DURABLE_MS - 1)
    expect(mirror.read()?.text).toBe('old')
    vi.setSystemTime(10_000 + DRAFT_TTL_DURABLE_MS + 1)
    expect(mirror.read()).toBeNull()

    vi.setSystemTime(20_000)
    mirror.write('again', null)
    vi.setSystemTime(20_000 + DRAFT_TTL_DURABLE_MS + 1)
    resetLocalDraftsForTests()
    makeDraftMirror({ ...SCOPE, entity: 'other' }) // first mirror of a "new page load": sweeps
    expect(draftKeys(localStorage)).toEqual([])
    sweepExpiredDrafts() // idempotent
  })

  it('keeps comment and task-notes drafts in sessionStorage for at most 24 h', () => {
    separateSessionStorage()
    vi.useFakeTimers()
    vi.setSystemTime(5_000)
    const notes = makeDraftMirror({ ...SCOPE, kind: 'task-notes', field: 'notes' })
    expect(notes.write('n', null)).toBe(true)
    expect(draftKeys(localStorage)).toEqual([])
    expect(draftKeys(sessionStorage)).toHaveLength(1)
    vi.setSystemTime(5_000 + DRAFT_TTL_SESSION_MS + 1)
    expect(notes.read()).toBeNull()
  })

  it('write() fails after clearAll() and creates no key; a mirror made after it writes again (AC-06)', () => {
    const mirror = makeDraftMirror(SCOPE)
    expect(mirror.write('mine', null)).toBe(true)
    clearAll()
    expect(draftKeys(localStorage)).toEqual([])
    expect(mirror.write('late flush', null)).toBe(false)
    expect(draftKeys(localStorage)).toEqual([])
    expect(makeDraftMirror(SCOPE).write('next login', null)).toBe(true)
  })

  it('clearAll() also removes the KB recovery mirror but not unrelated keys', () => {
    sessionStorage.setItem('allye:kb:recover:page-1', '{"text":"x"}')
    sessionStorage.setItem('unrelated', 'keep')
    makeDraftMirror(SCOPE).write('x', null)
    clearAll()
    expect(sessionStorage.getItem('allye:kb:recover:page-1')).toBeNull()
    expect(sessionStorage.getItem('unrelated')).toBe('keep')
  })

  it('clearForTeam() removes only that team and stops existing mirrors writing', () => {
    const one = makeDraftMirror(SCOPE)
    one.write('t1', null)
    const two = makeDraftMirror({ ...SCOPE, team: 'tm2' })
    two.write('t2', null)
    clearForTeam('tm1')
    expect(draftKeys(localStorage)).toEqual([`${DRAFT_KEY_PREFIX}t1:u1:tm2:spec-1:content`])
    expect(one.write('late', null)).toBe(false)
    expect(makeDraftMirror({ ...SCOPE, team: 'tm2' }).read()?.text).toBe('t2')
  })

  it('clears only an entry this tab wrote, or whose text equals what was saved (AC-08)', () => {
    const mirror = makeDraftMirror(SCOPE)
    const now = Date.now()
    const foreign = (text: string, seq: number) =>
      localStorage.setItem(KEY, JSON.stringify({ v: 1, text, base: null, at: now, exp: now + 60_000, tab: 'other-tab', seq, kind: 'spec', tenant: 't1', user: 'u1' }))

    foreign('their newer text', now + 5)
    expect(mirror.clear('something else')).toBe(false)
    expect(localStorage.getItem(KEY)).not.toBeNull()
    expect(mirror.clear('their newer text')).toBe(true)
    expect(localStorage.getItem(KEY)).toBeNull()

    mirror.write('mine', null)
    expect(mirror.clear()).toBe(true)
  })

  it('ignores a write older than another tab\'s entry and reports it kept (AC-08)', () => {
    const mirror = makeDraftMirror(SCOPE)
    const now = Date.now()
    localStorage.setItem(KEY, JSON.stringify({ v: 1, text: 'newer from other tab', base: null, at: now, exp: now + 60_000, tab: 'other-tab', seq: now + 1_000_000, kind: 'spec', tenant: 't1', user: 'u1' }))
    expect(mirror.write('older', null)).toBe(true)
    expect(JSON.parse(localStorage.getItem(KEY) ?? '{}').text).toBe('newer from other tab')
  })

  it('notifies a newer entry written by another tab on the storage event, never an own write (AC-08)', () => {
    const mirror = makeDraftMirror(SCOPE)
    const events: DraftMirrorEvent[] = []
    mirror.subscribe((e) => events.push(e))
    mirror.write('mine', null)
    window.dispatchEvent(new StorageEvent('storage', { key: KEY, newValue: localStorage.getItem(KEY) }))
    expect(events).toEqual([])

    const now = Date.now()
    const value = JSON.stringify({ v: 1, text: 'from tab B', base: 'b1', at: now, exp: now + 60_000, tab: 'tab-b', seq: now + 10, kind: 'spec', tenant: 't1', user: 'u1' })
    localStorage.setItem(KEY, value)
    window.dispatchEvent(new StorageEvent('storage', { key: KEY, newValue: value }))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'remote', draft: { text: 'from tab B', base: 'b1', tabId: 'tab-b' } })
    // the editor text is never touched by the store: only an event is emitted
  })

  it('treats the removal of access_token in another tab as a session-epoch change (AC-14)', () => {
    const mirror = makeDraftMirror(SCOPE)
    const events: DraftMirrorEvent[] = []
    mirror.subscribe((e) => events.push(e))
    expect(mirror.write('before', null)).toBe(true)

    localStorage.setItem('access_token', 'token') // token still present here, but another tab removed its copy
    window.dispatchEvent(new StorageEvent('storage', { key: 'access_token', newValue: null, oldValue: 'token' }))
    expect(events).toEqual([{ type: 'invalidated' }])
    expect(mirror.write('after', null)).toBe(false)
    // drafts of the same user stay (a forced logout does not purge)
    expect(localStorage.getItem(KEY)).not.toBeNull()
  })

  it('treats a team change made in another tab as a session-epoch change too', () => {
    const mirror = makeDraftMirror(SCOPE)
    const events: DraftMirrorEvent[] = []
    mirror.subscribe((e) => events.push(e))
    window.dispatchEvent(new StorageEvent('storage', { key: 'allye_current_team_id', newValue: 'tm2' }))
    expect(events).toEqual([{ type: 'invalidated' }])
    expect(mirror.write('after', null)).toBe(false)
  })

  it('subscribing to an already invalidated mirror reports it at once', () => {
    const mirror = makeDraftMirror(SCOPE)
    clearAll()
    const listener = vi.fn()
    mirror.subscribe(listener)
    expect(listener).toHaveBeenCalledWith({ type: 'invalidated' })
  })
})

describe('flushAll (ALY-134.1)', () => {
  it('runs every registered flush and waits for them', async () => {
    const mirror = makeDraftMirror(SCOPE)
    let done = false
    const unregister = mirror.registerFlush(async () => {
      await Promise.resolve()
      done = true
    })
    expect(pendingFlushCount()).toBe(1)
    await flushAll(2000)
    expect(done).toBe(true)
    unregister()
    expect(pendingFlushCount()).toBe(0)
  })

  it('abandons a flush that exceeds the timeout and never rejects', async () => {
    vi.useFakeTimers()
    const mirror = makeDraftMirror(SCOPE)
    mirror.registerFlush(() => new Promise<void>(() => undefined))
    mirror.registerFlush(() => {
      throw new Error('boom')
    })
    let settled = false
    const pending = flushAll(2000).then(() => {
      settled = true
    })
    await vi.advanceTimersByTimeAsync(1999)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(2)
    await pending
    expect(settled).toBe(true)
  })
})
