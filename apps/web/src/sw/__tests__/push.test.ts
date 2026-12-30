// @vitest-environment node
// The push and notificationclick handlers of the worker (ALY-275.2: AC-07, AC-08, AC-09, BR-02, BR-03, D-05, D-06, D-07).
// Exercised through the pure handlers with stubbed `showNotification` and `clients`; no real worker, no network.
import { describe, expect, it, vi } from 'vitest'

import { DEFAULT_PUSH_TAG, DEFAULT_PUSH_URL } from '../../lib/pwa/push-url'
import {
  NOTIFICATION_BODY,
  NOTIFICATION_ICON,
  NOTIFICATION_TITLE,
  NAVIGATE_MESSAGE_TYPE,
  handleNotificationClick,
  handlePush,
} from '../push'
import type { ClickDeps, ClickWindow, PushEventLike } from '../push'

/** A push event whose payload is whatever `json` does: returns a value, or throws like a malformed body. */
function pushEvent(payload: { kind: 'none' } | { kind: 'json'; value: unknown } | { kind: 'broken' }) {
  const waited: Array<Promise<unknown>> = []
  const event: PushEventLike = {
    data:
      payload.kind === 'none'
        ? null
        : {
            json: () => {
              if (payload.kind === 'broken') throw new SyntaxError('Unexpected token')
              return payload.value
            },
          },
    waitUntil: (promise) => {
      waited.push(promise)
    },
  }
  return { event, waited }
}

function run(payload: Parameters<typeof pushEvent>[0]) {
  const shown = vi.fn(async (_title: string, _options: Record<string, unknown>): Promise<void> => undefined)
  const { event, waited } = pushEvent(payload)
  handlePush(event, { showNotification: shown })
  return { shown, waited }
}

const constantOptions = (tag: string, url: string) => ({
  body: NOTIFICATION_BODY,
  icon: NOTIFICATION_ICON,
  renotify: true,
  tag,
  data: { url },
})

describe('the worker constants (D-06)', () => {
  it('holds the text and the icon', () => {
    expect(NOTIFICATION_TITLE).toBe('Allye')
    expect(NOTIFICATION_BODY).toBe('A session needs you')
    expect(NOTIFICATION_ICON).toBe('/hq/icons/icon-192.png')
    expect(NAVIGATE_MESSAGE_TYPE).toBe('ALLYE_NAVIGATE')
  })
})

describe('AC-07: a push always shows the constant notification', () => {
  it('passes a valid tag and url through', () => {
    const { shown } = run({ kind: 'json', value: { tag: 'sess_ab12', url: '/hq/live?session=ab12cd' } })
    expect(shown).toHaveBeenCalledTimes(1)
    expect(shown).toHaveBeenCalledWith('Allye', constantOptions('sess_ab12', '/hq/live?session=ab12cd'))
  })

  it('passes plain Live through', () => {
    const { shown } = run({ kind: 'json', value: { tag: 'allye-live', url: '/hq/live' } })
    expect(shown).toHaveBeenCalledWith('Allye', constantOptions('allye-live', '/hq/live'))
  })

  it('hands the showNotification promise to waitUntil', async () => {
    const pending = Promise.resolve()
    const shown = vi.fn(() => pending)
    const { event, waited } = pushEvent({ kind: 'json', value: {} })
    handlePush(event, { showNotification: shown })
    expect(waited).toHaveLength(1)
    expect(waited[0]).toBe(pending)
  })

  it.each([
    ['no data', { kind: 'none' } as const],
    ['malformed JSON', { kind: 'broken' } as const],
    ['an empty object', { kind: 'json', value: {} } as const],
    ['null', { kind: 'json', value: null } as const],
    ['an array', { kind: 'json', value: ['/hq/live?session=ab12cd', 'tag'] } as const],
    ['a string', { kind: 'json', value: '/hq/live?session=ab12cd' } as const],
    ['a number', { kind: 'json', value: 7 } as const],
    ['a boolean', { kind: 'json', value: true } as const],
  ])('shows the defaults for %s', (_name, payload) => {
    const { shown, waited } = run(payload)
    expect(shown).toHaveBeenCalledTimes(1)
    expect(shown).toHaveBeenCalledWith('Allye', constantOptions(DEFAULT_PUSH_TAG, DEFAULT_PUSH_URL))
    expect(waited).toHaveLength(1)
  })

  it('renders no text from the payload and ignores extra fields', () => {
    const { shown } = run({
      kind: 'json',
      value: {
        title: 'Evil title',
        body: 'Evil body',
        icon: 'https://evil.example/x.png',
        actions: [{ action: 'x', title: 'y' }],
        requireInteraction: true,
        renotify: false,
        tag: 'sess_ab12',
        url: '/hq/live?session=ab12cd',
        data: { url: 'https://evil.example' },
      },
    })
    expect(shown).toHaveBeenCalledWith('Allye', constantOptions('sess_ab12', '/hq/live?session=ab12cd'))
    const options = shown.mock.calls[0]![1]
    expect(Object.keys(options).sort()).toEqual(['body', 'data', 'icon', 'renotify', 'tag'])
    expect(JSON.stringify(shown.mock.calls[0])).not.toMatch(/Evil|evil/)
  })

  it('shows the notification whatever the state of the app windows (BR-02)', () => {
    // showNotification is the only dependency of the push handler: nothing can suppress it for a focused window.
    const { shown } = run({ kind: 'json', value: { url: '/hq/live?session=ab12cd' } })
    expect(shown).toHaveBeenCalledTimes(1)
  })
})

