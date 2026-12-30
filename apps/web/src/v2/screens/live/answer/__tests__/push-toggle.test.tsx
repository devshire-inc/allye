import fs from 'node:fs'
import path from 'node:path'

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Link, MemoryRouter } from 'react-router-dom'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetPushClientForTests } from '@/lib/pwa/push-client'
import { PUSH_OWNER_KEY } from '@/lib/pwa/push-state'
import { setUpdateAction } from '@/lib/pwa/update-action'
import { contrast } from '@v2/tokens/__tests__/contrast-util'

import { PushToggle } from '../PushToggle'

// The Live header entry (ALY-275.3): AC-01 to AC-06, BR-01, BR-05, BR-06, NFR-01. The browser is a small fake and the
// push client, the hook and RowMenu are the real ones; only the service calls, the account and sonner's toast are replaced.
const h = vi.hoisted(() => ({
  getPushVapidKey: vi.fn(),
  subscribePush: vi.fn(),
  unsubscribePush: vi.fn(),
  toastError: vi.fn(),
  toast: vi.fn(),
}))
vi.mock('@/services/live.service', () => ({
  liveService: { getPushVapidKey: h.getPushVapidKey, subscribePush: h.subscribePush, unsubscribePush: h.unsubscribePush },
}))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }))
vi.mock('sonner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('sonner')>()
  return { ...actual, toast: Object.assign(h.toast, actual.toast, { error: h.toastError }) }
})

const VAPID_KEY = Buffer.from(Uint8Array.from({ length: 65 }, (_, i) => (i === 0 ? 4 : i))).toString('base64url')

interface Browser {
  requestPermission: ReturnType<typeof vi.fn>
  getRegistration: ReturnType<typeof vi.fn>
  update: ReturnType<typeof vi.fn>
  subscribe: ReturnType<typeof vi.fn>
  current: { endpoint: string; unsubscribe: ReturnType<typeof vi.fn>; toJSON: () => unknown } | null
}
let browser: Browser

interface Setup {
  permission?: NotificationPermission
  answer?: NotificationPermission
  subscribed?: boolean
  waiting?: boolean
  push?: boolean
}

function setup({ permission = 'default', answer = 'granted', subscribed = false, waiting = false, push = true }: Setup = {}) {
  const makeSub = () => {
    const sub = {
      endpoint: 'https://push.example.test/1',
      unsubscribe: vi.fn(async () => {
        browser.current = null
        return true
      }),
      toJSON: () => ({ endpoint: 'https://push.example.test/1', keys: { p256dh: 'P256', auth: 'AUTH' } }),
    }
    return sub
  }
  const registration = {
    waiting: waiting ? {} : null,
    installing: null,
    active: {},
    update: vi.fn(async () => {}),
    pushManager: {
      subscribe: vi.fn(async () => (browser.current = makeSub())),
      getSubscription: vi.fn(async () => browser.current),
    },
  }
  browser = {
    requestPermission: vi.fn(async () => {
      ;(window.Notification as unknown as { permission: string }).permission = answer
      return answer
    }),
    getRegistration: vi.fn(async () => registration),
    update: registration.update,
    subscribe: registration.pushManager.subscribe,
    current: subscribed ? makeSub() : null,
  }
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { getRegistration: browser.getRegistration, ready: Promise.resolve(registration) },
  })
  Object.defineProperty(window, 'Notification', {
    configurable: true,
    writable: true,
    value: Object.assign(function Notification() {}, { permission, requestPermission: browser.requestPermission }),
  })
  if (push) Object.defineProperty(window, 'PushManager', { configurable: true, writable: true, value: function PushManager() {} })
  else Reflect.deleteProperty(window, 'PushManager')
}

function renderToggle(onInstall = vi.fn()) {
  const view = render(
    <MemoryRouter>
      <Link to="/elsewhere">go</Link>
      <PushToggle onInstall={onInstall} />
    </MemoryRouter>,
  )
  return { onInstall, ...view }
}

async function openMenu() {
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: 'Notifications' }))
  return user
}

