import { AxiosError, CanceledError } from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ post: vi.fn() }))
vi.mock('@/services/api', () => ({ api: { post: mocks.post }, default: { post: mocks.post } }))

import { askSignInCode, codeStepEmail, openSignInRequests, setCodeStep, verifySignInCode } from '../sign-in-code'
import { forgetSignInCodes } from '@/lib/sign-in-code-store'

const MINUTE = 60_000
const yes = () => true
const ids = (email: string) => openSignInRequests(email).map(({ requestId }) => requestId)

function refused(status: number, message: unknown, body = {}): AxiosError {
  const config = { headers: {}, data: JSON.stringify(body) } as never
  return new AxiosError('Request failed', 'ERR_BAD_REQUEST', config, undefined, { status, statusText: '', data: { error: { statusCode: status, message } }, headers: {}, config })
}
const invalid = () => refused(401, { code: 'CODE_INVALID', message: 'x' })

async function ask(email: string, requestId: string) {
  mocks.post.mockResolvedValueOnce({ data: { data: { requestId, expiresAt: '2026-01-01T00:00:00.000Z' } } })
  await askSignInCode(email, yes)
}
/** The requests the code was tried with. */
const tried = () => mocks.post.mock.calls.filter(([path]) => path === '/api/auth/code/verify').map(([, body]) => (body as { requestId: string }).requestId)

