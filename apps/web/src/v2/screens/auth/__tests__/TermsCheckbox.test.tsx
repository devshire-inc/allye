import { useState } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { TermsCheckbox } from '../TermsCheckbox'

function Harness({ disabled, error }: { disabled?: boolean; error?: string | null }) {
  const [checked, setChecked] = useState(false)
  return <TermsCheckbox checked={checked} onCheckedChange={setChecked} disabled={disabled} error={error} />
}

describe('TermsCheckbox', () => {
  it('is unticked by default and named by the label', () => {
    render(<Harness />)
    const box = screen.getByRole('checkbox', { name: /I accept the Terms of Use and the Privacy Policy/ })
    expect(box).toHaveAttribute('aria-checked', 'false')
  })

  it('links open in a new tab safely', () => {
    vi.stubEnv('VITE_LANDING_URL', 'https://landing.example.test')
    render(<Harness />)
    for (const [name, path] of [
      ['Terms of Use', '/terms'],
      ['Privacy Policy', '/privacy'],
    ] as const) {
      const a = screen.getByRole('link', { name })
      expect(a).toHaveAttribute('href', `https://landing.example.test${path}`)
      expect(a).toHaveAttribute('target', '_blank')
      expect(a).toHaveAttribute('rel', 'noopener noreferrer')
    }
    vi.unstubAllEnvs()
  })

  it('toggles by click and keyboard', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    const box = screen.getByRole('checkbox')
    await user.click(box)
    expect(box).toHaveAttribute('aria-checked', 'true')
    box.focus()
    await user.keyboard(' ')
    expect(box).toHaveAttribute('aria-checked', 'false')
  })

  it('does not toggle when a link is clicked', () => {
    const onChange = vi.fn()
    render(<TermsCheckbox checked={false} onCheckedChange={onChange} />)
    const link = screen.getByRole('link', { name: 'Terms of Use' })
    link.addEventListener('click', (e) => e.preventDefault())
    fireEvent.click(link)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('respects disabled', async () => {
    const onChange = vi.fn()
    render(<TermsCheckbox checked={false} onCheckedChange={onChange} disabled />)
    expect(screen.getByRole('checkbox')).toBeDisabled()
    await userEvent.setup().click(screen.getByRole('checkbox'))
    expect(onChange).not.toHaveBeenCalled()
  })

  it('shows the error as an alert wired to the checkbox', () => {
    render(<Harness error="Accept the terms to continue" />)
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Accept the terms to continue')
    expect(screen.getByRole('checkbox')).toHaveAttribute('aria-describedby', alert.id)
  })

  it('renders no alert without an error', () => {
    render(<Harness />)
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
