import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AxiosError } from 'axios'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ORIGINAL_TOP = Object.getOwnPropertyDescriptor(window, 'top') as PropertyDescriptor
const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  get: vi.fn(),
  navigate: vi.fn(),
  logout: vi.fn(),
  refreshProfile: vi.fn(),
}))
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => mocks.navigate,
}))
vi.mock('@/services/api', () => ({
  api: { post: mocks.post, get: mocks.get },
  default: { post: mocks.post, get: mocks.get },
}))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => ({ logout: mocks.logout, refreshProfile: mocks.refreshProfile }),
}))

import AcceptTerms from '../AcceptTerms'

function axiosError(status: number, data: unknown): AxiosError {
  return new AxiosError('Request failed with status code ' + status, 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: '',
    data,
    headers: {},
    config: { headers: {} } as never,
  })
}

const versions = (terms: string, privacy: string) => ({ data: { data: { terms, privacy } } })

function renderScreen(url = '/accept-terms') {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <AcceptTerms />
    </MemoryRouter>,
  )
}

async function tick() {
  const user = userEvent.setup()
  const box = screen.getByRole('checkbox')
  await waitFor(() => expect(box).toBeEnabled())
  await user.click(box)
  return user
}

const accept = () => screen.getByRole('button', { name: /accept and continue/i })

