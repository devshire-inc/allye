import { useRef } from 'react'

// One-time-code input (ALY-77.4). One native numeric input sits transparently over `length` digit boxes
// (Auth.dc.html boxes: 48x56 radius 12 mono 24; normalized 48 -> 40 wide, 56 -> 52 high, with the "-"
// between the two halves). It owns no state: the parent keeps `value` and clears it by passing ''.

export interface CodeInputProps {
  id: string
  value: string
  onChange: (value: string) => void
  /** Called once when the last digit is entered. */
  onComplete?: (value: string) => void
  length?: number
  disabled?: boolean
  error?: string
  label?: string
}

export function CodeInput({ id, value, onChange, onComplete, length = 6, disabled, error, label }: CodeInputProps) {
  const input = useRef<HTMLInputElement>(null)
  const errorId = `${id}-error`
  const half = Math.floor(length / 2)
  const active = Math.min(value.length, length - 1)

  const box = (index: number) => {
    const char = value[index] ?? ''
    const focused = !disabled && index === active
    const border = error ? 'border-ay-red' : focused ? 'border-ay-a' : char ? 'border-ay-b2' : 'border-ay-b'
    return (
      <span
        key={index}
        aria-hidden="true"
        data-testid="code-box"
        className={`flex h-ay-52 w-ay-40 items-center justify-center rounded-ay-12 border bg-ay-bg font-mono text-ay-3xl font-bold text-ay-t ${border}`}
      >
        {char}
      </span>
    )
  }

  const indexes = Array.from({ length }, (_, index) => index)

  return (
    <div className="flex flex-col items-center gap-ay-8">
      <div className="relative flex items-center justify-center gap-ay-8">
        {indexes.slice(0, half).map(box)}
        <span aria-hidden="true" className="h-ay-2 w-ay-12 bg-ay-b2" />
        {indexes.slice(half).map(box)}
        <input
          ref={input}
          id={id}
          value={value}
          disabled={disabled}
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9]*"
          aria-label={label ?? `${length}-digit code`}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          className="absolute inset-0 h-full w-full cursor-text text-ay-lg opacity-0"
          onChange={(event) => {
            const next = event.target.value.replace(/\D/g, '').slice(0, length)
            onChange(next)
            if (next.length === length && value.length < length) onComplete?.(next)
          }}
        />
      </div>
      {error ? (
        <span id={errorId} role="alert" className="text-center text-ay-md text-ay-red">
          {error}
        </span>
      ) : null}
    </div>
  )
}