describe('AC-08: hostile urls and tags fall back to the constants', () => {
  const HOSTILE_URLS: Array<[string, unknown]> = [
    ['an absolute url', 'https://evil.example/hq/live'],
    ['an absolute url on this origin', 'https://app.allye.test/hq/live'],
    ['a protocol relative url', '//evil.example/hq/live'],
    ['javascript:', 'javascript:alert(1)'],
    ['a javascript: scheme with a tab', 'java\u0009script:alert(1)'],
    ['a path traversal', '/hq/live/../settings'],
    ['an encoded path traversal', '/hq/live/%2e%2e/settings'],
    ['a backslash', '/hq\\live'],
    ['another path', '/hq/settings'],
    ['a foreign parameter', '/hq/live?session=ab12cd&next=//evil.example'],
    ['only a foreign parameter', '/hq/live?next=/hq/settings'],
    ['an uppercase id', '/hq/live?session=AB12CD'],
    ['an over-long id', '/hq/live?session=0123456789abcdef'],
    ['a too short id', '/hq/live?session=abc'],
    ['a fragment', '/hq/live#x'],
    ['a newline suffix', '/hq/live\u000a'],
    ['a null', null],
    ['a number', 5],
    ['an object', { href: '/hq/live' }],
    ['an array', ['/hq/live']],
  ]

  it.each(HOSTILE_URLS)('uses /hq/live for %s', (_name, url) => {
    const { shown } = run({ kind: 'json', value: { tag: 'sess_ab12', url } })
    expect(shown).toHaveBeenCalledWith('Allye', constantOptions('sess_ab12', '/hq/live'))
  })

  const HOSTILE_TAGS: Array<[string, unknown]> = [
    ['an empty tag', ''],
    ['an over-long tag', 'a'.repeat(33)],
    ['a tag with a space', 'a b'],
    ['a tag with markup', '<b>x</b>'],
    ['a tag with a newline', 'abc\u000a'],
    ['a non-string tag', 12],
  ]

  it.each(HOSTILE_TAGS)('uses allye-live for %s', (_name, tag) => {
    const { shown } = run({ kind: 'json', value: { tag, url: '/hq/live' } })
    expect(shown).toHaveBeenCalledWith('Allye', constantOptions('allye-live', '/hq/live'))
  })
})

// --- notificationclick --------------------------------------------------------------------------------------

const ORIGIN = 'https://app.allye.test'

function windowAt(url: string, overrides: Partial<ClickWindow> = {}) {
  return {
    url,
    focus: vi.fn(async () => undefined),
    postMessage: vi.fn(),
    ...overrides,
  } satisfies ClickWindow
}

function tap(data: unknown, windows: readonly ClickWindow[], openWindow = vi.fn(async (_url: string) => null)) {
  const close = vi.fn()
  const waited: Array<Promise<unknown>> = []
  const matchAll = vi.fn(async (_options: { type: 'window'; includeUncontrolled: boolean }) => windows)
  const deps: ClickDeps = { origin: ORIGIN, matchAll, openWindow }
  handleNotificationClick(
    {
      notification: { close, data },
      waitUntil: (promise) => {
        waited.push(promise)
      },
    },
    deps,
  )
  return { close, waited, matchAll, openWindow }
}

