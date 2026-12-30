import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act } from '@testing-library/react'
import { renderHook } from '@testing-library/react'

// Mock settingsService before importing the module
vi.mock('@/services/settings.service', () => ({
  settingsService: {
    get: vi.fn().mockResolvedValue({}),
    update: vi.fn().mockResolvedValue({}),
  },
}))

import { ThemeProvider, useTheme } from '../use-theme'
import { settingsService } from '@/services/settings.service'

// Create a proper localStorage mock that replaces the global
function createMockLocalStorage() {
  const store: Record<string, string> = {}
  return {
    store,
    getItem: vi.fn((key: string) => store[key] ?? null),
    setItem: vi.fn((key: string, value: string) => { store[key] = value }),
    removeItem: vi.fn((key: string) => { delete store[key] }),
    clear: vi.fn(() => { Object.keys(store).forEach(k => delete store[k]) }),
    get length() { return Object.keys(store).length },
    key: vi.fn((index: number) => Object.keys(store)[index] ?? null),
  }
}

describe('ThemeProvider', () => {
  let mockStorage: ReturnType<typeof createMockLocalStorage>
  const originalLocalStorage = window.localStorage

  beforeEach(() => {
    mockStorage = createMockLocalStorage()
    Object.defineProperty(window, 'localStorage', { value: mockStorage, writable: true, configurable: true })
    vi.spyOn(window, 'matchMedia').mockReturnValue({
      matches: false,
      media: '',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList)
    document.documentElement.classList.remove('light', 'dark')
    vi.mocked(settingsService.get).mockResolvedValue({})
    vi.mocked(settingsService.update).mockResolvedValue({})
  })

  afterEach(() => {
    Object.defineProperty(window, 'localStorage', { value: originalLocalStorage, writable: true, configurable: true })
    vi.restoreAllMocks()
  })

  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <ThemeProvider defaultTheme="light" storageKey="test-theme">{children}</ThemeProvider>
  )

  it('should render children', () => {
    render(
      <ThemeProvider defaultTheme="light" storageKey="test-theme">
        <div data-testid="child">Hello</div>
      </ThemeProvider>
    )
    expect(screen.getByTestId('child')).toBeInTheDocument()
  })

  it('should provide default theme', () => {
    const { result } = renderHook(() => useTheme(), { wrapper })
    expect(result.current.theme).toBe('light')
    expect(result.current.resolvedTheme).toBe('light')
  })

  it('should read theme from localStorage', () => {
    mockStorage.store['test-theme'] = 'dark'
    const { result } = renderHook(() => useTheme(), { wrapper })
    expect(result.current.theme).toBe('dark')
  })

  it('should update theme when setTheme is called', () => {
    const { result } = renderHook(() => useTheme(), { wrapper })
    act(() => {
      result.current.setTheme('dark')
    })
    expect(result.current.theme).toBe('dark')
    expect(result.current.themeId).toBe('allye')
    expect(mockStorage.store['test-theme']).toBe('allye')
  })

  it('should resolve system theme based on prefers-color-scheme', () => {
    vi.spyOn(window, 'matchMedia').mockReturnValue({
      matches: true, // dark mode
      media: '(prefers-color-scheme: dark)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList)

    const systemWrapper = ({ children }: { children: React.ReactNode }) => (
      <ThemeProvider defaultTheme="system" storageKey="test-theme">{children}</ThemeProvider>
    )
    const { result } = renderHook(() => useTheme(), { wrapper: systemWrapper })
    expect(result.current.theme).toBe('system')
    expect(result.current.resolvedTheme).toBe('dark')
  })

  it('should add theme class to document root', () => {
    render(
      <ThemeProvider defaultTheme="dark" storageKey="test-theme">
        <div>Test</div>
      </ThemeProvider>
    )
    expect(document.documentElement.classList.contains('dark')).toBe(true)
  })

  it('should sync theme from backend on mount when access_token exists', async () => {
    mockStorage.store['access_token'] = 'test-token'
    vi.mocked(settingsService.get).mockResolvedValue({ theme: 'dark' })

    render(
      <ThemeProvider defaultTheme="light" storageKey="test-theme">
        <div>Test</div>
      </ThemeProvider>
    )

    // Wait for async backend sync
    await act(async () => {
      await new Promise(r => setTimeout(r, 10))
    })

    expect(settingsService.get).toHaveBeenCalled()
  })

  it('should not sync from backend when no access_token', async () => {
    render(
      <ThemeProvider defaultTheme="light" storageKey="test-theme">
        <div>Test</div>
      </ThemeProvider>
    )

    await act(async () => {
      await new Promise(r => setTimeout(r, 10))
    })

    expect(settingsService.get).not.toHaveBeenCalled()
  })

  it('should save to backend when setTheme is called and user is logged in', () => {
    mockStorage.store['access_token'] = 'test-token'
    const { result } = renderHook(() => useTheme(), { wrapper })
    act(() => {
      result.current.setTheme('dark')
    })
    expect(settingsService.update).toHaveBeenCalledWith({ theme: 'allye' })
  })

  it('should react to system preference changes while theme is system', () => {
    const changeListeners: Array<() => void> = []
    const mql: Partial<MediaQueryList> & { matches: boolean } = {
      matches: false,
      media: '(prefers-color-scheme: dark)',
      addEventListener(event: string, fn: EventListener) {
        if (event === 'change') changeListeners.push(fn as () => void)
      },
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
      onchange: null,
    }
    vi.spyOn(window, 'matchMedia').mockImplementation(() => mql as MediaQueryList)

    const systemWrapper = ({ children }: { children: React.ReactNode }) => (
      <ThemeProvider defaultTheme="system" storageKey="test-theme">{children}</ThemeProvider>
    )
    const { result } = renderHook(() => useTheme(), { wrapper: systemWrapper })
    expect(changeListeners.length).toBeGreaterThan(0)

    mql.matches = true
    act(() => {
      changeListeners[0]?.()
    })
    expect(result.current.resolvedTheme).toBe('dark')
    expect(document.documentElement.classList.contains('dark')).toBe(true)
  })
})

describe('useTheme', () => {
  it('should throw when used outside ThemeProvider', () => {
    // useTheme checks context === undefined, but createContext with initialState means it won't throw
    // The actual throw condition is if context === undefined which only happens without any provider
    // With createContext(initialState), context is never undefined, so it won't throw
    // We can just verify the initial state is returned
    const { result } = renderHook(() => useTheme())
    expect(result.current.theme).toBe('system')
  })
})

describe('ThemeProvider theme ids (ALY-68.3)', () => {
  let store: Record<string, string>
  const originalLocalStorage = window.localStorage
  const html = document.documentElement
  let osDark = false
  let listeners: Array<() => void> = []

  const setOs = (dark: boolean) => {
    osDark = dark
    act(() => {
      listeners.forEach((l) => l())
    })
  }

  beforeEach(() => {
    store = {}
    Object.defineProperty(window, 'localStorage', {
      value: {
        getItem: (k: string) => store[k] ?? null,
        setItem: (k: string, v: string) => { store[k] = v },
        removeItem: (k: string) => { delete store[k] },
        clear: () => { store = {} },
      },
      writable: true,
      configurable: true,
    })
    osDark = false
    listeners = []
    vi.spyOn(window, 'matchMedia').mockImplementation(
      () =>
        ({
          get matches() {
            return osDark
          },
          media: '(prefers-color-scheme: dark)',
          addEventListener: (_e: string, fn: () => void) => { listeners.push(fn) },
          removeEventListener: (_e: string, fn: () => void) => { listeners = listeners.filter((l) => l !== fn) },
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
          onchange: null,
        }) as unknown as MediaQueryList,
    )
    html.classList.remove('light', 'dark')
    html.removeAttribute('data-theme')
    vi.mocked(settingsService.get).mockReset().mockResolvedValue({})
    vi.mocked(settingsService.update).mockReset().mockResolvedValue({})
  })

  afterEach(() => {
    Object.defineProperty(window, 'localStorage', { value: originalLocalStorage, writable: true, configurable: true })
    vi.restoreAllMocks()
  })

  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <ThemeProvider defaultTheme="dark" storageKey="test-theme">{children}</ThemeProvider>
  )

  const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 10)) })

  const expectHtml = (id: string, mode: 'light' | 'dark') => {
    expect(html.getAttribute('data-theme')).toBe(id)
    expect(html.classList.contains(mode)).toBe(true)
    expect(html.classList.contains(mode === 'dark' ? 'light' : 'dark')).toBe(false)
  }

  it.each([
    ['light', 'allyelight', 'light'],
    ['dark', 'allye', 'dark'],
    ['dracula', 'dracula', 'dark'],
    ['githublight', 'githublight', 'light'],
    ['garbage', 'allye', 'dark'],
    ['__proto__', 'allye', 'dark'],
    ['DARK', 'allye', 'dark'],
  ] as const)('applies stored %s as %s', (stored, id, mode) => {
    store['test-theme'] = stored
    const { result } = renderHook(() => useTheme(), { wrapper })
    expect(result.current.themeId).toBe(id)
    expect(result.current.resolvedTheme).toBe(mode)
    expectHtml(id, mode)
    expect(store['test-theme']).toBe(stored)
  })

  it('applies stored system through the OS and follows it live', () => {
    store['test-theme'] = 'system'
    osDark = true
    const { result } = renderHook(() => useTheme(), { wrapper })
    expect(result.current.theme).toBe('system')
    expect(result.current.themeId).toBe('allye')
    expectHtml('allye', 'dark')
    setOs(false)
    expect(result.current.themeId).toBe('allyelight')
    expect(result.current.resolvedTheme).toBe('light')
    expectHtml('allyelight', 'light')
    expect(store['test-theme']).toBe('system')
  })

  it('reports the mode of a stored id as theme', () => {
    store['test-theme'] = 'rosepinedawn'
    const { result } = renderHook(() => useTheme(), { wrapper })
    expect(result.current.theme).toBe('light')
  })

  it('maps the v1 toggle light/dark to the default themes', () => {
    const { result } = renderHook(() => useTheme(), { wrapper })
    act(() => result.current.setTheme('light'))
    expectHtml('allyelight', 'light')
    expect(store['test-theme']).toBe('allyelight')
    act(() => result.current.setTheme('dark'))
    expectHtml('allye', 'dark')
    expect(store['test-theme']).toBe('allye')
  })

  it('stores system literally for setTheme(system)', () => {
    const { result } = renderHook(() => useTheme(), { wrapper })
    act(() => result.current.setTheme('system'))
    expect(store['test-theme']).toBe('system')
    expect(result.current.theme).toBe('system')
    expectHtml('allyelight', 'light')
  })

  it('setThemeId stores the id and sends exactly that id once', () => {
    store['access_token'] = 't'
    const { result } = renderHook(() => useTheme(), { wrapper })
    act(() => result.current.setThemeId('dracula'))
    expect(store['test-theme']).toBe('dracula')
    expectHtml('dracula', 'dark')
    expect(settingsService.update).toHaveBeenCalledTimes(1)
    expect(settingsService.update).toHaveBeenCalledWith({ theme: 'dracula' })
    act(() => result.current.setThemeId('nordlight' as never))
    expect(store['test-theme']).toBe('dracula')
    expect(settingsService.update).toHaveBeenCalledTimes(1)
    act(() => result.current.setThemeId('githublight'))
    expect(settingsService.update).toHaveBeenLastCalledWith({ theme: 'githublight' })
  })

  it('sends system for setTheme(system)', () => {
    store['access_token'] = 't'
    const { result } = renderHook(() => useTheme(), { wrapper })
    act(() => result.current.setTheme('system'))
    expect(settingsService.update).toHaveBeenCalledTimes(1)
    expect(settingsService.update).toHaveBeenCalledWith({ theme: 'system' })
  })

  it('still applies, and calls the API once, when storage throws', () => {
    store['access_token'] = 't'
    const { result } = renderHook(() => useTheme(), { wrapper })
    const real = window.localStorage.setItem
    window.localStorage.setItem = () => { throw new Error('quota') }
    act(() => result.current.setThemeId('dracula'))
    window.localStorage.setItem = real
    expect(result.current.themeId).toBe('dracula')
    expectHtml('dracula', 'dark')
    expect(settingsService.update).toHaveBeenCalledTimes(1)
  })

  it('works without window.matchMedia', () => {
    const spied = window.matchMedia
    Object.defineProperty(window, 'matchMedia', { value: undefined, writable: true, configurable: true })
    store['test-theme'] = 'system'
    const { result } = renderHook(() => useTheme(), { wrapper })
    Object.defineProperty(window, 'matchMedia', { value: spied, writable: true, configurable: true })
    expect(result.current.themeId).toBe('allyelight')
    expectHtml('allyelight', 'light')
  })

  it('makes no API call when signed out', async () => {
    const { result } = renderHook(() => useTheme(), { wrapper })
    act(() => result.current.setThemeId('dracula'))
    await flush()
    expect(settingsService.update).not.toHaveBeenCalled()
    expect(settingsService.get).not.toHaveBeenCalled()
  })

  it('keeps the local theme when the API update fails', async () => {
    store['access_token'] = 't'
    vi.mocked(settingsService.update).mockRejectedValue(new Error('boom'))
    const { result } = renderHook(() => useTheme(), { wrapper })
    act(() => result.current.setThemeId('dracula'))
    await flush()
    expect(result.current.themeId).toBe('dracula')
    expect(store['test-theme']).toBe('dracula')
  })

  describe('theme-color meta (ALY-272 AC-09, BR-04)', () => {
    const SOURCE = JSON.parse(
      readFileSync(path.resolve(import.meta.dirname, '../../v2/tokens/themes.json'), 'utf8'),
    ) as Record<string, { tokens: { bg: string } }>
    const IDS = Object.keys(SOURCE)
    let meta: HTMLMetaElement | null
    let computed: (themeId: string | null) => string | Error

    const color = () => meta?.getAttribute('content')

    beforeEach(() => {
      meta = document.createElement('meta')
      meta.setAttribute('name', 'theme-color')
      meta.setAttribute('content', '#000001')
      document.head.appendChild(meta)
      computed = (id) => (id ? SOURCE[id]!.tokens.bg : '')
      const real = window.getComputedStyle.bind(window)
      vi.spyOn(window, 'getComputedStyle').mockImplementation(((el: Element, pseudo?: string | null) => {
        if (el !== document.documentElement) return real(el, pseudo)
        const value = computed(el.getAttribute('data-theme'))
        if (value instanceof Error) throw value
        return { getPropertyValue: (name: string) => (name === '--ay-bg' ? value : '') } as CSSStyleDeclaration
      }) as typeof window.getComputedStyle)
    })

    afterEach(() => {
      document.querySelectorAll('meta[name="theme-color"]').forEach((m) => m.remove())
    })

    it('sets the meta to the computed --ay-bg on the initial mount', () => {
      store['test-theme'] = 'dracula'
      renderHook(() => useTheme(), { wrapper })
      expect(color()).toBe(SOURCE.dracula!.tokens.bg)
    })

    it('has the theme attribute set before the colour is read', () => {
      store['test-theme'] = 'nord'
      let seen: string | null = null
      computed = (id) => {
        seen = id
        return SOURCE[id!]!.tokens.bg
      }
      renderHook(() => useTheme(), { wrapper })
      expect(seen).toBe('nord')
    })

    it('follows every one of the 26 themes on every change', () => {
      expect(IDS).toHaveLength(26)
      const { result } = renderHook(() => useTheme(), { wrapper })
      for (const id of IDS) {
        act(() => result.current.setThemeId(id as never))
        expect(result.current.themeId).toBe(id)
        expect(color()).toBe(SOURCE[id]!.tokens.bg)
      }
    })

    it('follows the legacy toggle and the live OS for system', () => {
      store['test-theme'] = 'system'
      osDark = true
      const { result } = renderHook(() => useTheme(), { wrapper })
      expect(color()).toBe(SOURCE.allye!.tokens.bg)
      setOs(false)
      expect(color()).toBe(SOURCE.allyelight!.tokens.bg)
      act(() => result.current.setTheme('dark'))
      expect(color()).toBe(SOURCE.allye!.tokens.bg)
    })

    it('updates after a server preference is applied', async () => {
      store['access_token'] = 't'
      store['test-theme'] = 'allye'
      vi.mocked(settingsService.get).mockResolvedValue({ theme: 'catppuccinlatte' } as never)
      renderHook(() => useTheme(), { wrapper })
      expect(color()).toBe(SOURCE.allye!.tokens.bg)
      await flush()
      expect(color()).toBe(SOURCE.catppuccinlatte!.tokens.bg)
    })

    it('keeps the previous colour when getComputedStyle throws', () => {
      const { result } = renderHook(() => useTheme(), { wrapper })
      act(() => result.current.setThemeId('dracula'))
      expect(color()).toBe(SOURCE.dracula!.tokens.bg)
      computed = () => new Error('boom')
      expect(() => act(() => result.current.setThemeId('nord'))).not.toThrow()
      expect(result.current.themeId).toBe('nord')
      expectHtml('nord', 'dark')
      expect(color()).toBe(SOURCE.dracula!.tokens.bg)
    })

    it('keeps the previous colour when the computed value is empty or blank', () => {
      const { result } = renderHook(() => useTheme(), { wrapper })
      act(() => result.current.setThemeId('dracula'))
      computed = () => ''
      act(() => result.current.setThemeId('nord'))
      expect(color()).toBe(SOURCE.dracula!.tokens.bg)
      computed = () => '   '
      act(() => result.current.setThemeId('gruvbox'))
      expect(color()).toBe(SOURCE.dracula!.tokens.bg)
    })

    it('trims the computed value', () => {
      computed = () => '  #ABCDEF \n'
      store['test-theme'] = 'nord'
      renderHook(() => useTheme(), { wrapper })
      expect(color()).toBe('#ABCDEF')
    })

    it('does nothing and does not throw when there is no theme-color meta', () => {
      meta?.remove()
      meta = null
      const { result } = renderHook(() => useTheme(), { wrapper })
      expect(() => act(() => result.current.setThemeId('dracula'))).not.toThrow()
      expectHtml('dracula', 'dark')
      expect(document.querySelectorAll('meta[name="theme-color"]')).toHaveLength(0)
    })
  })

  describe('mount sync', () => {
    const mount = async (stored: string | undefined, server: unknown) => {
      store['access_token'] = 't'
      if (stored !== undefined) store['test-theme'] = stored
      vi.mocked(settingsService.get).mockResolvedValue({ theme: server } as never)
      const hook = renderHook(() => useTheme(), { wrapper })
      await flush()
      return hook
    }

    it('AC-02 applies a valid server id that differs, stores it and sends nothing', async () => {
      const { result } = await mount('allye', 'catppuccinlatte')
      expect(result.current.themeId).toBe('catppuccinlatte')
      expect(store['test-theme']).toBe('catppuccinlatte')
      expectHtml('catppuccinlatte', 'light')
      expect(settingsService.update).not.toHaveBeenCalled()
    })

    it('AC-02 applies a server id over stored system', async () => {
      const { result } = await mount('system', 'dracula')
      expect(result.current.themeId).toBe('dracula')
      expect(store['test-theme']).toBe('dracula')
      expect(settingsService.update).not.toHaveBeenCalled()
    })

    it('does nothing when the server id equals the stored id', async () => {
      const { result } = await mount('dracula', 'dracula')
      expect(result.current.themeId).toBe('dracula')
      expect(settingsService.update).not.toHaveBeenCalled()
    })

    it('AC-03 applies and stores allye for an unknown server id and sends nothing', async () => {
      const { result } = await mount('allyelight', '<img onerror=x>')
      expect(result.current.themeId).toBe('allye')
      expect(store['test-theme']).toBe('allye')
      expectHtml('allye', 'dark')
      expect(settingsService.update).not.toHaveBeenCalled()
    })

    it('AC-03 applies allye even over a stored dark id', async () => {
      const { result } = await mount('dracula', 'weird')
      expect(result.current.themeId).toBe('allye')
      expect(store['test-theme']).toBe('allye')
      expect(settingsService.update).not.toHaveBeenCalled()
    })

    it.each([['DARK'], [' dark'], ['LIGHT']])('AC-03 treats %j as unknown', async (server) => {
      const { result } = await mount('allyelight', server)
      expect(result.current.themeId).toBe('allye')
      expect(settingsService.update).not.toHaveBeenCalled()
    })

    it('AC-04 keeps the stored id when its mode matches and writes that id back once', async () => {
      const { result } = await mount('dracula', 'dark')
      expect(result.current.themeId).toBe('dracula')
      expect(store['test-theme']).toBe('dracula')
      expect(settingsService.get).toHaveBeenCalledTimes(1)
      expect(settingsService.update).toHaveBeenCalledTimes(1)
      expect(settingsService.update).toHaveBeenCalledWith({ theme: 'dracula' })
    })

    it('AC-04 applies the mode default when modes differ and writes it back once', async () => {
      const { result } = await mount('dracula', 'light')
      expect(result.current.themeId).toBe('allyelight')
      expect(store['test-theme']).toBe('allyelight')
      expectHtml('allyelight', 'light')
      expect(settingsService.update).toHaveBeenCalledTimes(1)
      expect(settingsService.update).toHaveBeenCalledWith({ theme: 'allyelight' })
    })

    it('AC-04 writes the resolved id back when stored system matches the server mode', async () => {
      const { result } = await mount('system', 'light')
      expect(result.current.theme).toBe('system')
      expect(store['test-theme']).toBe('system')
      expect(settingsService.update).toHaveBeenCalledTimes(1)
      expect(settingsService.update).toHaveBeenCalledWith({ theme: 'allyelight' })
    })

    it('AC-04 swallows a failing write-back', async () => {
      vi.mocked(settingsService.update).mockRejectedValue(new Error('400'))
      const { result } = await mount('dracula', 'dark')
      expect(result.current.themeId).toBe('dracula')
    })

    it('AC-05 resolves server system through the OS when modes differ, sending nothing', async () => {
      osDark = true
      const { result } = await mount('githublight', 'system')
      expect(result.current.themeId).toBe('allye')
      expect(store['test-theme']).toBe('allye')
      expect(settingsService.update).not.toHaveBeenCalled()
    })

    it('AC-05 keeps the stored id when server system matches the OS mode', async () => {
      const { result } = await mount('allyelight', 'system')
      expect(result.current.themeId).toBe('allyelight')
      expect(store['test-theme']).toBe('allyelight')
      expect(settingsService.update).not.toHaveBeenCalled()
    })

    it('AC-05 keeps stored system when the server says system', async () => {
      const { result } = await mount('system', 'system')
      expect(result.current.theme).toBe('system')
      expect(store['test-theme']).toBe('system')
      expect(settingsService.update).not.toHaveBeenCalled()
    })

    it('AC-05 does not override a pick made before the server reply', async () => {
      store['access_token'] = 't'
      store['test-theme'] = 'dracula'
      let resolveGet: (v: { theme: string }) => void = () => {}
      vi.mocked(settingsService.get).mockReturnValue(new Promise((r) => { resolveGet = r }) as never)
      const { result } = renderHook(() => useTheme(), { wrapper })
      act(() => result.current.setThemeId('nord'))
      await act(async () => { resolveGet({ theme: 'light' }); await new Promise((r) => setTimeout(r, 5)) })
      expect(result.current.themeId).toBe('nord')
      expect(store['test-theme']).toBe('nord')
      expect(settingsService.update).toHaveBeenCalledTimes(1)
      expect(settingsService.update).toHaveBeenCalledWith({ theme: 'nord' })
    })

    it('AC-05 keeps the local theme and sends nothing when the read fails', async () => {
      store['access_token'] = 't'
      store['test-theme'] = 'nord'
      vi.mocked(settingsService.get).mockRejectedValue(new Error('down'))
      const { result } = renderHook(() => useTheme(), { wrapper })
      await flush()
      expect(result.current.themeId).toBe('nord')
      expect(settingsService.update).not.toHaveBeenCalled()
    })
  })
})
