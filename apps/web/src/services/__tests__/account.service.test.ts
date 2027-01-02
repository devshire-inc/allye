import axios, { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetSessionTakeoverForTests, whenTaken, workFor } from '@/lib/session-takeover'
import { installPasskeyDevice, SIGN_IN_OPTIONS, type FakePasskeyDevice } from '@/test/passkey-device'
import { createMockAccessToken } from '@/test/mocks/factories'

const mockApi = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() }))
const bridge = vi.hoisted(() => ({
  mfaVerify: vi.fn(),
  mfaComplete: vi.fn(),
  mfaSudoStart: vi.fn(),
  mfaSudoVerify: vi.fn(),
}))

vi.mock('@/services/api', () => ({ default: mockApi }))
vi.mock('@/lib/api/auth-bridge', () => bridge)

const { accountService } = await import('@/services/account.service')

const EMAIL = 'someone@example.test'
const SECRET = 'fake-secret-for-tests'

function httpError(status: number, data: unknown): AxiosError {
  const config = { headers: new AxiosHeaders(), url: '/api/account/export' } as InternalAxiosRequestConfig
  return new AxiosError('Request failed', 'ERR_BAD_REQUEST', config, {}, { status, statusText: '', headers: {}, config, data })
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
})

describe('accountService.deleteAccount', () => {
  it('sends DELETE /api/account with the confirmation email, no team header, and unwraps the envelope', async () => {
    mockApi.delete.mockResolvedValueOnce({ data: { data: { status: 'completed' } } })
    await expect(accountService.deleteAccount(EMAIL)).resolves.toEqual({ status: 'completed' })
    expect(mockApi.delete).toHaveBeenCalledWith('/api/account', { data: { confirmEmail: EMAIL }, skipTeamHeader: true })
  })

  it('passes auth_cleanup_pending through', async () => {
    mockApi.delete.mockResolvedValueOnce({ data: { data: { status: 'auth_cleanup_pending' } } })
    await expect(accountService.deleteAccount(EMAIL)).resolves.toEqual({ status: 'auth_cleanup_pending' })
  })

  it('rejects with the same error the API produced', async () => {
    const error = httpError(409, { error: { message: { code: 'ACCOUNT_DELETE_SHARED_TENANT' } } })
    mockApi.delete.mockRejectedValueOnce(error)
    await expect(accountService.deleteAccount(EMAIL)).rejects.toBe(error)
  })
})

describe('accountService.exportData', () => {
  it('posts without a body as a blob, no team header, and returns blob and filename', async () => {
    const blob = new Blob(['{"a":1}'], { type: 'application/json' })
    mockApi.post.mockResolvedValueOnce({
      data: blob,
      headers: { 'content-disposition': 'attachment; filename="allye-export-2026-10-26.json"' },
    })
    const result = await accountService.exportData()
    expect(mockApi.post).toHaveBeenCalledWith('/api/account/export', undefined, { responseType: 'blob', skipTeamHeader: true })
    expect(result.blob).toBe(blob)
    expect(result.filename).toBe('allye-export-2026-10-26.json')
  })

  it.each([
    [{}, null],
    [{ 'content-disposition': 'attachment' }, null],
    [{ 'content-disposition': 'attachment; filename="../../evil.sh"' }, null],
    [{ 'content-disposition': 'attachment; filename=export.json' }, 'export.json'],
  ])('filename from %j is %s', async (headers, filename) => {
    mockApi.post.mockResolvedValueOnce({ data: new Blob(['{}']), headers })
    await expect(accountService.exportData()).resolves.toMatchObject({ filename })
  })

  it('rejects an empty blob instead of returning a short file', async () => {
    mockApi.post.mockResolvedValueOnce({ data: new Blob([]), headers: {} })
    await expect(accountService.exportData()).rejects.toThrow()
  })

  it('parses a Blob error body into error.response.data and rethrows the same error', async () => {
    const body = { code: 'EXPORT_RATE_LIMITED', retryAfterSeconds: 120 }
    const error = httpError(429, new Blob([JSON.stringify(body)], { type: 'application/json' }))
    mockApi.post.mockRejectedValueOnce(error)
    await expect(accountService.exportData()).rejects.toBe(error)
    expect(error.response?.data).toEqual(body)
  })

  it('parses a string error body too, and leaves a non-JSON body alone', async () => {
    const parsed = httpError(403, '{"error":{"message":{"code":"REAUTH_REQUIRED"}}}')
    mockApi.post.mockRejectedValueOnce(parsed)
    await expect(accountService.exportData()).rejects.toBe(parsed)
    expect(parsed.response?.data).toEqual({ error: { message: { code: 'REAUTH_REQUIRED' } } })

    const plain = httpError(502, new Blob(['<html>bad gateway</html>']))
    mockApi.post.mockRejectedValueOnce(plain)
    await expect(accountService.exportData()).rejects.toBe(plain)
    expect(plain.response?.data).toBeInstanceOf(Blob)
  })

  it('rejects a network error (no response) as is', async () => {
    const error = new AxiosError('Network Error', 'ERR_NETWORK')
    mockApi.post.mockRejectedValueOnce(error)
    await expect(accountService.exportData()).rejects.toBe(error)
  })
})

