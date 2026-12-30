import { fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ROUTE_IDS } from '@v2/switch/route-ids'
import { registerV2Screen, v2RegistryInternals } from '@v2/switch/registry'
import { UI_ROUTE_OVERRIDES_KEY, UI_VERSION_KEY } from '@v2/switch/store'
import { UiRoute } from '@v2/switch/UiRoute'

import { AuthField } from '../AuthField'
import { AuthScreen } from '../AuthScreen'
import { CodeInput } from '../CodeInput'

const ORIGINAL_TOP = Object.getOwnPropertyDescriptor(window, 'top') as PropertyDescriptor

function frame(top: unknown) {
  Object.defineProperty(window, 'top', { configurable: true, get: () => top })
}
function throwingTop() {
  Object.defineProperty(window, 'top', {
    configurable: true,
    get() {
      throw new DOMException('cross-origin', 'SecurityError')
    },
  })
}

describe('AuthScreen', () => {
  afterEach(() => {
    Object.defineProperty(window, 'top', ORIGINAL_TOP)
    delete (window as { electronAPI?: unknown }).electronAPI
    window.localStorage.clear()
    v2RegistryInternals.reset()
    vi.restoreAllMocks()
  })

  it('renders children inside the auth frame with logo lockup and mark', () => {
    const { container } = render(
      <AuthScreen title="Sign in" subtitle="Welcome back" footer={<span>footer copy</span>}>
        <p>body</p>
      </AuthScreen>,
    )
    expect(screen.getByRole('heading', { level: 1, name: 'Sign in' })).toBeInTheDocument()
    expect(screen.getByText('Welcome back')).toBeInTheDocument()
    expect(screen.getByText('body')).toBeInTheDocument()
    expect(screen.getByText('footer copy')).toBeInTheDocument()
    const lockup = container.querySelector('[data-variant="lockup"]') as HTMLElement
    const mark = container.querySelector('[data-variant="mark"]') as HTMLElement
    expect(lockup).not.toBeNull()
    expect(mark).not.toBeNull()
    // Lockup lives in the md-and-up panel, the mark in the below-md strip.
    expect(lockup.closest('aside')?.className).toMatch(/\bhidden\b.*\bmd:flex\b/)
    expect(mark.closest('[data-part="brand-strip"]')?.className).toMatch(/\bmd:hidden\b/)
  })

  it('treats a throwing window top as framed', () => {
    throwingTop()
    render(
      <AuthScreen title="Sign in">
        <p>body</p>
      </AuthScreen>,
    )
    expect(screen.getByText('Open in a new tab')).toBeInTheDocument()
    expect(screen.queryByText('body')).toBeNull()
  })

  it('renders only the open in a new tab notice and reads no storage when framed', () => {
    frame({})
    const getItem = vi.spyOn(Storage.prototype, 'getItem')
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const child = vi.fn(() => <p>body</p>)
    const Child = child
    render(
      <AuthScreen title="Sign in">
        <Child />
      </AuthScreen>,
    )
    expect(screen.getByText('Open in a new tab')).toBeInTheDocument()
    expect(child).not.toHaveBeenCalled()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(getItem).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('wires label and error to the field with aria attributes', () => {
    render(<AuthField id="pw" type="password" label="Password" error="Too short" hint="8 characters" />)
    const input = screen.getByLabelText('Password')
    expect(input).toHaveAttribute('aria-invalid', 'true')
    const described = input.getAttribute('aria-describedby') ?? ''
    expect(described).toContain('pw-error')
    expect(document.getElementById('pw-error')).toHaveTextContent('Too short')
    expect(input).toHaveAttribute('type', 'password')
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }))
    expect(input).toHaveAttribute('type', 'text')
    expect(screen.getByRole('button', { name: 'Hide password' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('calls onComplete when the sixth digit is entered', () => {
    const onComplete = vi.fn()
    function Harness() {
      const [value, setValue] = useState('')
      return (
        <>
          <CodeInput id="code" value={value} onChange={setValue} onComplete={onComplete} />
          <button onClick={() => setValue('')}>reset</button>
        </>
      )
    }
    render(<Harness />)
    const input = screen.getByLabelText('6-digit code') as HTMLInputElement
    fireEvent.change(input, { target: { value: '12a34' } })
    expect(input.value).toBe('1234')
    expect(onComplete).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: '123456789' } })
    expect(input.value).toBe('123456')
    expect(onComplete).toHaveBeenCalledTimes(1)
    expect(onComplete).toHaveBeenCalledWith('123456')
    fireEvent.click(screen.getByText('reset'))
    expect(input.value).toBe('')
  })

  describe('Electron and stored UI version', () => {
    beforeEach(() => window.localStorage.clear())

    it('renders the title bar inside the Electron auth frame', () => {
      window.electronAPI = {
        isMaximized: vi.fn().mockResolvedValue(false),
        onMaximizedChange: vi.fn(() => vi.fn()),
        minimize: vi.fn(),
        maximize: vi.fn(),
        close: vi.fn(),
        platform: 'linux',
      } as never
      render(
        <AuthScreen title="Sign in">
          <p>body</p>
        </AuthScreen>,
      )
      const bar = screen.getByTestId('v2-titlebar')
      expect(bar).toBeInTheDocument()
      expect(bar.parentElement).toContainElement(screen.getByText('body'))
    })

    it('renders the v2 screen whatever the stale retired UI version keys hold (ALY-78)', () => {
      v2RegistryInternals.setAreaModules({
        '../screens/test/routes.ts': { v2Registrations: () => registerV2Screen(ROUTE_IDS.login, () => <AuthScreen title="v2 sign in" />) },
      })
      window.localStorage.setItem(UI_VERSION_KEY, 'v1')
      window.localStorage.setItem(UI_ROUTE_OVERRIDES_KEY, JSON.stringify({ login: 'v1' }))
      render(
        <MemoryRouter>
          <UiRoute id={ROUTE_IDS.login} />
        </MemoryRouter>,
      )
      expect(screen.getByRole('heading', { name: 'v2 sign in' })).toBeInTheDocument()
      expect(screen.queryByRole('alert')).toBeNull()
    })
  })
})