describe('sign-in with a code by e-mail', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-10-01T12:00:00Z') })
    mocks.post.mockReset()
    forgetSignInCodes()
  })
  afterEach(() => vi.useRealTimers())

  it('asks and verifies with credentials, and sends the invite link token only when there is one', async () => {
    await ask('ana@b.co', 'r1')
    expect(mocks.post).toHaveBeenLastCalledWith('/api/auth/code', { email: 'ana@b.co' }, { withCredentials: true })
    mocks.post.mockResolvedValueOnce({ data: { data: { accessToken: 'a', refreshToken: 'r' } } })
    await expect(verifySignInCode({ email: 'ana@b.co', code: '01234567' }, yes)).resolves.toEqual({ accessToken: 'a', refreshToken: 'r' })
    expect(mocks.post).toHaveBeenLastCalledWith('/api/auth/code/verify', { requestId: 'r1', code: '01234567' }, { withCredentials: true })
    await ask('ana@b.co', 'r2')
    mocks.post.mockResolvedValueOnce({ data: { data: { joinPass: 'jp' } } })
    await verifySignInCode({ email: 'ana@b.co', code: '01234567', inviteLinkToken: 'lt' }, yes)
    expect(mocks.post.mock.lastCall?.[1]).toEqual({ requestId: 'r2', code: '01234567', inviteLinkToken: 'lt' })
  })

  it('keeps the last three requests of each address for ten minutes, and the step only while a request is open', async () => {
    for (const id of ['r1', 'r2', 'r3', 'r4']) {
      await ask('Ana@b.co', id)
      vi.advanceTimersByTime(MINUTE)
    }
    await ask('bob@b.co', 'b1')
    setCodeStep('Ana@b.co')
    expect(ids('ana@b.co ')).toEqual(['r4', 'r3', 'r2'])
    expect(ids('bob@b.co')).toEqual(['b1'])
    vi.advanceTimersByTime(8 * MINUTE)
    expect(ids('ana@b.co')).toEqual(['r4'])
    expect(codeStepEmail()).toBe('Ana@b.co')
    vi.advanceTimersByTime(MINUTE)
    expect(codeStepEmail()).toBeNull()
    expect(JSON.stringify({ ...sessionStorage })).not.toMatch(/ana@/i)
    vi.advanceTimersByTime(MINUTE)
    expect(ids('bob@b.co')).toEqual([])
    expect(sessionStorage.length).toBe(0)
  })

  it('keeps nothing of an answer nobody waits for, nor of a malformed one', async () => {
    mocks.post.mockResolvedValueOnce({ data: { data: { requestId: 'r1' } } })
    await askSignInCode('ana@b.co', () => false)
    mocks.post.mockResolvedValueOnce({ data: '<html>' })
    await expect(askSignInCode('ana@b.co', yes)).rejects.toThrow('Malformed')
    expect(ids('ana@b.co')).toEqual([])
  })

  it('tries the code once with each open request, the newest first, and an accepted code ends them all', async () => {
    for (const id of ['r1', 'r2', 'r3']) await ask('ana@b.co', id)
    await ask('bob@b.co', 'b1')
    mocks.post.mockRejectedValueOnce(invalid()).mockRejectedValueOnce(invalid()).mockResolvedValueOnce({ data: { data: { mfaRequired: true } } })
    await expect(verifySignInCode({ email: 'ana@b.co', code: '01234567' }, yes)).resolves.toEqual({ mfaRequired: true })
    expect(tried()).toEqual(['r3', 'r2', 'r1'])
    expect(sessionStorage.length).toBe(0)
  })

  it('a code no request knows is refused after one try each, and the requests stay', async () => {
    for (const id of ['r1', 'r2']) await ask('ana@b.co', id)
    mocks.post.mockImplementation((_path, body) => Promise.reject(refused(401, { code: 'CODE_INVALID' }, body)))
    await expect(verifySignInCode({ email: 'ana@b.co', code: '01234567' }, yes)).rejects.toMatchObject({ response: { status: 401 } })
    expect(tried()).toEqual(['r2', 'r1'])
    expect(ids('ana@b.co')).toEqual(['r2', 'r1'])
  })

  it('stops at a limit, and when another sign-in took over', async () => {
    for (const id of ['r1', 'r2']) await ask('ana@b.co', id)
    const limited = refused(429, { code: 'CODE_RATE_LIMITED' })
    mocks.post.mockRejectedValueOnce(limited)
    await expect(verifySignInCode({ email: 'ana@b.co', code: '01234567' }, yes)).rejects.toBe(limited)
    expect(tried()).toEqual(['r2'])
    let wanted = true
    mocks.post.mockImplementationOnce(() => {
      wanted = false
      return Promise.reject(invalid())
    })
    await expect(verifySignInCode({ email: 'ana@b.co', code: '01234567' }, () => wanted)).rejects.toBeInstanceOf(CanceledError)
    expect(tried()).toEqual(['r2', 'r2'])
  })

  it.each([
    [403, { code: 'INVITE_PENDING' }, []],
    [401, 'User not found or inactive', []],
    [503, { code: 'AUTH_UNAVAILABLE' }, []],
    [500, 'Internal Server Error', ['r1']],
  ])('after %i %j the requests left are %j', async (status, message, left) => {
    await ask('ana@b.co', 'r1')
    await ask('bob@b.co', 'b1')
    mocks.post.mockRejectedValueOnce(refused(status, message))
    await expect(verifySignInCode({ email: 'ana@b.co', code: '01234567' }, yes)).rejects.toBeInstanceOf(AxiosError)
    expect(ids('ana@b.co')).toEqual(left)
    expect(ids('bob@b.co')).toEqual(['b1'])
  })

  it('sends nothing when every request expired, and no failure carries the code or the address', async () => {
    await expect(verifySignInCode({ email: 'ana@b.co', code: '01234567' }, yes)).rejects.toMatchObject({
      response: { status: 401, data: { error: { message: { code: 'CODE_INVALID' } } } },
    })
    expect(mocks.post).not.toHaveBeenCalled()
    mocks.post.mockRejectedValueOnce(refused(429, 'x', { email: 'ana@b.co' }))
    const asked = (await askSignInCode('ana@b.co', yes).catch((error: unknown) => error)) as AxiosError
    await ask('ana@b.co', 'r1')
    mocks.post.mockRejectedValueOnce(refused(500, 'x', { requestId: 'r1', code: '01234567' }))
    const entered = (await verifySignInCode({ email: 'ana@b.co', code: '01234567' }, yes).catch((error: unknown) => error)) as AxiosError
    for (const error of [asked, entered]) {
      expect(error.config?.data).toBeUndefined()
      expect(error.response?.config.data).toBeUndefined()
    }
  })

  it('works without the tab storage, in memory', async () => {
    const broken = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied')
    })
    await ask('ana@b.co', 'r1')
    expect(ids('ana@b.co')).toEqual(['r1'])
    broken.mockRestore()
  })

  it.each(['{', 'null', '{"step":"ana@b.co","addresses":[{"email":"ana@b.co","requests":[{}]}]}'])('ignores a damaged entry %s', (raw) => {
    sessionStorage.setItem('allye_sign_in_code', raw)
    expect(codeStepEmail()).toBeNull()
    expect(ids('ana@b.co')).toEqual([])
  })
})
