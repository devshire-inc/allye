import { act, render } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DeepLinkForwarder } from '../DeepLinkForwarder'

const warn = vi.hoisted(() => vi.fn())
vi.mock('@/services/logger.service', () => ({ Logger: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
const isElectron = vi.hoisted(() => vi.fn())
vi.mock('@/lib/desktop', () => ({ isElectron }))

let location = ''
function Probe() {
  const l = useLocation()
  location = `${l.pathname}${l.search}`
  return null
}

describe('DeepLinkForwarder', () => {
  let handler: (url: string) => void
  const unlisten = vi.fn()
  const onDeepLink = vi.fn((cb: (url: string) => void) => {
    handler = cb
    return unlisten
  })

  beforeEach(() => {
    warn.mockClear()
    unlisten.mockClear()
    onDeepLink.mockClear()
    isElectron.mockReturnValue(true)
    ;(window as unknown as { electronAPI: unknown }).electronAPI = { onDeepLink }
  })
  afterEach(() => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI
  })

  const mount = () =>
    render(
      <MemoryRouter initialEntries={['/']}>
        <DeepLinkForwarder />
        <Probe />
      </MemoryRouter>,
    )

  it('navigates on an allowed link, registers once and unlistens on unmount', () => {
    const { unmount } = mount()
    expect(onDeepLink).toHaveBeenCalledTimes(1)
    act(() => handler('allye://projects/ALY?x=1'))
    expect(location).toBe('/projects/ALY?x=1')
    act(() => handler('allye://todos'))
    expect(location).toBe('/todos')
    expect(onDeepLink).toHaveBeenCalledTimes(1)
    expect(warn).not.toHaveBeenCalled()
    unmount()
    expect(unlisten).toHaveBeenCalledTimes(1)
  })

  it('drops a token link with one warning that carries no token value', () => {
    mount()
    act(() => handler('allye://auth/callback#access_token=SECRET123'))
    expect(location).toBe('/')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(warn.mock.calls)).not.toContain('SECRET123')
  })

  it('drops an unknown path and never goes to /login', () => {
    mount()
    act(() => handler('allye://nope'))
    act(() => handler('javascript:alert(1)'))
    expect(location).toBe('/')
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('is a no-op outside Electron', () => {
    isElectron.mockReturnValue(false)
    mount()
    expect(onDeepLink).not.toHaveBeenCalled()
  })
})