beforeEach(() => {
  resetPushClientForTests()
  localStorage.clear()
  h.getPushVapidKey.mockReset().mockResolvedValue(VAPID_KEY)
  h.subscribePush.mockReset().mockResolvedValue(undefined)
  h.unsubscribePush.mockReset().mockResolvedValue(undefined)
  h.toastError.mockReset()
  h.toast.mockReset()
})

afterEach(() => {
  cleanup()
  setUpdateAction(null)
  vi.restoreAllMocks()
  Reflect.deleteProperty(navigator, 'serviceWorker')
  Reflect.deleteProperty(window, 'Notification')
  Reflect.deleteProperty(window, 'PushManager')
  Reflect.deleteProperty(window, 'electronAPI')
})

describe('the entry per state (AC-01)', () => {
  it('AC-01: off offers one entry, Enable notifications', async () => {
    setup()
    renderToggle()
    await openMenu()
    const items = screen.getAllByRole('menuitem')
    expect(items.map((item) => item.textContent)).toEqual(['Enable notifications'])
    expect(items[0]).not.toHaveAttribute('aria-disabled')
  })

  it('AC-01: on offers one entry, Disable notifications', async () => {
    setup({ permission: 'granted', subscribed: true })
    renderToggle()
    await openMenu()
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Disable notifications'])
  })

  it('AC-01: blocked offers one disabled entry that says why, with the reason exposed', async () => {
    setup({ permission: 'denied' })
    renderToggle()
    await openMenu()
    const item = screen.getByRole('menuitem', { name: 'Notifications are blocked in your browser settings' })
    expect(screen.getAllByRole('menuitem')).toHaveLength(1)
    expect(item).toHaveAttribute('aria-disabled', 'true')
    expect(item).toHaveAttribute('title')
    expect(item).toHaveAttribute('aria-describedby')
  })

  it('AC-01: unsupported (no PushManager) offers one disabled entry', async () => {
    setup({ push: false })
    renderToggle()
    await openMenu()
    const item = screen.getByRole('menuitem', { name: "Notifications aren't supported here" })
    expect(screen.getAllByRole('menuitem')).toHaveLength(1)
    expect(item).toHaveAttribute('aria-disabled', 'true')
    expect(item).toHaveAttribute('aria-describedby')
  })

  it('AC-01: needs-install offers an enabled Install Allye to get notifications', async () => {
    setup()
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148')
    renderToggle()
    await openMenu()
    const item = screen.getByRole('menuitem', { name: 'Install Allye to get notifications' })
    expect(screen.getAllByRole('menuitem')).toHaveLength(1)
    expect(item).not.toHaveAttribute('aria-disabled')
  })

  it('AC-01: hidden (no state resolved yet) renders no entry; the ⋯ button is named Notifications once it does', async () => {
    setup()
    const { container } = renderToggle()
    expect(container.querySelector('button[aria-haspopup="menu"]')).toBeNull()
    expect(await screen.findByRole('button', { name: 'Notifications' })).toBeInTheDocument()
  })

  it('AC-16, BR-05: in Electron it renders nothing and never touches the service worker', async () => {
    setup()
    window.electronAPI = {} as typeof window.electronAPI
    const { container } = renderToggle()
    // The mount effect has run its course once the hook's lazy import would have resolved.
    await act(async () => {
      await import('@/lib/pwa/push-client')
    })
    expect(container.querySelector('button[aria-haspopup="menu"]')).toBeNull()
    expect(browser.getRegistration).not.toHaveBeenCalled()
    expect(browser.requestPermission).not.toHaveBeenCalled()
  })
})

