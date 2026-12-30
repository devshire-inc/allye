import { act, render } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLeaveGuard } from '@v2/patterns/document/use-leave-guard'
import { DeepLinkForwarder } from '../DeepLinkForwarder'

// allye:// links over a Document with unsaved text (ALY-292.1; AC-01, AC-02, D-02). The base behavior is in
// deep-link-forwarder.test.tsx.
vi.mock('@/services/logger.service', () => ({ Logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
const isElectron = vi.hoisted(() => vi.fn())
vi.mock('@/lib/desktop', () => ({ isElectron }))

let location = ''
function Probe() {
  const l = useLocation()
  location = `${l.pathname}${l.search}`
  return null
}

function DirtyDocument({ confirm, onDiscard }: { confirm: () => Promise<boolean>; onDiscard?: () => void }) {
  useLeaveGuard(true, { confirm, onDiscard })
  return null
}

describe('DeepLinkForwarder leave guard', () => {
  let handler: (url: string) => void

  beforeEach(() => {
    location = ''
    isElectron.mockReturnValue(true)
    ;(window as unknown as { electronAPI: unknown }).electronAPI = {
      onDeepLink: (cb: (url: string) => void) => {
        handler = cb
        return () => undefined
      },
    }
  })
  afterEach(() => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI
  })

  const mount = (confirm: () => Promise<boolean>, onDiscard?: () => void) =>
    render(
      <MemoryRouter initialEntries={['/']}>
        <DeepLinkForwarder />
        <DirtyDocument confirm={confirm} onDiscard={onDiscard} />
        <Probe />
      </MemoryRouter>,
    )
  const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 10))))

  it('asks over a dirty Document and stays on cancel', async () => {
    const confirm = vi.fn().mockResolvedValue(false)
    const onDiscard = vi.fn()
    mount(confirm, onDiscard)
    act(() => handler('allye://todos'))
    await settle()
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(location).toBe('/')
    expect(onDiscard).not.toHaveBeenCalled()
  })

  it('discards and navigates on confirm', async () => {
    const confirm = vi.fn().mockResolvedValue(true)
    const onDiscard = vi.fn()
    mount(confirm, onDiscard)
    act(() => handler('allye://todos'))
    await settle()
    expect(onDiscard).toHaveBeenCalledTimes(1)
    expect(location).toBe('/todos')
  })

  it('a dropped link never asks', async () => {
    const confirm = vi.fn().mockResolvedValue(true)
    mount(confirm)
    act(() => handler('allye://nope'))
    await settle()
    expect(confirm).not.toHaveBeenCalled()
    expect(location).toBe('/')
  })
})
