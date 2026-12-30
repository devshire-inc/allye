import { act, render } from '@testing-library/react'
import { StrictMode, type ReactNode } from 'react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { appNavigate, registerAppNavigate } from '@/lib/app-navigation'
import { SW_SCOPE } from '@/lib/pwa/sw-protocol'
import { useLeaveGuard } from '@v2/patterns/document/use-leave-guard'
import { SwMessageBridge } from '../SwMessageBridge'

const isElectron = vi.hoisted(() => vi.fn())
vi.mock('@/lib/desktop', () => ({ isElectron }))

let location = ''
function Probe() {
  const l = useLocation()
  location = `${l.pathname}${l.search}`
  return null
}

type Listener = (event: MessageEvent) => void
interface FakeContainer {
  addEventListener: ReturnType<typeof vi.fn>
  removeEventListener: ReturnType<typeof vi.fn>
  getRegistration: ReturnType<typeof vi.fn>
  startMessages: ReturnType<typeof vi.fn>
  controller: unknown
}

const activeWorker = { name: 'active' }
const otherWorker = { name: 'other' }

let container: FakeContainer
let listeners: Listener[]
const original = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')

function install(value: FakeContainer | undefined) {
  Object.defineProperty(navigator, 'serviceWorker', { value, configurable: true })
}

/** A message event with a chosen source (jsdom's MessageEvent refuses a plain object as source). */
function message(data: unknown, source: unknown = activeWorker): MessageEvent {
  return { data, source } as unknown as MessageEvent
}

async function deliver(event: MessageEvent) {
  await act(async () => {
    for (const l of [...listeners]) l(event)
  })
}

const navigateMessage = (url: unknown) => message({ type: 'ALLYE_NAVIGATE', url })

/** A Document with unsaved text beside the bridge (the shared leave guard, router-agnostic). */
function DirtyDocument({ confirm, onDiscard }: { confirm: () => Promise<boolean>; onDiscard?: () => void }) {
  useLeaveGuard(true, { confirm, onDiscard })
  return null
}

function tree(bridge: boolean, document?: ReactNode) {
  return (
    <MemoryRouter initialEntries={['/']}>
      {bridge ? <SwMessageBridge /> : null}
      {document}
      <Probe />
    </MemoryRouter>
  )
}

function mount(strict = false) {
  return render(strict ? <StrictMode>{tree(true)}</StrictMode> : tree(true))
}

