import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { UPDATE_STALL_MS } from '../hooks/use-app-updater'
import { UpdaterFlow } from '../UpdaterFlow'

type Info = { version: string; releaseDate: string }
function mockApi() {
  const h: { avail?: (i: Info) => void; prog?: (p: unknown) => void; done?: () => void } = {}
  const api = {
    onUpdateAvailable: vi.fn((c) => ((h.avail = c), vi.fn())),
    onUpdateProgress: vi.fn((c) => ((h.prog = c), vi.fn())),
    onUpdateDownloaded: vi.fn((c) => ((h.done = c), vi.fn())),
    downloadUpdate: vi.fn(),
    installUpdate: vi.fn(),
  }
  window.electronAPI = api as never
  return { api, h }
}
const info = { version: '2.0.0', releaseDate: '2026-10-01' }

afterEach(() => {
  delete window.electronAPI
})

describe('UpdaterFlow', () => {
  it('renders nothing outside Electron', () => {
    const { container } = render(<UpdaterFlow />)
    expect(container).toBeEmptyDOMElement()
  })

  it('renders nothing while idle', () => {
    mockApi()
    const { container } = render(<UpdaterFlow />)
    expect(container).toBeEmptyDOMElement()
  })

  it('asks for consent and downloads only after the click', async () => {
    const { api, h } = mockApi()
    const user = userEvent.setup()
    render(<UpdaterFlow />)
    act(() => h.avail!(info))
    expect(screen.getByText('Update available')).toBeInTheDocument()
    expect(api.downloadUpdate).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Download' }))
    expect(api.downloadUpdate).toHaveBeenCalledTimes(1)
  })

  it('Later hides the card for the session without downloading', async () => {
    const { api, h } = mockApi()
    const user = userEvent.setup()
    render(<UpdaterFlow />)
    act(() => h.avail!(info))
    await user.click(screen.getByRole('button', { name: 'Later' }))
    expect(screen.queryByTestId('v2-updater')).toBeNull()
    expect(api.downloadUpdate).not.toHaveBeenCalled()
  })

  it('shows progress, then installs only after the click', async () => {
    const { api, h } = mockApi()
    const user = userEvent.setup()
    render(<UpdaterFlow />)
    act(() => h.avail!(info))
    await user.click(screen.getByRole('button', { name: 'Download' }))
    act(() => h.prog!({ percent: 42.4, bytesPerSecond: 1, transferred: 1, total: 2 }))
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '42')
    act(() => h.done!())
    expect(api.installUpdate).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Install & restart' }))
    expect(api.installUpdate).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Restarting to update')).toBeInTheDocument()
  })

  it('shows an error with retry that downloads again on click', async () => {
    const { api, h } = mockApi()
    api.downloadUpdate.mockImplementationOnce(() => {
      throw new Error('boom secret detail')
    })
    const user = userEvent.setup()
    render(<UpdaterFlow />)
    act(() => h.avail!(info))
    await user.click(screen.getByRole('button', { name: 'Download' }))
    expect(screen.getByText('Update failed')).toBeInTheDocument()
    expect(screen.queryByText(/boom secret detail/)).toBeNull()
    await user.click(screen.getByRole('button', { name: /retry/i }))
    expect(api.downloadUpdate).toHaveBeenCalledTimes(2)
  })

  it('renders the error and Retry when the download stalls', () => {
    vi.useFakeTimers()
    try {
      const { api, h } = mockApi()
      render(<UpdaterFlow />)
      act(() => h.avail!(info))
      act(() => screen.getByRole('button', { name: 'Download' }).click())
      act(() => vi.advanceTimersByTime(UPDATE_STALL_MS))
      expect(screen.getByText('Update failed')).toBeInTheDocument()
      act(() => screen.getByRole('button', { name: /retry/i }).click())
      expect(api.downloadUpdate).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })
})
