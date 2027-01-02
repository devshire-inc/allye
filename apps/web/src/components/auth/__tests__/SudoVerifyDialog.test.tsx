import { render, screen, cleanup, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AxiosError } from 'axios'
import { SudoVerifyDialog } from '../SudoVerifyDialog'
import { resetSessionTakeoverForTests, workFor } from '@/lib/session-takeover'
import { cancelled, installPasskeyDevice, SIGN_IN_OPTIONS, type FakePasskeyDevice } from '@/test/passkey-device'
import { createMockAccessToken } from '@/test/mocks/factories'

// InputOTP uses ResizeObserver which is not available in jsdom
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver

// InputOTP uses document.elementFromPoint which is not in jsdom
if (!document.elementFromPoint) {
  document.elementFromPoint = () => null
}

const mocks = vi.hoisted(() => ({ getStatus: vi.fn(), get: vi.fn(), post: vi.fn(), sudoStart: vi.fn(), verify: vi.fn(), sudoVerify: vi.fn() }))
vi.mock('@/services/mfa.service', () => ({ mfaService: { getStatus: mocks.getStatus } }))
vi.mock('@/services/api', () => ({ default: { get: mocks.get, post: mocks.post }, api: { get: mocks.get, post: mocks.post } }))
vi.mock('@/lib/api/auth-bridge', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  mfaSudoStart: mocks.sudoStart,
  mfaVerify: mocks.verify,
  mfaSudoVerify: mocks.sudoVerify,
}))

function apiError(status: number, data: unknown): AxiosError {
  return new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: '',
    data,
    headers: {},
    config: { headers: {} } as never,
  })
}

