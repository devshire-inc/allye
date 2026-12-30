import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { kbService } from '@/services/kb.service'
import { KbPageFrame } from '../KbPageFrame'
import { useKbResolve } from '../useKbResolve'
import { useKbCapabilities } from '../kb-shell-context'
import { kbCodedError, kbWrapper, makeKbPage } from './harness'

vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { resolvePage: vi.fn() } }
})

const resolvePage = vi.mocked(kbService.resolvePage)

function Probe({ slug = 'intro-abcdefghij', space = 'ALY' }: { slug?: string; space?: string }) {
  const state = useKbResolve({ spaceKey: space, slugAndShortId: slug })
  return (
    <KbPageFrame state={state}>
      <Ready />
    </KbPageFrame>
  )
}

function Ready() {
  const caps = useKbCapabilities()
  return <p>ready {JSON.stringify(caps)}</p>
}

const referrer = () => document.head.querySelectorAll('meta[name="referrer"]')

async function renderNotFound(error: unknown) {
  resolvePage.mockImplementation(() => Promise.reject(error))
  const view = render(<Probe />, { wrapper: kbWrapper('/kb/ALY/intro-abcdefghij') })
  await screen.findByText('Page not found')
  await waitFor(() => expect(resolvePage).toHaveBeenCalledTimes(1))
  return view
}

describe('KB not-found (AC-07, BR-05)', () => {
  beforeEach(() => {
    resolvePage.mockReset()
  })
  afterEach(() => vi.clearAllMocks())

  it('missing and unreadable pages render IDENTICAL DOMs without any server message', async () => {
    const missing = await renderNotFound(kbCodedError('SECRET page abc missing', 404, 'KB_NOT_FOUND'))
    const missingHtml = missing.container.innerHTML
    missing.unmount()

    resolvePage.mockReset()
    const forbidden = await renderNotFound(kbCodedError('SECRET no access to space ALY', 403, 'KB_FORBIDDEN'))
    const forbiddenHtml = forbidden.container.innerHTML
    forbidden.unmount()

    resolvePage.mockReset()
    const shaped = await renderNotFound(kbCodedError('SECRET other', 422))
    const shapedHtml = shaped.container.innerHTML

    expect(missingHtml).toBe(forbiddenHtml)
    expect(missingHtml).toBe(shapedHtml)
    expect(missingHtml).not.toMatch(/SECRET/)
    expect(missingHtml).not.toMatch(/abcdefghij/)
    expect(screen.getByRole('link', { name: 'Back to the knowledge base' })).toHaveAttribute('href', '/kb')
  })

  it('a malformed segment never calls the API and shows the same not-found', async () => {
    const reference = await renderNotFound(kbCodedError('x', 404, 'KB_NOT_FOUND'))
    const html = reference.container.innerHTML
    reference.unmount()
    resolvePage.mockReset()

    const view = render(<Probe slug="no-short-id" />, { wrapper: kbWrapper('/kb/ALY/no-short-id') })
    await screen.findByText('Page not found')
    expect(resolvePage).not.toHaveBeenCalled()
    expect(view.container.innerHTML).toBe(html)
  })

  it('a reserved segment as space key is not-found without an API call', async () => {
    render(<Probe space="trash" />, { wrapper: kbWrapper('/kb/trash/intro-abcdefghij') })
    await screen.findByText('Page not found')
    expect(resolvePage).not.toHaveBeenCalled()
  })

  it('emits the same-origin referrer meta while mounted and removes it after (also on not-found)', async () => {
    const view = await renderNotFound(kbCodedError('x', 404, 'KB_NOT_FOUND'))
    expect(referrer()).toHaveLength(1)
    expect(referrer()[0]).toHaveAttribute('content', 'same-origin')
    view.unmount()
    expect(referrer()).toHaveLength(0)

    resolvePage.mockResolvedValue(makeKbPage())
    const ready = render(<Probe />, { wrapper: kbWrapper('/kb/ALY/intro-abcdefghij') })
    await screen.findByText(/^ready/)
    expect(referrer()).toHaveLength(1)
    ready.unmount()
    expect(referrer()).toHaveLength(0)
  })
})

describe('KB resolve failures that are not not-found (AC-14)', () => {
  beforeEach(() => {
    resolvePage.mockReset()
  })

  it('a 5xx shows a retryable error state, never the not-found view, and retry refetches', async () => {
    resolvePage.mockImplementationOnce(() => Promise.reject(kbCodedError('boom', 500)))
    resolvePage.mockResolvedValue(makeKbPage())
    render(<Probe />, { wrapper: kbWrapper('/kb/ALY/intro-abcdefghij') })
    const alert = await screen.findByRole('alert')
    expect(alert).toBeInTheDocument()
    expect(screen.queryByText('Page not found')).not.toBeInTheDocument()
    await waitFor(() => expect(resolvePage).toHaveBeenCalledTimes(1))
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByText(/^ready/)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('a network error (status 0) is the retryable error state', async () => {
    resolvePage.mockImplementation(() => Promise.reject(kbCodedError('Network Error', 0)))
    render(<Probe />, { wrapper: kbWrapper('/kb/ALY/intro-abcdefghij') })
    await screen.findByRole('alert')
    expect(screen.queryByText('Page not found')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  it('a coded non-not-found error shows the KB copy plus the server detail', async () => {
    resolvePage.mockImplementation(() => Promise.reject(kbCodedError('Too many requests, wait 3s', 429, 'KB_LIMIT_EXCEEDED')))
    render(<Probe />, { wrapper: kbWrapper('/kb/ALY/intro-abcdefghij') })
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('A limit was reached. Try again in a moment or reduce the size of the change.')
    expect(alert).toHaveTextContent('Too many requests, wait 3s')
    expect(screen.queryByText('Page not found')).not.toBeInTheDocument()
  })

  it('shows a loading status while resolving', async () => {
    resolvePage.mockReturnValue(new Promise(() => {}))
    render(<Probe />, { wrapper: kbWrapper('/kb/ALY/intro-abcdefghij') })
    expect(await screen.findByRole('status')).toHaveTextContent('Loading...')
  })
})
