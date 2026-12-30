import { forwardRef, useState, type ReactNode } from 'react'
import { Input, type InputProps } from '@v2/ui'

// Labelled text field of the auth screens (ALY-77.4). @v2/ui Input has no label, error line or reveal
// toggle of its own, so this adds them: label, optional label-side action (Forgot password link),
// error and hint lines wired with aria-describedby, and a show/hide toggle on password fields.
// Prototype: label 13/500, error 12 red, toggle in mono 11 inside the field.

export interface AuthFieldProps extends Omit<InputProps, 'id' | 'invalid' | 'trailing' | 'leading'> {
  id: string
  label: string
  error?: string
  hint?: string
  /** Rendered on the label row, right side. */
  labelAction?: ReactNode
}

export const AuthField = forwardRef<HTMLInputElement, AuthFieldProps>(function AuthField(
  { id, label, error, hint, labelAction, type = 'text', 'aria-describedby': describedBy, ...props },
  ref,
) {
  const [revealed, setRevealed] = useState(false)
  const isPassword = type === 'password'
  const errorId = `${id}-error`
  const hintId = `${id}-hint`
  const described =
    [describedBy, hint ? hintId : undefined, error ? errorId : undefined].filter(Boolean).join(' ') || undefined

  return (
    <div className="flex flex-col gap-ay-6">
      <div className="flex items-center justify-between gap-ay-8">
        <label htmlFor={id} className="text-ay-md font-medium text-ay-t">
          {label}
        </label>
        {labelAction}
      </div>
      <Input
        {...props}
        ref={ref}
        id={id}
        type={isPassword && revealed ? 'text' : type}
        invalid={!!error}
        aria-describedby={described}
        trailing={
          isPassword ? (
            <button
              type="button"
              onClick={() => setRevealed((value) => !value)}
              aria-label={revealed ? 'Hide password' : 'Show password'}
              aria-pressed={revealed}
              className="h-ay-32 shrink-0 rounded-ay-8 px-ay-10 font-mono text-ay-xs text-ay-m hover:text-ay-t"
            >
              {revealed ? 'hide' : 'show'}
            </button>
          ) : undefined
        }
      />
      {hint ? (
        <span id={hintId} className="text-ay-sm text-ay-m">
          {hint}
        </span>
      ) : null}
      {error ? (
        <span id={errorId} className="text-ay-sm text-ay-red">
          {error}
        </span>
      ) : null}
    </div>
  )
})
