// @vitest-environment node
// Unit tests of the recording guard: a credentialed run refuses traces, videos and screenshots.
import { describe, expect, it } from 'vitest'
import { assertRecordingOff } from './artifacts.ts'
import { E2eGuardError } from './prod-guard.ts'

describe('assertRecordingOff', () => {
  it('accepts trace, video and screenshot off, as strings, objects or defaults', () => {
    expect(() => assertRecordingOff({ trace: 'off', video: 'off', screenshot: 'off' })).not.toThrow()
    expect(() => assertRecordingOff({ trace: { mode: 'off' }, video: { mode: 'off' }, screenshot: { mode: 'off' } })).not.toThrow()
    expect(() => assertRecordingOff({ trace: undefined, video: undefined, screenshot: undefined })).not.toThrow()
  })

  it('refuses any trace, including the live trace of UI mode', () => {
    expect(() => assertRecordingOff({ trace: 'on', video: 'off', screenshot: 'off' })).toThrow(E2eGuardError)
    expect(() => assertRecordingOff({ trace: 'retain-on-failure', video: 'off', screenshot: 'off' })).toThrow(E2eGuardError)
    expect(() => assertRecordingOff({ trace: { mode: 'on', sources: false, _live: true }, video: 'off', screenshot: 'off' })).toThrow(
      /trace/,
    )
  })

  it('refuses videos and screenshots', () => {
    expect(() => assertRecordingOff({ trace: 'off', video: 'retain-on-failure', screenshot: 'off' })).toThrow(/video/)
    expect(() => assertRecordingOff({ trace: 'off', video: 'off', screenshot: 'only-on-failure' })).toThrow(/screenshot/)
    expect(() => assertRecordingOff({ trace: 'off', video: { mode: 'on', size: { width: 1, height: 1 } }, screenshot: 'off' })).toThrow(
      E2eGuardError,
    )
  })

  it('refuses an unknown option shape', () => {
    expect(() => assertRecordingOff({ trace: 42, video: 'off', screenshot: 'off' })).toThrow(E2eGuardError)
  })
})
