import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { makeLiveSpec } from '@/test/fixtures/live'
import { KeyLink } from '../components/KeyLink'

// Key link (ALY-259 BR-08, D-43): a button only when the key resolves in the snapshot, else plain text.

afterEach(cleanup)

const specs = [makeLiveSpec({ key: 'ALY-2' })]

describe('KeyLink', () => {
  it('renders a resolvable spec key as a link-styled button that opens its peek with itself as opener', async () => {
    const onOpen = vi.fn()
    render(<KeyLink value="ALY-2" specs={specs} onOpen={onOpen} className="text-ay-sm" />)
    const link = screen.getByRole('button', { name: 'ALY-2' })
    expect(link).toHaveAttribute('type', 'button')
    expect(link).toHaveClass('font-mono', 'font-bold', 'text-ay-a', 'bg-ay-as', 'underline', 'decoration-dotted', 'text-ay-sm')
    expect(link).toHaveClass('focus-visible:outline')
    await userEvent.setup().click(link)
    expect(onOpen).toHaveBeenCalledWith({ kind: 'spec', specKey: 'ALY-2' }, link)
  })

  it('opens a task target by keyboard', async () => {
    const onOpen = vi.fn()
    render(<KeyLink value="ALY-2.1" specs={specs} onOpen={onOpen} />)
    const link = screen.getByRole('button', { name: 'ALY-2.1' })
    link.focus()
    await userEvent.setup().keyboard('{Enter}')
    expect(onOpen).toHaveBeenCalledWith({ kind: 'task', specKey: 'ALY-2', taskKey: 'ALY-2.1' }, link)
  })

  it('shows a label on the button while the full key resolves the target and names it (ALY-284 AC-09)', async () => {
    const onOpen = vi.fn()
    render(<KeyLink value="ALY-2.1" label="2.1" specs={specs} onOpen={onOpen} />)
    const link = screen.getByRole('button', { name: 'ALY-2.1' })
    expect(link).toHaveTextContent(/^2\.1$/)
    expect(link).toHaveAttribute('aria-label', 'ALY-2.1')
    await userEvent.setup().click(link)
    expect(onOpen).toHaveBeenCalledWith({ kind: 'task', specKey: 'ALY-2', taskKey: 'ALY-2.1' }, link)
  })

  it('adds no aria-label without a label', () => {
    render(<KeyLink value="ALY-2" specs={specs} onOpen={() => {}} />)
    expect(screen.getByRole('button', { name: 'ALY-2' })).not.toHaveAttribute('aria-label')
  })

  it('ignores a label on the plain text branch', () => {
    const { container } = render(<KeyLink value="ALY-2.9" label="2.9" specs={specs} onOpen={() => {}} />)
    expect(container.textContent).toBe('ALY-2.9')
  })

  it.each(['ALY-9', 'ALY-2.9', 'aly-2'])('renders %s, not in the snapshot or not a key, as plain text', (value) => {
    const onOpen = vi.fn()
    render(<KeyLink value={value} specs={specs} onOpen={onOpen} className="text-ay-sm" />)
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByText(value)).toHaveClass('text-ay-sm')
    expect(screen.getByText(value)).not.toHaveClass('underline')
  })

  it('renders markup and invisible characters as inert, cleaned text', () => {
    const { container } = render(<KeyLink value={'<img src=x onerror=1>\u202E'} specs={specs} onOpen={() => {}} />)
    expect(container.querySelector('img, button')).toBeNull()
    expect(container.textContent).toBe('<img src=x onerror=1>')
  })
})

describe('KeyLink touch target (ALY-286.10)', () => {
  it('keeps the desktop class list unchanged: the 44 px size comes from the compact root through its data attribute', () => {
    render(<KeyLink value="ALY-2" specs={specs} onOpen={vi.fn()} className="text-ay-sm" />)
    const link = screen.getByRole('button', { name: 'ALY-2' })
    expect(link.className.startsWith('inline rounded-ay-4 bg-ay-as px-ay-4 font-mono font-bold text-ay-a underline decoration-dotted underline-offset-4 ')).toBe(true)
    expect(link.className.endsWith(' text-ay-sm')).toBe(true)
    expect(link).toHaveAttribute('data-key-link', 'spec')
    expect(link).not.toHaveClass('live-touch')
  })
})
