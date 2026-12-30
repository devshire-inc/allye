import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { kbStrings } from '@/lib/kb-strings'
import { KbHomeLoading } from '../KbHome'

// ALY-179 (BR-06, AC-06): the KB home paints a skeleton at once, never a bare "Loading..." line.
afterEach(cleanup)

describe('KB home loading', () => {
  it('renders the shaped skeleton (search entry and four space cards) with no loading text', () => {
    const { container } = render(<KbHomeLoading />)
    const status = screen.getByRole('status', { name: kbStrings.shell.loading })
    expect(status).toBeInTheDocument()
    expect(status.textContent).toBe('')
    expect(container.querySelectorAll('[aria-hidden="true"]').length).toBeGreaterThanOrEqual(6)
  })
})
