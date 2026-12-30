import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

// ALY-273.5 (AC-18, D-10): when the AppShell chunk import rejects, VersionedLayout renders the chunk error state.

afterEach(() => {
  vi.resetModules()
  vi.doUnmock('@v2/shell/AppShell')
  vi.restoreAllMocks()
})

describe('VersionedLayout', () => {
  it('renders the chunk error state with Reload when the AppShell import rejects', async () => {
    vi.resetModules()
    vi.doMock('@v2/shell/AppShell', () => {
      throw new Error('Failed to fetch dynamically imported module: /hq/assets/AppShell-abc.js')
    })
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { VersionedLayout } = await import('@v2/switch/VersionedLayout')
    const { container } = render(<VersionedLayout />)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('This screen could not be loaded.')
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument()
    expect(container).not.toBeEmptyDOMElement()
    expect(error).toHaveBeenCalledTimes(1)
  })

  it('renders the shell when the import resolves', async () => {
    vi.resetModules()
    vi.doMock('@v2/shell/AppShell', () => ({ AppShell: () => <div data-testid="shell" /> }))
    const { VersionedLayout } = await import('@v2/switch/VersionedLayout')
    render(<VersionedLayout />)
    expect(await screen.findByTestId('shell')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