describe('SudoVerifyDialog', () => {
  const onSuccess = vi.fn()
  const onCancel = vi.fn()
  const props = { open: true, onSuccess, onCancel }

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    sessionStorage.clear()
    mocks.getStatus.mockResolvedValue({ enrolled: true })
    mocks.sudoStart.mockResolvedValue('sudo-1')
    mocks.verify.mockResolvedValue(undefined)
    mocks.sudoVerify.mockResolvedValue({ accessToken: 'new-token', refreshToken: 'new-refresh' })
  })

  afterEach(() => {
    cleanup()
  })

  async function typeCode(code = '123456') {
    const user = userEvent.setup()
    await waitFor(() => expect(mocks.sudoStart).toHaveBeenCalled())
    await user.click(screen.getByRole('textbox'))
    await user.keyboard(code)
    return user
  }

  it('renders dialog title, description and buttons when open', () => {
    render(<SudoVerifyDialog {...props} />)
    expect(screen.getByText('Confirm your identity')).toBeInTheDocument()
    expect(screen.getByText(/This action requires MFA re-verification/)).toBeInTheDocument()
    expect(screen.getByText('Cancel')).toBeInTheDocument()
    expect(screen.getByText('Verify')).toBeInTheDocument()
  })

  it('keeps the tokens of somebody who signed in from another tab meanwhile (ALY-317)', async () => {
    workFor(createMockAccessToken('author'))
    localStorage.setItem('access_token', createMockAccessToken('somebody-else'))
    localStorage.setItem('refresh_token', 'theirs')
    render(<SudoVerifyDialog {...props} />)
    const user = await typeCode()
    await user.click(screen.getByText('Verify'))
    await waitFor(() => expect(mocks.sudoVerify).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByText('Cancel')).toBeEnabled())
    expect(localStorage.getItem('refresh_token')).toBe('theirs')
    expect(onSuccess).not.toHaveBeenCalled()
    resetSessionTakeoverForTests()
  })

  it('does not render nor start a ticket when closed', () => {
    render(<SudoVerifyDialog {...props} open={false} />)
    expect(screen.queryByText('Confirm your identity')).not.toBeInTheDocument()
    expect(mocks.sudoStart).not.toHaveBeenCalled()
  })

  it('sudo-start, verify and sudo-verify use the same sudo ticket and store the new API tokens', async () => {
    render(<SudoVerifyDialog {...props} />)
    await typeCode()
    await waitFor(() => expect(onSuccess).toHaveBeenCalled())
    expect(mocks.sudoStart).toHaveBeenCalledTimes(1)
    expect(mocks.verify).toHaveBeenCalledWith('sudo-1', '123456')
    expect(mocks.sudoVerify).toHaveBeenCalledWith('sudo-1')
    expect(localStorage.getItem('access_token')).toBe('new-token')
    expect(localStorage.getItem('refresh_token')).toBe('new-refresh')
    expect(JSON.stringify(Object.entries(sessionStorage))).not.toMatch(/supabase|sudo-1/)
  })

  it('a wrong code keeps the ticket and a right one reuses it', async () => {
    mocks.verify.mockRejectedValueOnce(apiError(401, { statusCode: 401, code: 'MFA_CODE_INVALID', message: 'x' }))
    render(<SudoVerifyDialog {...props} />)
    await typeCode('000000')
    expect(await screen.findByText('Invalid code. Please try again.')).toBeInTheDocument()
    expect(onSuccess).not.toHaveBeenCalled()

    const user = userEvent.setup()
    await user.click(screen.getByRole('textbox'))
    await user.keyboard('123456')
    await waitFor(() => expect(onSuccess).toHaveBeenCalled())
    expect(mocks.sudoStart).toHaveBeenCalledTimes(1)
    expect(mocks.verify).toHaveBeenNthCalledWith(2, 'sudo-1', '123456')
    expect(mocks.sudoVerify).toHaveBeenCalledWith('sudo-1')
  })

  it('shows the lock message', async () => {
    mocks.verify.mockRejectedValueOnce(apiError(429, { statusCode: 429, code: 'MFA_LOCKED', message: 'x' }))
    render(<SudoVerifyDialog {...props} />)
    await typeCode()
    expect(await screen.findByText('Too many wrong codes. Wait before you try again.')).toBeInTheDocument()
  })

  it('a dead ticket shows the expired message and starts a fresh ticket for the next try', async () => {
    mocks.sudoStart.mockResolvedValueOnce('sudo-1').mockResolvedValueOnce('sudo-2')
    mocks.verify.mockRejectedValueOnce(apiError(401, { statusCode: 401, code: 'MFA_TICKET_INVALID', message: 'x' }))
    render(<SudoVerifyDialog {...props} />)
    await typeCode()
    expect(await screen.findByText('Your verification session expired. Sign in again.')).toBeInTheDocument()
    await waitFor(() => expect(mocks.sudoStart).toHaveBeenCalledTimes(2))

    const user = userEvent.setup()
    await user.click(screen.getByRole('textbox'))
    await user.keyboard('123456')
    await waitFor(() => expect(mocks.sudoVerify).toHaveBeenCalledWith('sudo-2'))
  })

  it('shows the sign-in-again message when there is no stored session for sudo-start', async () => {
    mocks.sudoStart.mockRejectedValue(apiError(401, { statusCode: 401, code: 'SUDO_SESSION_UNAVAILABLE', message: 'x' }))
    render(<SudoVerifyDialog {...props} />)
    expect(await screen.findByText('Sign in again to verify with your authenticator.')).toBeInTheDocument()
  })

  it('asks for the code as before when the second steps cannot be read', async () => {
    mocks.getStatus.mockRejectedValue(new Error('down'))
    render(<SudoVerifyDialog {...props} />)
    await typeCode()
    await waitFor(() => expect(onSuccess).toHaveBeenCalled())
  })

  it('announces an error', async () => {
    mocks.verify.mockRejectedValueOnce(apiError(401, { statusCode: 401, code: 'MFA_CODE_INVALID', message: 'x' }))
    render(<SudoVerifyDialog {...props} />)
    await typeCode('000000')
    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid code. Please try again.')
  })

  describe('with a passkey', () => {
    const ELSEWHERE =
      'Your organization requires two-step verification. Do this in a browser where you can use your passkey, or add an authenticator app there first.'
    const passkey = () => screen.findByRole('button', { name: 'Use your passkey' })
    let device: FakePasskeyDevice
    beforeEach(() => {
      device = installPasskeyDevice()
      mocks.post.mockImplementation(async (url: string) => ({
        data: { data: url.endsWith('/options') ? SIGN_IN_OPTIONS : { accessToken: 'passkey-token', refreshToken: 'passkey-refresh' } },
      }))
    })
    afterEach(() => {
      device.remove()
      Reflect.deleteProperty(window, 'electronAPI')
    })

    it('confirms with it, in the same sign-in, and starts no ticket for a code without an authenticator app', async () => {
      mocks.getStatus.mockResolvedValue({ enrolled: false, passkeys: 1, passkeyOnly: true })
      render(<SudoVerifyDialog {...props} />)
      const button = await passkey()
      expect(button).toHaveFocus()
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
      await userEvent.click(button)
      await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1))
      expect(mocks.post.mock.calls.map(([url]) => url)).toEqual(['/api/auth/passkeys/confirm/options', '/api/auth/passkeys/confirm/verify'])
      expect(localStorage.getItem('access_token')).toBe('passkey-token')
      expect(localStorage.getItem('refresh_token')).toBe('passkey-refresh')
      expect(mocks.sudoStart).not.toHaveBeenCalled()
    })

    it('is beside the code, which still works after a cancelled passkey', async () => {
      mocks.getStatus.mockResolvedValue({ enrolled: true, passkeys: 1, passkeyOnly: false })
      device.get.mockRejectedValueOnce(cancelled())
      render(<SudoVerifyDialog {...props} />)
      const button = await passkey()
      await userEvent.click(button)
      expect(await screen.findByRole('alert')).toHaveTextContent('No passkey was used. Try again or sign in another way.')
      expect(button).toHaveFocus()
      expect(onSuccess).not.toHaveBeenCalled()
      await typeCode()
      await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1))
      expect(localStorage.getItem('access_token')).toBe('new-token')
    })

    it('a refused one is announced and can be tried again', async () => {
      mocks.getStatus.mockResolvedValue({ enrolled: false, passkeys: 1, passkeyOnly: true })
      mocks.post.mockResolvedValueOnce({ data: { data: SIGN_IN_OPTIONS } }).mockRejectedValueOnce(apiError(401, { error: { message: { code: 'PASSKEY_INVALID', message: 'x' } } }))
      render(<SudoVerifyDialog {...props} />)
      await userEvent.click(await passkey())
      expect(await screen.findByRole('alert')).toHaveTextContent('This passkey did not work. Try again or sign in another way.')
      await userEvent.click(await passkey())
      await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1))
    })

    it('an answer of the device after the dialog was closed confirms nothing', async () => {
      mocks.getStatus.mockResolvedValue({ enrolled: false, passkeys: 1, passkeyOnly: true })
      const used = Promise.withResolvers<object>()
      device.get.mockReturnValueOnce(used.promise)
      const { rerender } = render(<SudoVerifyDialog {...props} />)
      await userEvent.click(await passkey())
      await waitFor(() => expect(device.get).toHaveBeenCalled())
      rerender(<SudoVerifyDialog {...props} open={false} />)
      used.resolve(await device.get({}))
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(mocks.post).toHaveBeenCalledTimes(1)
      expect(onSuccess).not.toHaveBeenCalled()
      expect(localStorage.getItem('access_token')).toBeNull()
    })

    it.each(['the desktop app', 'a browser without passkeys'])('says in %s where to do it when the passkey is the only proof', async (where) => {
      if (where === 'the desktop app') Object.assign(window, { electronAPI: {} })
      else device.remove()
      mocks.getStatus.mockResolvedValue({ enrolled: false, passkeys: 1, passkeyOnly: true })
      render(<SudoVerifyDialog {...props} />)
      expect(await screen.findByText(ELSEWHERE)).toBeInTheDocument()
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Verify|Cancel|passkey/ })).not.toBeInTheDocument()
      await userEvent.click(screen.getAllByRole('button', { name: 'Close' })[0])
      expect(onCancel).toHaveBeenCalled()
      expect(mocks.sudoStart).not.toHaveBeenCalled()
    })
  })
})
