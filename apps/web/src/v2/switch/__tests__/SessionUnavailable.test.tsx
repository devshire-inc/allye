import { fireEvent, render, screen } from '@testing-library/react'
import { AxiosError, CanceledError, type AxiosResponse } from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RefreshTimeoutError } from '@/lib/token-refresh'
import { GENERIC_ERROR_DESCRIPTION, GENERIC_ERROR_TITLE } from '@/lib/projects/error-messages'
import { Logger } from '@/services/logger.service'
import { SessionUnavailable } from '@v2/switch/SessionUnavailable'

function answered(status: number, data: unknown = {}): AxiosError {
  const response = { status, data, headers: {}, config: {}, statusText: '' } as AxiosResponse
  return new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_RESPONSE', undefined, {}, response)
}

const noop = () => {}

function show(failure: unknown, handlers: { onRetry?: () => void; onSignOut?: () => void } = {}) {
  return render(<SessionUnavailable failure={failure} onRetry={handlers.onRetry ?? noop} onSignOut={handlers.onSignOut ?? noop} />)
}

describe('SessionUnavailable', () => {
  let warn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('copy', () => {
    it.each([
      ['a timeout', new RefreshTimeoutError('no answer'), 'Allye took too long to respond.', 'Try again in a moment.'],
      ['no response', new AxiosError('Network Error', 'ERR_NETWORK'), "Can't reach Allye.", 'Check your connection and try again.'],
      [
        'a refresh outage',
        answered(503, { error: { message: { code: 'AUTH_REFRESH_UNAVAILABLE' } } }),
        "We couldn't confirm your session.",
        'Try again in a moment.',
      ],
    ])('%s shows its own copy', (_, failure, title, message) => {
      show(failure)
      expect(screen.getByRole('heading', { name: title })).toBeInTheDocument()
      expect(screen.getByText(message)).toBeInTheDocument()
    })

    it.each([
      ['a plain 503', answered(503)],
      ['a 429', answered(429)],
      ['a non-HTTP error', new TypeError('malformed profile')],
      ['a thrown string', 'boom'],
    ])('%s shows the generic copy', (_, failure) => {
      show(failure)
      expect(screen.getByRole('heading', { name: GENERIC_ERROR_TITLE })).toBeInTheDocument()
      expect(screen.getByText(GENERIC_ERROR_DESCRIPTION)).toBeInTheDocument()
    })

    it.each([
      ['a CanceledError', new CanceledError()],
      ['an ERR_CANCELED axios error', new AxiosError('canceled', 'ERR_CANCELED')],
      ['an AbortError', new DOMException('The operation was aborted.', 'AbortError')],
    ])('%s shows the generic copy, never the network copy (ALY-292 AC-10)', (_, failure) => {
      show(failure)
      expect(screen.getByRole('heading', { name: GENERIC_ERROR_TITLE })).toBeInTheDocument()
      expect(screen.getByText(GENERIC_ERROR_DESCRIPTION)).toBeInTheDocument()
      const text = screen.getByRole('alert').textContent ?? ''
      expect(text).not.toContain("Can't reach Allye.")
      expect(text.toLowerCase()).not.toContain('canceled')
    })

    it('a real network failure keeps the network copy (ALY-292 AC-10)', () => {
      show(new AxiosError('Network Error', 'ERR_NETWORK'))
      expect(screen.getByRole('alert').textContent).toContain("Can't reach Allye.")
    })

    it('never shows the text of the failure, nor promises a live session', () => {
      show(new Error('secret-token-abc'))
      const text = screen.getByRole('alert').textContent ?? ''
      expect(text).not.toContain('secret-token-abc')
      expect(text.toLowerCase()).not.toContain('signed in')
    })
  })

  describe('actions (D-39)', () => {
    it('offers Retry and Sign out as buttons, and nothing else', () => {
      show(answered(503))
      expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Retry', 'Sign out'])
      for (const button of screen.getAllByRole('button')) expect(button).toHaveAttribute('type', 'button')
    })

    it('Retry calls onRetry once, with no arguments', () => {
      const onRetry = vi.fn()
      const onSignOut = vi.fn()
      show(answered(503), { onRetry, onSignOut })

      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

      expect(onRetry).toHaveBeenCalledTimes(1)
      expect(onRetry).toHaveBeenCalledWith()
      expect(onSignOut).not.toHaveBeenCalled()
    })

    it('Sign out calls onSignOut once, with no arguments', () => {
      const onRetry = vi.fn()
      const onSignOut = vi.fn()
      show(answered(503), { onRetry, onSignOut })

      fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))

      expect(onSignOut).toHaveBeenCalledTimes(1)
      expect(onSignOut).toHaveBeenCalledWith()
      expect(onRetry).not.toHaveBeenCalled()
    })

    // ALY-273 AC-20 (coordinator ruling, overriding ALY-280 D-39 for `online` only)
    it('retries on the online event, once per event, and by nothing else: no timer, no focus or visibility retry', () => {
      vi.useFakeTimers()
      const onRetry = vi.fn()
      try {
        show(new AxiosError('Network Error', 'ERR_NETWORK'), { onRetry })
        window.dispatchEvent(new Event('focus'))
        document.dispatchEvent(new Event('visibilitychange'))
        window.dispatchEvent(new Event('pageshow'))
        vi.advanceTimersByTime(600_000)
        expect(onRetry).not.toHaveBeenCalled()
        expect(vi.getTimerCount()).toBe(0)

        window.dispatchEvent(new Event('online'))
        expect(onRetry).toHaveBeenCalledTimes(1)
        expect(onRetry).toHaveBeenCalledWith()

        window.dispatchEvent(new Event('online'))
        expect(onRetry).toHaveBeenCalledTimes(2)
      } finally {
        vi.useRealTimers()
      }
    })

    it.each([
      ['a timeout', new RefreshTimeoutError('no answer')],
      ['a 503', answered(503)],
      ['a thrown string', 'boom'],
    ])('retries on the online event after %s too', (_, failure) => {
      const onRetry = vi.fn()
      show(failure, { onRetry })
      window.dispatchEvent(new Event('online'))
      expect(onRetry).toHaveBeenCalledTimes(1)
    })

    it('calls the latest onRetry without adding a listener per render, and removes its listener on unmount', () => {
      const add = vi.spyOn(window, 'addEventListener')
      const remove = vi.spyOn(window, 'removeEventListener')
      const first = vi.fn()
      const second = vi.fn()
      const failure = answered(503)
      const view = show(failure, { onRetry: first })
      view.rerender(<SessionUnavailable failure={failure} onRetry={second} onSignOut={noop} />)

      expect(add.mock.calls.filter(([type]) => type === 'online')).toHaveLength(1)
      window.dispatchEvent(new Event('online'))
      expect(first).not.toHaveBeenCalled()
      expect(second).toHaveBeenCalledTimes(1)

      view.unmount()
      const [, listener] = add.mock.calls.find(([type]) => type === 'online')!
      expect(remove).toHaveBeenCalledWith('online', listener)
      window.dispatchEvent(new Event('online'))
      expect(second).toHaveBeenCalledTimes(1)
    })
  })

  describe('logging', () => {
    it('logs once across re-renders and remounts of one failure, with kind and status only', () => {
      const failure = answered(503)
      const view = show(failure)
      view.rerender(<SessionUnavailable failure={failure} onRetry={noop} onSignOut={noop} />)
      view.unmount()
      show(failure)

      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith('[v2] session unavailable', { kind: 'unexpected', status: 503 })
    })

    it('names the kind it classified, with no status when there was no answer', () => {
      show(new AxiosError('Network Error', 'ERR_NETWORK'))
      expect(warn).toHaveBeenCalledWith('[v2] session unavailable', { kind: 'network', status: undefined })
    })

    it('logs a new failure again', () => {
      show(answered(503))
      show(answered(500))
      expect(warn).toHaveBeenCalledTimes(2)
    })

    it('logs neither the raw error nor a token', () => {
      const failure = new AxiosError('Network Error', 'ERR_NETWORK', {
        headers: { Authorization: 'Bearer secret-token-abc' },
        data: '{"refreshToken":"secret-token-abc"}',
      } as never)
      show(failure)
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-token-abc')
    })
  })

  describe('accessibility and the root', () => {
    it('is an alert with a heading, and moves focus to Retry, so a repeated failure keeps the keyboard in place', () => {
      show(answered(503))
      expect(screen.getByRole('alert')).toContainElement(screen.getByRole('heading', { level: 1 }))
      expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus()
    })

  })

})