describe('accountService.passkeyReauth', () => {
  let device: FakePasskeyDevice
  beforeEach(() => {
    device = installPasskeyDevice()
    mockApi.post.mockResolvedValueOnce({ data: { data: SIGN_IN_OPTIONS } })
  })
  afterEach(() => {
    device.remove()
    mockApi.post.mockReset()
  })

  it('confirms with the proof of the device: the same sign-in goes on with new tokens', async () => {
    localStorage.setItem('access_token', 'old')
    mockApi.post.mockResolvedValueOnce({ data: { data: { accessToken: 'at', refreshToken: 'rt' } } })
    await expect(accountService.passkeyReauth(() => true)).resolves.toEqual({ done: true })
    expect(mockApi.post.mock.calls.map(([url]) => url)).toEqual(['/api/auth/passkeys/confirm/options', '/api/auth/passkeys/confirm/verify'])
    expect(mockApi.post.mock.calls[1][1]).toMatchObject({ requestId: 'request-1' })
    expect([localStorage.getItem('access_token'), localStorage.getItem('refresh_token')]).toEqual(['at', 'rt'])
  })

  it('keeps the tokens of somebody who signed in from another tab meanwhile', async () => {
    workFor(createMockAccessToken('author'))
    localStorage.setItem('access_token', createMockAccessToken('somebody-else'))
    localStorage.setItem('refresh_token', 'theirs')
    mockApi.post.mockResolvedValueOnce({ data: { data: { accessToken: 'at', refreshToken: 'rt' } } })
    await expect(accountService.passkeyReauth(() => true)).rejects.toThrow()
    expect(localStorage.getItem('refresh_token')).toBe('theirs')
    resetSessionTakeoverForTests()
  })

  it('an answer without tokens changes nothing', async () => {
    localStorage.setItem('access_token', 'old')
    mockApi.post.mockResolvedValueOnce({ data: { data: null } })
    await expect(accountService.passkeyReauth(() => true)).rejects.toThrow()
    expect(localStorage.getItem('access_token')).toBe('old')
  })
})

describe('accountService.passwordReauth', () => {
  it('logs in directly and writes the tokens', async () => {
    mockApi.post.mockResolvedValueOnce({ data: { data: { accessToken: 'at', refreshToken: 'rt' } } })
    await expect(accountService.passwordReauth(EMAIL, SECRET)).resolves.toEqual({ done: true })
    expect(mockApi.post).toHaveBeenCalledWith('/api/auth/login', { email: EMAIL, password: SECRET })
    expect(localStorage.getItem('access_token')).toBe('at')
    expect(localStorage.getItem('refresh_token')).toBe('rt')
  })

  it('returns the ticket when MFA is required and writes no tokens', async () => {
    mockApi.post.mockResolvedValueOnce({ data: { data: { mfaRequired: true, mfaEnrolled: true, mfaTicket: 'ticket-1' } } })
    await expect(accountService.passwordReauth(EMAIL, SECRET)).resolves.toEqual({ mfaTicket: 'ticket-1' })
    expect(localStorage.getItem('access_token')).toBeNull()
  })

  it('rejects when the answer carries neither tokens nor a ticket', async () => {
    mockApi.post.mockResolvedValueOnce({ data: { data: { mfaRequired: true } } })
    await expect(accountService.passwordReauth(EMAIL, SECRET)).rejects.toThrow()
  })

  it('never stores the password', async () => {
    mockApi.post.mockResolvedValueOnce({ data: { data: { accessToken: 'at', refreshToken: 'rt' } } })
    await accountService.passwordReauth(EMAIL, SECRET)
    expect(JSON.stringify({ ...localStorage })).not.toContain(SECRET)
  })
})