describe('SwMessageBridge (ALY-275.4)', () => {
  beforeEach(() => {
    location = ''
    listeners = []
    isElectron.mockReturnValue(false)
    container = {
      addEventListener: vi.fn((type: string, l: Listener) => {
        if (type === 'message') listeners.push(l)
      }),
      removeEventListener: vi.fn((type: string, l: Listener) => {
        if (type === 'message') listeners = listeners.filter((x) => x !== l)
      }),
      getRegistration: vi.fn(() => Promise.resolve({ active: activeWorker })),
      startMessages: vi.fn(),
      controller: null, // an uncontrolled window: the check never relies on the controller
    }
    install(container)
  })
  afterEach(() => {
    if (original) Object.defineProperty(navigator, 'serviceWorker', original)
    else Reflect.deleteProperty(navigator, 'serviceWorker')
  })

  it('AC-10: a session url from the active worker opens Live without the /hq base, on an uncontrolled window', async () => {
    mount()
    expect(container.controller).toBeNull()
    await deliver(navigateMessage('/hq/live?session=abcd'))
    expect(location).toBe('/live?session=abcd')
    expect(container.getRegistration).toHaveBeenCalledWith(SW_SCOPE)
  })

  it('AC-10, AC-11: plain /hq/live opens plain /live', async () => {
    mount()
    await deliver(navigateMessage('/hq/live'))
    expect(location).toBe('/live')
  })

  it('AC-10: accepts the longest short id and calls startMessages once on mount', async () => {
    mount()
    expect(container.startMessages).toHaveBeenCalledTimes(1)
    await deliver(navigateMessage('/hq/live?session=0123abcd'))
    expect(location).toBe('/live?session=0123abcd')
  })

  it('AC-10: works with no auth provider in the tree (signed out)', async () => {
    mount()
    await deliver(navigateMessage('/hq/live?session=ffff0000'))
    expect(location).toBe('/live?session=ffff0000')
  })

  it('AC-10: ignores a message whose source is not the registration active worker', async () => {
    mount()
    await deliver(message({ type: 'ALLYE_NAVIGATE', url: '/hq/live?session=abcd' }, otherWorker))
    await deliver(message({ type: 'ALLYE_NAVIGATE', url: '/hq/live?session=abcd' }, null))
    await deliver(message({ type: 'ALLYE_NAVIGATE', url: '/hq/live?session=abcd' }, window))
    expect(location).toBe('/')
  })

  it.each([
    ['null', null],
    ['undefined', undefined],
  ])('AC-10: a %s source never matches a registration without an active worker', async (_name, source) => {
    mount()
    for (const active of [null, undefined]) {
      container.getRegistration.mockResolvedValueOnce({ active })
      // Built directly: `message()` would replace an undefined source by the active worker through its default.
      await deliver({ data: { type: 'ALLYE_NAVIGATE', url: '/hq/live?session=abcd' }, source } as unknown as MessageEvent)
    }
    expect(location).toBe('/')
  })

  it('AC-10: ignores a message when there is no registration or it has no active worker', async () => {
    mount()
    container.getRegistration.mockResolvedValueOnce(undefined)
    await deliver(navigateMessage('/hq/live'))
    container.getRegistration.mockResolvedValueOnce({ active: null })
    await deliver(navigateMessage('/hq/live'))
    container.getRegistration.mockRejectedValueOnce(new Error('no'))
    await deliver(navigateMessage('/hq/live'))
    expect(location).toBe('/')
  })

  it.each([
    ['another type', { type: 'SKIP_WAITING', url: '/hq/live' }],
    ['no type', { url: '/hq/live' }],
    ['a string', '/hq/live'],
    ['null data', null],
    ['undefined data', undefined],
    ['a non-string type', { type: 1, url: '/hq/live' }],
  ])('AC-10: ignores %s', async (_name, data) => {
    mount()
    await deliver(message(data))
    expect(location).toBe('/')
    expect(container.getRegistration).not.toHaveBeenCalled()
  })

  it.each([
    ['a protocol-relative url', '//evil.example/hq/live'],
    ['an absolute url', 'https://evil.example/hq/live'],
    ['a javascript url', 'javascript:alert(1)'],
    ['a traversal', '/hq/live/../../admin'],
    ['an encoded traversal', '/hq/live?session=%2e%2e%2f'],
    ['a foreign parameter', '/hq/live?next=/settings'],
    ['an extra parameter', '/hq/live?session=abcd&next=/settings'],
    ['an uppercase id', '/hq/live?session=ABCD'],
    ['a too short id', '/hq/live?session=abc'],
    ['a too long id', '/hq/live?session=abcdef012'],
    ['a fragment', '/hq/live#x'],
    ['another page', '/hq/settings'],
    ['no base', '/live?session=abcd'],
    ['a control character', '/hq/live?session=abcd\u0000'],
    ['a trailing newline', '/hq/live\n'],
    ['a trailing newline after the id', '/hq/live?session=abcd\u000a'],
    ['a bidi character', '/hq/live?session=abcd\u202e'],
    ['a number', 42],
    ['an object', { toString: () => '/hq/live?session=abcd' }],
    ['null', null],
    ['undefined', undefined],
  ])('AC-10: %s is ignored, with no registration lookup and no navigation', async (_name, url) => {
    mount()
    await deliver(navigateMessage(url))
    expect(location).toBe('/')
    expect(container.getRegistration).not.toHaveBeenCalled()
  })

  it('AC-10: a message without a url field is ignored', async () => {
    mount()
    await deliver(message({ type: 'ALLYE_NAVIGATE' }))
    expect(location).toBe('/')
    expect(container.getRegistration).not.toHaveBeenCalled()
  })

  it('AC-10: the target is rebuilt, the message string is never forwarded', async () => {
    mount()
    const url = '/hq/live?session=abcd'
    const forwarded = new String(url)
    await deliver(navigateMessage(url))
    expect(location).toBe('/live?session=abcd')
    expect(location).not.toBe(url)
    expect(location).not.toBe(String(forwarded))
  })

  it('AC-10: an unmounted bridge does not navigate when the registration resolves late', async () => {
    let resolve: (value: { active: unknown }) => void = () => undefined
    container.getRegistration.mockReturnValueOnce(new Promise((r) => (resolve = r)))
    // Only the bridge unmounts; the router and the probe stay, so a late navigate would show in the location.
    const { rerender } = mount()
    await deliver(navigateMessage('/hq/live?session=abcd'))
    rerender(tree(false))
    expect(listeners).toHaveLength(0)
    await act(async () => {
      resolve({ active: activeWorker })
      await Promise.resolve()
    })
    expect(location).toBe('/')
  })

  it('AC-10: removes its listener on unmount and keeps exactly one in strict mode', async () => {
    const { unmount } = mount(true)
    expect(listeners).toHaveLength(1)
    await deliver(navigateMessage('/hq/live?session=abcd'))
    expect(location).toBe('/live?session=abcd')
    unmount()
    expect(listeners).toHaveLength(0)
    expect(container.removeEventListener).toHaveBeenCalledWith('message', expect.any(Function))
  })

  it('is a no-op without navigator.serviceWorker', () => {
    Reflect.deleteProperty(navigator, 'serviceWorker')
    install(undefined)
    expect(() => mount()).not.toThrow()
    expect(listeners).toHaveLength(0)
  })

  it('AC-16, BR-05: Electron gets no listener at all', () => {
    isElectron.mockReturnValue(true)
    mount()
    expect(container.addEventListener).not.toHaveBeenCalled()
    expect(container.startMessages).not.toHaveBeenCalled()
  })

  describe('leave guard (ALY-292.1, AC-01, AC-02, D-02)', () => {
    const tap = () => deliver(navigateMessage('/hq/live?session=abcd'))
    const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 10))))

    it('a tap over a dirty Document asks and stays on cancel', async () => {
      const confirm = vi.fn().mockResolvedValue(false)
      const onDiscard = vi.fn()
      render(tree(true, <DirtyDocument confirm={confirm} onDiscard={onDiscard} />))
      await tap()
      await settle()
      expect(confirm).toHaveBeenCalledTimes(1)
      expect(location).toBe('/')
      expect(onDiscard).not.toHaveBeenCalled()
    })

    it('a tap over a dirty Document discards and navigates on confirm', async () => {
      const confirm = vi.fn().mockResolvedValue(true)
      const onDiscard = vi.fn()
      render(tree(true, <DirtyDocument confirm={confirm} onDiscard={onDiscard} />))
      await tap()
      await settle()
      expect(confirm).toHaveBeenCalledTimes(1)
      expect(onDiscard).toHaveBeenCalledTimes(1)
      expect(location).toBe('/live?session=abcd')
    })

    it('an invalid or foreign message never asks', async () => {
      const confirm = vi.fn().mockResolvedValue(true)
      render(tree(true, <DirtyDocument confirm={confirm} />))
      await deliver(navigateMessage('/hq/settings'))
      await deliver(message({ type: 'ALLYE_NAVIGATE', url: '/hq/live' }, otherWorker))
      await settle()
      expect(confirm).not.toHaveBeenCalled()
      expect(location).toBe('/')
    })

    it('a bridge unmounted while the prompt is open does not navigate after the answer', async () => {
      let answer: (value: boolean) => void = () => undefined
      const confirm = vi.fn(() => new Promise<boolean>((r) => (answer = r)))
      const { rerender } = render(tree(true, <DirtyDocument confirm={confirm} />))
      await tap()
      await settle()
      rerender(tree(false, <DirtyDocument confirm={confirm} />))
      await act(async () => answer(true))
      expect(location).toBe('/')
    })

    it('installs the guard of appNavigate while mounted and removes it on unmount', async () => {
      const confirm = vi.fn().mockResolvedValue(false)
      const navigate = vi.fn()
      registerAppNavigate(navigate)
      const { rerender } = render(tree(true, <DirtyDocument confirm={confirm} />))
      expect(appNavigate('/settings')).toBe(true)
      await settle()
      expect(confirm).toHaveBeenCalledTimes(1)
      expect(navigate).not.toHaveBeenCalled()
      rerender(tree(false, <DirtyDocument confirm={confirm} />))
      expect(appNavigate('/settings')).toBe(true)
      expect(navigate).toHaveBeenCalledWith('/settings')
      expect(confirm).toHaveBeenCalledTimes(1)
      registerAppNavigate(null)
    })

    it('guards appNavigate in Electron too (the bridge installs it before the Electron check)', async () => {
      isElectron.mockReturnValue(true)
      const confirm = vi.fn().mockResolvedValue(true)
      const navigate = vi.fn()
      registerAppNavigate(navigate)
      render(tree(true, <DirtyDocument confirm={confirm} />))
      appNavigate('/todos')
      await settle()
      expect(confirm).toHaveBeenCalledTimes(1)
      expect(navigate).toHaveBeenCalledWith('/todos')
      registerAppNavigate(null)
    })
  })
})