describe('AcceptTerms', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.get.mockResolvedValue(versions('t1', 'p1'))
    mocks.post.mockResolvedValue({ data: { data: { termsAcceptanceRequired: false } } })
    mocks.refreshProfile.mockResolvedValue(undefined)
  })
  afterEach(() => {
    Object.defineProperty(window, 'top', ORIGINAL_TOP)
  })

  it('renders an unticked checkbox with both links and a disabled accept button', async () => {
    renderScreen()
    expect(screen.getByRole('heading', { level: 1, name: 'Review our updated terms' })).toBeInTheDocument()
    expect(screen.getByRole('checkbox')).not.toBeChecked()
    expect(screen.getByRole('link', { name: 'Terms of Use' })).toHaveAttribute('target', '_blank')
    expect(screen.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute('target', '_blank')
    expect(accept()).toBeDisabled()
    await waitFor(() => expect(screen.getByRole('checkbox')).toBeEnabled())
    expect(accept()).toBeDisabled()
  })

  it('accepts the shown versions, refreshes the profile, then goes to the return path', async () => {
    const order: string[] = []
    mocks.post.mockImplementation(async () => {
      order.push('post')
      return { data: { data: { termsAcceptanceRequired: true } } }
    })
    mocks.refreshProfile.mockImplementation(async () => {
      order.push('refresh')
    })
    mocks.navigate.mockImplementation(() => order.push('navigate'))
    renderScreen('/accept-terms?redirect=%2Fprojects%2FALY')
    const user = await tick()
    expect(accept()).toBeEnabled()
    await user.click(accept())
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/projects/ALY', { replace: true }))
    expect(mocks.post).toHaveBeenCalledWith('/api/auth/terms/accept', { termsVersion: 't1', privacyVersion: 'p1' })
    expect(order).toEqual(['post', 'refresh', 'navigate'])
  })

  it.each([
    '//evil.com',
    'https://evil.com',
    'https://evil.com/x',
    '/\\evil.com',
    'javascript:alert(1)',
    '/hq',
    '%2f%2fevil',
    '/%5Cevil',
    '/accept-terms',
    '/hq/accept-terms',
  ])(
    'sends a hostile redirect %s to the root',
    async (hostile) => {
      renderScreen(`/accept-terms?redirect=${encodeURIComponent(hostile)}`)
      const user = await tick()
      await user.click(accept())
      await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/', { replace: true }))
    },
  )

  it('maps /hq/projects to the in-app path', async () => {
    renderScreen('/accept-terms?redirect=%2Fhq%2Fprojects')
    const user = await tick()
    await user.click(accept())
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/projects', { replace: true }))
  })

  it('defaults to the root without a redirect', async () => {
    renderScreen()
    const user = await tick()
    await user.click(accept())
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/', { replace: true }))
  })

  it('on 409 stale shows the message, refetches the versions and unticks the box', async () => {
    mocks.post.mockRejectedValueOnce(
      axiosError(409, { error: { message: { code: 'TERMS_VERSION_STALE', termsVersion: 't2', privacyVersion: 'p2' } } }),
    )
    mocks.get.mockResolvedValueOnce(versions('t1', 'p1')).mockResolvedValue(versions('t2', 'p2'))
    renderScreen()
    const user = await tick()
    await user.click(accept())
    expect(await screen.findByRole('alert')).toHaveTextContent('The Terms were updated. Review and accept the new version.')
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByRole('checkbox')).toBeEnabled())
    expect(screen.getByRole('checkbox')).not.toBeChecked()
    expect(accept()).toBeDisabled()
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(mocks.refreshProfile).not.toHaveBeenCalled()
  })

  it('unticks even when the refetched versions are unchanged', async () => {
    mocks.post.mockRejectedValueOnce(axiosError(409, { code: 'TERMS_VERSION_STALE' }))
    renderScreen()
    const user = await tick()
    await user.click(accept())
    await screen.findByRole('alert')
    await waitFor(() => expect(screen.getByRole('checkbox')).toBeEnabled())
    expect(screen.getByRole('checkbox')).not.toBeChecked()
  })

  it('on 422 shows the not-accepted message and unticks', async () => {
    mocks.post.mockRejectedValueOnce(axiosError(422, { error: { message: { code: 'TERMS_NOT_ACCEPTED' } } }))
    renderScreen()
    const user = await tick()
    await user.click(accept())
    expect(await screen.findByRole('alert')).toHaveTextContent('Accept the Terms of Use and Privacy Policy to continue.')
    expect(screen.getByRole('checkbox')).not.toBeChecked()
  })

  it('on a network error keeps the box ticked, shows the save error and lets the user press accept again', async () => {
    mocks.post.mockRejectedValueOnce(new Error('Network Error'))
    renderScreen()
    const user = await tick()
    await user.click(accept())
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'We could not save your acceptance. Check your connection and try again.',
    )
    expect(screen.getByRole('checkbox')).toBeChecked()
    await waitFor(() => expect(accept()).toBeEnabled())
    await user.click(accept())
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/', { replace: true }))
    expect(mocks.post).toHaveBeenCalledTimes(2)
  })

  it('contract for a refresher that rejects (the real one from slice .4): when it fails after accepting, shows the error, does not navigate and allows retry', async () => {
    mocks.refreshProfile.mockRejectedValueOnce(new Error('boom'))
    renderScreen()
    const user = await tick()
    await user.click(accept())
    expect(await screen.findByRole('alert')).toHaveTextContent('We could not save your acceptance.')
    expect(mocks.navigate).not.toHaveBeenCalled()
    await waitFor(() => expect(accept()).toBeEnabled())
    await user.click(accept())
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledTimes(1))
  })

  it('clears the error when the checkbox is toggled', async () => {
    mocks.post.mockRejectedValueOnce(new Error('Network Error'))
    renderScreen()
    const user = await tick()
    await user.click(accept())
    await screen.findByRole('alert')
    await user.click(screen.getByRole('checkbox'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('sign out is available before load, while submitting and after an error', async () => {
    let release: () => void = () => {}
    mocks.post.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve({ data: {} }))))
    renderScreen()
    const signOut = screen.getByRole('button', { name: 'Sign out' })
    expect(signOut).toBeEnabled()
    const user = await tick()
    await user.click(accept())
    await waitFor(() => expect(accept()).toBeDisabled())
    expect(signOut).toBeEnabled()
    await user.click(signOut)
    expect(mocks.logout).toHaveBeenCalledWith('/login')
    release()
    await waitFor(() => expect(accept()).toBeDisabled())
    await new Promise((r) => setTimeout(r, 20))
    expect(mocks.refreshProfile).not.toHaveBeenCalled()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it('does not refresh or navigate when unmounted while the accept is pending', async () => {
    let release: () => void = () => {}
    mocks.post.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve({ data: {} }))))
    const view = renderScreen()
    const user = await tick()
    await user.click(accept())
    await waitFor(() => expect(mocks.post).toHaveBeenCalled())
    view.unmount()
    release()
    await new Promise((r) => setTimeout(r, 20))
    expect(mocks.refreshProfile).not.toHaveBeenCalled()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it('keeps sign out after a failure', async () => {
    mocks.post.mockRejectedValueOnce(new Error('Network Error'))
    renderScreen()
    const user = await tick()
    await user.click(accept())
    await screen.findByRole('alert')
    await user.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(mocks.logout).toHaveBeenCalledWith('/login')
  })

  it('shows a load error with a retry and keeps submit disabled', async () => {
    mocks.get.mockRejectedValueOnce(new Error('down')).mockResolvedValue(versions('t1', 'p1'))
    renderScreen()
    expect(await screen.findByRole('alert')).toHaveTextContent('We could not load the current Terms. Try again.')
    expect(accept()).toBeDisabled()
    expect(screen.getByRole('checkbox')).toBeDisabled()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.getByRole('checkbox')).toBeEnabled())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(mocks.get).toHaveBeenCalledTimes(2)
  })

  it('blocks a double submit', async () => {
    let release: () => void = () => {}
    mocks.post.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve({ data: {} }))))
    renderScreen()
    const user = await tick()
    await user.dblClick(accept())
    expect(mocks.post).toHaveBeenCalledTimes(1)
    release()
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledTimes(1))
  })
})
