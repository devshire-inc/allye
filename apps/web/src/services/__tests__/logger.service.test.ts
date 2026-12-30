// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

// We need to test both production and development paths.
// The logger uses import.meta.env.PROD which is false in test.

const { Logger } = await import('@/services/logger.service')

beforeEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// Logger — development mode (default in test environment)
// ---------------------------------------------------------------------------

describe('Logger (development mode)', () => {
  it('should log debug messages to console.debug', () => {
    const spy = vi.spyOn(console, 'debug').mockImplementation(() => {})

    Logger.debug('test debug message')

    expect(spy).toHaveBeenCalledWith(
      expect.stringContaining('[DEBUG]'),
      'test debug message',
      expect.anything(),
    )
  })

  it('should log info messages to console.log', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {})

    Logger.info('test info message')

    expect(spy).toHaveBeenCalledWith(
      expect.stringContaining('[INFO]'),
      'test info message',
      expect.anything(),
    )
  })

  it('should log warn messages to console.warn', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    Logger.warn('test warning')

    expect(spy).toHaveBeenCalledWith(
      expect.stringContaining('[WARN]'),
      'test warning',
      expect.anything(),
    )
  })

  it('should log error messages to console.error', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})

    Logger.error('test error')

    expect(spy).toHaveBeenCalledWith(
      expect.stringContaining('[ERROR]'),
      'test error',
      expect.anything(),
    )
  })

  it('should include Error details in error context', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const err = new Error('Something broke')

    Logger.error('failure', err)

    expect(spy).toHaveBeenCalledWith(
      expect.stringContaining('[ERROR]'),
      'failure',
      expect.objectContaining({
        error: expect.objectContaining({
          name: 'Error',
          message: 'Something broke',
        }),
      }),
    )
  })

  it('should include non-Error objects in error context', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})

    Logger.error('failure', { code: 42 })

    expect(spy).toHaveBeenCalledWith(
      expect.stringContaining('[ERROR]'),
      'failure',
      expect.objectContaining({
        error: { code: 42 },
      }),
    )
  })

  it('should include additional context in log output', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {})

    Logger.info('operation done', { userId: '123', duration: 42 })

    expect(spy).toHaveBeenCalledWith(
      expect.stringContaining('[INFO]'),
      'operation done',
      expect.objectContaining({ userId: '123', duration: 42 }),
    )
  })

  it('api() should delegate to debug with [API] prefix', () => {
    const spy = vi.spyOn(console, 'debug').mockImplementation(() => {})

    Logger.api('GET /users')

    expect(spy).toHaveBeenCalledWith(
      expect.stringContaining('[DEBUG]'),
      '[API] GET /users',
      expect.anything(),
    )
  })

  it('perf() should delegate to debug with [Perf] prefix and duration', () => {
    const spy = vi.spyOn(console, 'debug').mockImplementation(() => {})

    Logger.perf('render', 42)

    expect(spy).toHaveBeenCalledWith(
      expect.stringContaining('[DEBUG]'),
      '[Perf] render took 42ms',
      expect.objectContaining({ operation: 'render', durationMs: 42 }),
    )
  })
})
