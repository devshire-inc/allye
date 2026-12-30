import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { KbBulkBar, type KbBulkBarProps } from '../KbBulkBar'
import { paneStrings } from '../pane-strings'

const t = paneStrings.bulk

function setup(props: Partial<KbBulkBarProps> = {}) {
  const onClear = vi.fn()
  render(<KbBulkBar count={3} onClear={onClear} {...props} />)
  return { onClear }
}
const names = () => screen.getAllByRole('button').map((b) => b.textContent)

describe('KbBulkBar (AC-05, BR-04)', () => {
  it('renders nothing without a selection', () => {
    setup({ count: 0, onMove: vi.fn() })
    expect(screen.queryByRole('toolbar')).not.toBeInTheDocument()
  })

  it('shows the count as text, not as a second live region', () => {
    setup({ onMove: vi.fn() })
    expect(screen.getByRole('toolbar', { name: t.barLabel })).toHaveTextContent(t.count(3))
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(t.count(1)).toBe('1 selected')
  })

  it('draws a button only for each handler it is given (permitted actions only)', () => {
    setup({ onMove: vi.fn() })
    expect(names()).toEqual([t.move, t.clear])
  })

  it('draws Move, Copy and Trash together when all are permitted', () => {
    setup({ onMove: vi.fn(), onCopy: vi.fn(), onTrash: vi.fn() })
    expect(names()).toEqual([t.move, t.copy, t.trash, t.clear])
  })

  it('offers Copy only, or Trash only, when that is all the capability set permits', () => {
    setup({ onCopy: vi.fn() })
    expect(names()).toEqual([t.copy, t.clear])
  })

  it('runs the matching handler and clears', async () => {
    const onMove = vi.fn()
    const onTrash = vi.fn()
    const { onClear } = setup({ onMove, onTrash })
    await userEvent.click(screen.getByRole('button', { name: t.move }))
    await userEvent.click(screen.getByRole('button', { name: t.trash }))
    await userEvent.click(screen.getByRole('button', { name: t.clear }))
    expect(onMove).toHaveBeenCalledTimes(1)
    expect(onTrash).toHaveBeenCalledTimes(1)
    expect(onClear).toHaveBeenCalledTimes(1)
  })

  it('waits for a running bulk action', () => {
    setup({ onMove: vi.fn(), busy: true })
    expect(screen.getByRole('button', { name: t.move })).toBeDisabled()
  })
})
