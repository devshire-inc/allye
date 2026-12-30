import { E2eGuardError } from './prod-guard.ts'

/**
 * Recording guard of a credentialed run. Traces record every request (bearer tokens
 * included) and the typed values; videos and screenshots show the signed-in app. The config turns
 * all three off; this check (run by an auto worker fixture before any test) refuses a run where
 * something switched one back on: `--trace on`, a project `use`, or UI mode, which overrides `trace`
 * with `{ mode: 'on', _live: true }` whenever its trace toggle is on (the default).
 * Pure module (no Playwright import): its unit tests run in vitest.
 */

type Option = 'trace' | 'video' | 'screenshot'

const OPTIONS: readonly Option[] = ['trace', 'video', 'screenshot']

/** Mode of a Playwright recording option: a string, `{ mode }`, or unset (Playwright's default is off). */
function modeOf(value: unknown): string | null {
  if (value === undefined) return 'off'
  if (typeof value === 'string') return value
  if (typeof value === 'object' && value !== null) {
    const mode: unknown = Reflect.get(value, 'mode')
    if (typeof mode === 'string') return mode
  }
  return null
}

export function assertRecordingOff(options: Record<Option, unknown>): void {
  const on = OPTIONS.filter((option) => modeOf(options[option]) !== 'off')
  if (on.length > 0) {
    throw new E2eGuardError(
      `Refusing a credentialed e2e run with ${on.join(', ')} recording on: every authenticated request carries the token. ` +
        'Keep trace, video and screenshot "off" (no --trace, no UI mode trace).',
    )
  }
}
