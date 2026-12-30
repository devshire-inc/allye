import type { KeyboardEvent } from 'react'
import { cn } from '@v2/ui/cn'
import { FOCUS_RING } from '@v2/ui/focus'

export interface KbRadioOption {
  value: string
  label: string
  /** Nesting level of a tree row (indent only; capped). */
  depth?: number
}

export interface KbRadioListProps {
  legend: string
  options: readonly KbRadioOption[]
  /** `null`: nothing chosen yet. */
  value: string | null
  onChange: (value: string) => void
  disabled?: boolean
}

const INDENT = ['pl-ay-8', 'pl-ay-16', 'pl-ay-24', 'pl-ay-32', 'pl-ay-40'] as const

/** A radio-style choice of one row (WAI-ARIA radio group: arrows move and pick, one tab stop). */
export function KbRadioList({ legend, options, value, onChange, disabled = false }: KbRadioListProps) {
  const checkedIndex = options.findIndex((option) => option.value === value)
  const tabbable = checkedIndex >= 0 ? checkedIndex : 0

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 0
    if (step === 0 || options.length === 0) return
    event.preventDefault()
    const next = (index + step + options.length) % options.length
    const radios = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')
    radios?.[next]?.focus()
    onChange(options[next].value)
  }

  return (
    <div
      role="radiogroup"
      aria-label={legend}
      className="flex max-h-ay-listbox-max flex-col gap-ay-2 overflow-y-auto"
    >
      {options.map((option, index) => {
        const checked = option.value === value
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={index === tabbable ? 0 : -1}
            disabled={disabled}
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => onKeyDown(event, index)}
            className={cn(
              FOCUS_RING,
              'flex min-h-ay-32 items-center gap-ay-8 truncate rounded-ay-8 pr-ay-8 text-left text-ay-md text-ay-t2 hover:bg-ay-r hover:text-ay-t',
              INDENT[Math.min(option.depth ?? 0, INDENT.length - 1)],
              checked && 'bg-ay-as text-ay-t',
            )}
          >
            <span
              aria-hidden="true"
              className={cn('h-ay-8 w-ay-8 shrink-0 rounded-ay-4 border border-ay-b2', checked && 'border-ay-a bg-ay-a')}
            />
            <span className="min-w-0 flex-1 truncate">{option.label}</span>
          </button>
        )
      })}
    </div>
  )
}