describe('the click (AC-02 to AC-06, BR-01, BR-06)', () => {
  it('AC-06, BR-06: needs-install selects the install action and makes no permission request', async () => {
    setup()
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148')
    const { onInstall } = renderToggle()
    const user = await openMenu()
    await user.click(screen.getByRole('menuitem', { name: 'Install Allye to get notifications' }))
    expect(onInstall).toHaveBeenCalledTimes(1)
    expect(browser.requestPermission).not.toHaveBeenCalled()
    expect(browser.subscribe).not.toHaveBeenCalled()
  })

  it('AC-02: Enable asks the permission in the click, subscribes, posts, writes the marker and the entry becomes Disable', async () => {
    setup()
    renderToggle()
    const user = await openMenu()
    await user.click(screen.getByRole('menuitem', { name: 'Enable notifications' }))

    expect(browser.requestPermission).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(h.subscribePush).toHaveBeenCalledTimes(1))
    expect(h.subscribePush).toHaveBeenCalledWith({ endpoint: 'https://push.example.test/1', keys: { p256dh: 'P256', auth: 'AUTH' } })
    await waitFor(() => expect(localStorage.getItem(PUSH_OWNER_KEY)).toBe('u1'))
    await user.click(await screen.findByRole('button', { name: 'Notifications' }))
    expect(await screen.findByRole('menuitem', { name: 'Disable notifications' })).toBeInTheDocument()
    expect(h.toastError).not.toHaveBeenCalled()
  })

  it('AC-02: the menu item reaches requestPermission synchronously, before the key is fetched (real RowMenu seam)', async () => {
    setup()
    renderToggle()
    await openMenu()
    const item = screen.getByRole('menuitem', { name: 'Enable notifications' })

    act(() => {
      fireEvent.click(item)
    })
    // No await: the prompt was asked inside the click, and nothing else has run yet.
    expect(browser.requestPermission).toHaveBeenCalledTimes(1)
    expect(h.getPushVapidKey).not.toHaveBeenCalled()
    await waitFor(() => expect(localStorage.getItem(PUSH_OWNER_KEY)).toBe('u1'))
  })

  it('AC-04: a denied prompt turns the entry into the blocked note', async () => {
    setup({ answer: 'denied' })
    renderToggle()
    const user = await openMenu()
    await user.click(screen.getByRole('menuitem', { name: 'Enable notifications' }))
    await user.click(await screen.findByRole('button', { name: 'Notifications' }))
    expect(await screen.findByRole('menuitem', { name: 'Notifications are blocked in your browser settings' })).toHaveAttribute('aria-disabled', 'true')
    expect(h.toastError).not.toHaveBeenCalled()
  })

  it('AC-04: a failure shows an error toast and the entry stays Enable', async () => {
    setup()
    h.getPushVapidKey.mockRejectedValue(new Error('network down'))
    renderToggle()
    const user = await openMenu()
    await user.click(screen.getByRole('menuitem', { name: 'Enable notifications' }))
    await waitFor(() => expect(h.toastError).toHaveBeenCalledTimes(1))
    expect(browser.current).toBeNull()
    await user.click(await screen.findByRole('button', { name: 'Notifications' }))
    expect(await screen.findByRole('menuitem', { name: 'Enable notifications' })).toBeInTheDocument()
  })

  it('AC-04: a failure of the client itself shows its specific message', async () => {
    setup()
    h.getPushVapidKey.mockResolvedValue('not base64url!!')
    renderToggle()
    const user = await openMenu()
    await user.click(screen.getByRole('menuitem', { name: 'Enable notifications' }))
    await waitFor(() => expect(h.toastError).toHaveBeenCalledTimes(1))
    expect(h.toastError.mock.calls[0]![0]).toMatch(/invalid notification key/i)
  })

  it('AC-03: with a waiting worker it asks to reload, with the Reload action, and neither prompts nor subscribes', async () => {
    setup({ waiting: true })
    const reload = vi.fn(async () => {})
    setUpdateAction(reload)
    renderToggle()
    const user = await openMenu()
    await user.click(screen.getByRole('menuitem', { name: 'Enable notifications' }))

    await waitFor(() => expect(h.toast).toHaveBeenCalledTimes(1))
    const [text, options] = h.toast.mock.calls[0] as [string, { action: { label: string; onClick: () => void } }]
    expect(text).toBe('Reload Allye to turn on notifications')
    expect(options.action.label).toBe('Reload')
    options.action.onClick()
    expect(reload).toHaveBeenCalledTimes(1)
    expect(browser.requestPermission).not.toHaveBeenCalled()
    expect(browser.subscribe).not.toHaveBeenCalled()
  })

  it('AC-03: with no update action to run the text is shown without an action', async () => {
    setup({ waiting: true })
    renderToggle()
    const user = await openMenu()
    await user.click(screen.getByRole('menuitem', { name: 'Enable notifications' }))
    await waitFor(() => expect(h.toast).toHaveBeenCalledTimes(1))
    expect(h.toast.mock.calls[0]![0]).toBe('Reload Allye to turn on notifications')
    expect(h.toast.mock.calls[0]![1]?.action).toBeUndefined()
  })

  it('AC-05: Disable deletes the subscription, unsubscribes, clears the marker and the entry becomes Enable', async () => {
    setup({ permission: 'granted', subscribed: true })
    localStorage.setItem(PUSH_OWNER_KEY, 'u1')
    renderToggle()
    const user = await openMenu()
    const sub = browser.current!
    await user.click(screen.getByRole('menuitem', { name: 'Disable notifications' }))

    await waitFor(() => expect(sub.unsubscribe).toHaveBeenCalledTimes(1))
    expect(h.unsubscribePush).toHaveBeenCalledWith({ endpoint: 'https://push.example.test/1', keys: { p256dh: 'P256', auth: 'AUTH' } })
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBeNull()
    await user.click(await screen.findByRole('button', { name: 'Notifications' }))
    expect(await screen.findByRole('menuitem', { name: 'Enable notifications' })).toBeInTheDocument()
  })

  it('AC-05: a Disable that fails offline shows an error toast and stays on', async () => {
    setup({ permission: 'granted', subscribed: true })
    localStorage.setItem(PUSH_OWNER_KEY, 'u1')
    h.unsubscribePush.mockRejectedValue(new Error('offline'))
    renderToggle()
    const user = await openMenu()
    const sub = browser.current!
    await user.click(screen.getByRole('menuitem', { name: 'Disable notifications' }))

    await waitFor(() => expect(h.toastError).toHaveBeenCalledTimes(1))
    expect(sub.unsubscribe).not.toHaveBeenCalled()
    expect(localStorage.getItem(PUSH_OWNER_KEY)).toBe('u1')
    await user.click(await screen.findByRole('button', { name: 'Notifications' }))
    expect(await screen.findByRole('menuitem', { name: 'Disable notifications' })).toBeInTheDocument()
  })

  it('BR-01: while a change runs the entry is disabled, so a second press starts nothing', async () => {
    setup()
    let release: (key: string) => void = () => {}
    h.getPushVapidKey.mockReturnValue(new Promise<string>((resolve) => (release = resolve)))
    renderToggle()
    const user = await openMenu()
    await user.click(screen.getByRole('menuitem', { name: 'Enable notifications' }))
    await waitFor(() => expect(h.getPushVapidKey).toHaveBeenCalledTimes(1))

    await user.click(screen.getByRole('button', { name: 'Notifications' }))
    const item = await screen.findByRole('menuitem', { name: 'Enable notifications' })
    expect(item).toHaveAttribute('aria-disabled', 'true')
    await user.click(item)
    expect(browser.requestPermission).toHaveBeenCalledTimes(1)

    release(VAPID_KEY)
    await waitFor(() => expect(localStorage.getItem(PUSH_OWNER_KEY)).toBe('u1'))
  })

  it('AC-02, BR-01: no permission call and no worker update on mount or on a route change', async () => {
    setup()
    renderToggle()
    await screen.findByRole('button', { name: 'Notifications' })
    await userEvent.click(screen.getByRole('link', { name: 'go' }))
    expect(browser.getRegistration).toHaveBeenCalledTimes(1)
    expect(browser.requestPermission).not.toHaveBeenCalled()
    expect(browser.update).not.toHaveBeenCalled()
    expect(browser.subscribe).not.toHaveBeenCalled()
    expect(h.getPushVapidKey).not.toHaveBeenCalled()
  })
})

