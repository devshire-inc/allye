import { useId } from 'react'
import { Checkbox } from '@v2/ui'

import { landingUrl } from '@/lib/landing-url'

// Shared terms checkbox (ALY-244, AC-01, BR-01; reused by ALY-248). Controlled and unticked until the caller
// says otherwise. The links are plain anchors that open in a new tab and sit outside the label's click
// target, so following one never toggles the box.

export interface TermsCheckboxProps {
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  disabled?: boolean
  error?: string | null
  id?: string
}

const LINK_CLASS = 'text-ay-a hover:underline'

export function TermsCheckbox({ checked, onCheckedChange, disabled, error, id }: TermsCheckboxProps) {
  const generated = useId()
  const boxId = id ?? `terms-${generated}`
  const errorId = `${boxId}-error`

  return (
    <div className="flex flex-col gap-ay-4">
      <div className="flex items-start gap-ay-8">
        <Checkbox
          id={boxId}
          checked={checked}
          disabled={disabled}
          onCheckedChange={(next) => onCheckedChange(next === true)}
          aria-describedby={error ? errorId : undefined}
          aria-invalid={error ? true : undefined}
          aria-labelledby={`${boxId}-label`}
        />
        <span id={`${boxId}-label`} className="text-ay-sm text-ay-t2">
          <label htmlFor={boxId}>I accept the </label>
          <a href={landingUrl('/terms')} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>
            Terms of Use
          </a>
          <label htmlFor={boxId}> and the </label>
          <a href={landingUrl('/privacy')} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>
            Privacy Policy
          </a>
        </span>
      </div>
      {error ? (
        <p id={errorId} role="alert" className="text-ay-sm text-ay-err">
          {error}
        </p>
      ) : null}
    </div>
  )
}