describe('AC-09: a tap closes, focuses a window under /hq/ and messages it', () => {
  it('closes the notification and lists windows including uncontrolled ones', async () => {
    const { close, matchAll, waited } = tap({ url: '/hq/live' }, [windowAt(`${ORIGIN}/hq/home`)])
    expect(close).toHaveBeenCalledTimes(1)
    expect(matchAll).toHaveBeenCalledTimes(1)
    expect(matchAll).toHaveBeenCalledWith({ type: 'window', includeUncontrolled: true })
    expect(waited).toHaveLength(1)
    await waited[0]
  })

  it('focuses the window and posts exactly the navigate message with the stored url', async () => {
    const win = windowAt(`${ORIGIN}/hq/specs`)
    const { waited, openWindow } = tap({ url: '/hq/live?session=ab12cd' }, [win])
    await Promise.all(waited)
    expect(win.focus).toHaveBeenCalledTimes(1)
    expect(win.postMessage).toHaveBeenCalledTimes(1)
    expect(win.postMessage).toHaveBeenCalledWith({ type: 'ALLYE_NAVIGATE', url: '/hq/live?session=ab12cd' })
    expect(openWindow).not.toHaveBeenCalled()
  })

  it('ignores windows outside /hq/ and picks the first one under it', async () => {
    const other = windowAt(`${ORIGIN}/other/page`)
    const lookalike = windowAt(`${ORIGIN}/hqx/live`)
    const foreign = windowAt('https://evil.example/hq/live')
    const mine = windowAt(`${ORIGIN}/hq/live`)
    const { waited, openWindow } = tap({ url: '/hq/live' }, [other, lookalike, foreign, mine])
    await Promise.all(waited)
    expect(other.focus).not.toHaveBeenCalled()
    expect(lookalike.focus).not.toHaveBeenCalled()
    expect(foreign.focus).not.toHaveBeenCalled()
    expect(mine.focus).toHaveBeenCalledTimes(1)
    expect(mine.postMessage).toHaveBeenCalledWith({ type: 'ALLYE_NAVIGATE', url: '/hq/live' })
    expect(openWindow).not.toHaveBeenCalled()
  })

  it('opens a window when there is none', async () => {
    const { waited, openWindow } = tap({ url: '/hq/live?session=ab12cd' }, [])
    await Promise.all(waited)
    expect(openWindow).toHaveBeenCalledTimes(1)
    expect(openWindow).toHaveBeenCalledWith('/hq/live?session=ab12cd')
  })

  it('opens a window when none is under /hq/', async () => {
    const other = windowAt(`${ORIGIN}/elsewhere`)
    const { waited, openWindow } = tap({ url: '/hq/live' }, [other])
    await Promise.all(waited)
    expect(other.focus).not.toHaveBeenCalled()
    expect(openWindow).toHaveBeenCalledWith('/hq/live')
  })

  it('opens a window when focus rejects, and does not message the window', async () => {
    const win = windowAt(`${ORIGIN}/hq/live`, { focus: vi.fn(async () => Promise.reject(new Error('no focus'))) })
    const { waited, openWindow } = tap({ url: '/hq/live?session=ab12cd' }, [win])
    await Promise.all(waited)
    expect(win.postMessage).not.toHaveBeenCalled()
    expect(openWindow).toHaveBeenCalledWith('/hq/live?session=ab12cd')
  })

  it('opens a window when the message cannot be posted', async () => {
    const win = windowAt(`${ORIGIN}/hq/live`, {
      postMessage: vi.fn(() => {
        throw new Error('gone')
      }),
    })
    const { waited, openWindow } = tap({ url: '/hq/live' }, [win])
    await Promise.all(waited)
    expect(openWindow).toHaveBeenCalledWith('/hq/live')
  })

  it.each([
    ['no data', undefined],
    ['null data', null],
    ['a string', '/hq/live?session=ab12cd'],
    ['a non-string url', { url: 7 }],
    ['an absolute url', { url: 'https://evil.example/' }],
  ])('falls back to /hq/live for %s', async (_name, data) => {
    const { waited, openWindow } = tap(data, [])
    await Promise.all(waited)
    expect(openWindow).toHaveBeenCalledWith('/hq/live')
  })

  it('does not throw when the window list fails, and opens a window', async () => {
    const close = vi.fn()
    const waited: Array<Promise<unknown>> = []
    const openWindow = vi.fn(async (_url: string) => null)
    handleNotificationClick(
      { notification: { close, data: { url: '/hq/live' } }, waitUntil: (promise) => waited.push(promise) },
      { origin: ORIGIN, matchAll: async () => Promise.reject(new Error('boom')), openWindow },
    )
    await Promise.all(waited)
    expect(openWindow).toHaveBeenCalledWith('/hq/live')
  })
})