// NFR-01: the text of the menu entries reaches 4.5:1 in every theme. The pairs are read from the classes of the rendered
// menu (nearest text-ay-* and bg-ay-* of every element that holds text, plus the highlighted surface an item takes), then
// checked against the tokens of themes.json.
type Themes = Record<string, { light: boolean; tokens: Record<string, string> }>
const themes = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../../../../tokens/themes.json'), 'utf8')) as Themes
const themeEntries = Object.entries(themes)
const tokenNames = new Set(Object.keys(themeEntries[0]![1].tokens))
const PAGE_SURFACE = 'bg'

function tokenClass(el: Element, prefix: 'text' | 'bg'): string | null {
  for (const cls of el.classList) {
    if (!cls.startsWith(`${prefix}-ay-`)) continue
    const name = cls.slice(`${prefix}-ay-`.length)
    if (tokenNames.has(name)) return name
  }
  return null
}

function nearest(el: Element | null, prefix: 'text' | 'bg'): string | null {
  for (let node = el; node && node !== document.documentElement; node = node.parentElement) {
    const found = tokenClass(node, prefix)
    if (found) return found
  }
  return null
}

function pairsOf(menu: Element): Set<string> {
  const pairs = new Set<string>()
  for (const el of [menu, ...menu.querySelectorAll('*')]) {
    if (![...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim())) continue
    const fg = nearest(el, 'text')
    expect(fg, `text colour of "${el.textContent?.trim()}"`).not.toBeNull()
    pairs.add(`${fg}|${nearest(el, 'bg') ?? PAGE_SURFACE}`)
    // The surface an item takes while highlighted (data-[highlighted]:bg-ay-*).
    for (let node: Element | null = el; node && node !== menu.parentElement; node = node.parentElement) {
      for (const cls of node.classList) {
        const m = /^data-\[highlighted\]:bg-ay-(.+)$/.exec(cls)
        if (m && tokenNames.has(m[1]!)) pairs.add(`${fg}|${m[1]}`)
      }
    }
  }
  return pairs
}