// ALY-331 AC-14: a password check signs in again, and a sign-in lands in the oldest organization (A), not the open one (B)
describe('a re-check over a session of a newer organization', () => {
  const token = (organization: string, name: string) => createMockAccessToken('u1', name, organization)
  const openB = token('org-b', 'open')
  const landedA = token('org-a', 'landed')
  const stored = () => [localStorage.getItem('access_token'), localStorage.getItem('refresh_token')]
  const signIn = () => mockApi.post.mockResolvedValueOnce({ data: { data: { accessToken: landedA, refreshToken: 'landed-r' } } })
  const taken = vi.fn()
  const signedOut = vi.fn(async () => new Response('{}'))

  beforeEach(() => {
    localStorage.setItem('access_token', openB)
    localStorage.setItem('refresh_token', 'open-r')
    workFor(openB)
    whenTaken(taken)
    vi.stubGlobal('fetch', signedOut)
  })
  afterEach(() => {
    resetSessionTakeoverForTests()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it.each([
    ['a password', async () => { signIn(); await accountService.passwordReauth(EMAIL, SECRET) }],
    ['a code', async () => {
      bridge.mfaComplete.mockResolvedValueOnce({ accessToken: landedA, refreshToken: 'landed-r' })
      await accountService.totpReauth('123456', 'ticket-1')
    }],
  ])('keeps the open organization after %s', async (_name, confirm) => {
    const switched = token('org-b', 'switched')
    vi.spyOn(axios, 'post').mockResolvedValue({ data: { data: { accessToken: switched, refreshToken: 'switched-r' } } })
    await confirm()
    expect(stored()).toEqual([switched, 'switched-r'])
    expect(taken).not.toHaveBeenCalled()
  })

  it('moves the page to where the sign-in landed when the open organization is gone, and confirms nothing', async () => {
    localStorage.setItem('allye_teams_list', 'teams of B')
    localStorage.setItem('allye_current_team_id', 'team-b')
    vi.spyOn(axios, 'post').mockRejectedValue(httpError(404, { error: { message: { code: 'ORGANIZATION_NOT_AVAILABLE' } } }))
    signIn()
    await expect(accountService.passwordReauth(EMAIL, SECRET)).rejects.toThrow()
    expect(stored()).toEqual([landedA, 'landed-r'])
    expect([localStorage.getItem('allye_teams_list'), localStorage.getItem('allye_current_team_id')]).toEqual([null, null])
    expect(taken).toHaveBeenCalledTimes(1)
  })

  it('keeps the open session on any other failure, and ends the new sign-in', async () => {
    const failure = httpError(503, {})
    vi.spyOn(axios, 'post').mockRejectedValue(failure)
    signIn()
    await expect(accountService.passwordReauth(EMAIL, SECRET)).rejects.toBe(failure)
    expect(stored()).toEqual([openB, 'open-r'])
    expect(signedOut).toHaveBeenCalledWith(expect.stringContaining('/api/auth/logout'), expect.objectContaining({ body: JSON.stringify({ token: 'landed-r' }) }))
    expect(taken).not.toHaveBeenCalled()
  })

  it('stores nothing after a sign-out in another tab during the switch', async () => {
    vi.spyOn(axios, 'post').mockImplementation(async () => {
      localStorage.clear()
      return { data: { data: { accessToken: token('org-b', 'switched'), refreshToken: 'switched-r' } } }
    })
    signIn()
    await expect(accountService.passwordReauth(EMAIL, SECRET)).rejects.toThrow()
    expect(stored()).toEqual([null, null])
  })

  it('leaves the organization another tab opened during the switch, and confirms nothing', async () => {
    const openC = token('org-c', 'other-tab')
    vi.spyOn(axios, 'post').mockImplementation(async () => {
      localStorage.setItem('access_token', openC)
      localStorage.setItem('refresh_token', 'other-tab-r')
      return { data: { data: { accessToken: token('org-b', 'switched'), refreshToken: 'switched-r' } } }
    })
    signIn()
    await expect(accountService.passwordReauth(EMAIL, SECRET)).rejects.toThrow()
    expect(stored()).toEqual([openC, 'other-tab-r'])
    expect(taken).toHaveBeenCalledTimes(1)
  })
})

describe('accountService.totpReauth', () => {
  it('with a login ticket: verify then complete, then writes tokens', async () => {
    bridge.mfaVerify.mockResolvedValueOnce(undefined)
    bridge.mfaComplete.mockResolvedValueOnce({ accessToken: 'at2', refreshToken: 'rt2' })
    await expect(accountService.totpReauth('123456', 'ticket-1')).resolves.toEqual({ done: true })
    expect(bridge.mfaVerify).toHaveBeenCalledWith('ticket-1', '123456')
    expect(bridge.mfaComplete).toHaveBeenCalledWith('ticket-1')
    expect(localStorage.getItem('access_token')).toBe('at2')
    expect(localStorage.getItem('refresh_token')).toBe('rt2')
  })

  it('without a ticket: sudo-start, verify, sudo-verify, then writes tokens', async () => {
    bridge.mfaSudoStart.mockResolvedValueOnce('sudo-1')
    bridge.mfaVerify.mockResolvedValueOnce(undefined)
    bridge.mfaSudoVerify.mockResolvedValueOnce({ accessToken: 'at3', refreshToken: 'rt3' })
    await expect(accountService.totpReauth('654321')).resolves.toEqual({ done: true })
    expect(bridge.mfaVerify).toHaveBeenCalledWith('sudo-1', '654321')
    expect(bridge.mfaSudoVerify).toHaveBeenCalledWith('sudo-1')
    expect(localStorage.getItem('access_token')).toBe('at3')
  })

  it('a wrong code rejects and writes no tokens', async () => {
    const error = httpError(401, { code: 'MFA_CODE_INVALID' })
    bridge.mfaSudoStart.mockResolvedValueOnce('sudo-1')
    bridge.mfaVerify.mockRejectedValueOnce(error)
    await expect(accountService.totpReauth('000000')).rejects.toBe(error)
    expect(localStorage.getItem('access_token')).toBeNull()
  })
})
