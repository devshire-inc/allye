import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeDraftMirror, resetLocalDraftsForTests } from '@/lib/local-drafts'
import { ChunkErrorState } from '@v2/switch/ChunkErrorState'

afterEach(() => {
  vi.unstubAllGlobals()
  resetLocalDraftsForTests()
})

describe('ChunkErrorState', () => {
  it('shows an English error message with a single Reload action', () => {
    render(<ChunkErrorState />)
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('This screen could not be loaded.')
    expect(screen.getAllByRole('button')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Reload' })).toHaveAttribute('type', 'button')
  })

  it('reloads the page when Reload is clicked', async () => {
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    render(<ChunkErrorState />)
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }))
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1))
  })

  it('runs the registered flushers before the reload (ALY-273.5, BR-03)', async () => {
    const order: string[] = []
    const reload = vi.fn(() => order.push('reload'))
    vi.stubGlobal('location', { ...window.location, reload })
    makeDraftMirror({ tenant: 't1', user: 'u1', team: 'tm1', entity: 'spec-1', field: 'content', kind: 'spec' }).registerFlush(
      async () => {
        await Promise.resolve()
        order.push('flush')
      },
    )
    render(<ChunkErrorState />)
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }))
    await waitFor(() => expect(order).toEqual(['flush', 'reload']))
  })
})