describe('menu text contrast (NFR-01)', () => {
  const observed = new Set<string>()

  beforeAll(async () => {
    const states: Array<{ setup: Setup; ios?: boolean; name: string }> = [
      { setup: {}, name: 'Enable notifications' },
      { setup: { permission: 'granted', subscribed: true }, name: 'Disable notifications' },
      { setup: {}, ios: true, name: 'Install Allye to get notifications' },
    ]
    for (const state of states) {
      resetPushClientForTests()
      setup(state.setup)
      if (state.ios) vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148')
      renderToggle()
      await openMenu()
      const item = await screen.findByRole('menuitem', { name: state.name })
      expect(item).not.toHaveAttribute('aria-disabled')
      pairsOf(item.closest('[role="menu"]')!).forEach((pair) => observed.add(pair))
      cleanup()
      vi.restoreAllMocks()
    }
  })

  it('reads real pairs from the enabled entries (Enable, Disable, Install) and the menu surface', () => {
    expect([...observed].sort()).toEqual(['t|p', 't|r'])
  })

  it('covers the 26 themes', () => {
    expect(themeEntries).toHaveLength(26)
  })

  for (const [id, { tokens }] of themeEntries) {
    it(`${id}: the entry text reaches 4.5:1 on the menu surface and on the highlighted row`, () => {
      expect(observed.size).toBeGreaterThan(0)
      for (const pair of observed) {
        const [fg, bg] = pair.split('|') as [string, string]
        expect(contrast(tokens[fg]!, tokens[bg]!), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5)
      }
    })
  }

  it('the disabled entries are inactive components: they render dimmed, never activate, and say why through the accessible description', async () => {
    // WCAG 1.4.3 does not apply to text of inactive user interface components; the reason is exposed instead.
    for (const state of [{ permission: 'denied' as const }, { push: false }]) {
      resetPushClientForTests()
      setup(state)
      renderToggle()
      await openMenu()
      const item = (await screen.findAllByRole('menuitem'))[0]!
      expect(item).toHaveAttribute('aria-disabled', 'true')
      expect(item.className).toContain('aria-disabled:opacity-50')
      const reason = document.getElementById(item.getAttribute('aria-describedby')!)
      expect(reason?.textContent?.length).toBeGreaterThan(10)
      expect(item.getAttribute('title')).toBe(reason?.textContent)
      cleanup()
    }
  })
})
