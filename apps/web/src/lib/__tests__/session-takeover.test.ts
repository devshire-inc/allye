import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockAccessToken } from '@/test/mocks/factories'
import { atTheStop, isElsewhere, isOthers, loadPageAgain, onSignInPage, organizationOf, personOf, resetSessionTakeoverForTests, stopRequests, workFor } from '../session-takeover'

const original = window.location
const location = { href: '', pathname: '', reload: vi.fn(), hash: '' }

beforeEach(() => {
  vi.clearAllMocks()
  Object.assign(location, { href: '', pathname: '', hash: '' })
  resetSessionTakeoverForTests()
  Object.defineProperty(window, 'location', { value: location, writable: true, configurable: true })
})
afterEach(() => {
  delete (window as { electronAPI?: unknown }).electronAPI
  Object.defineProperty(window, 'location', { value: original, writable: true, configurable: true })
})

describe('loadPageAgain', () => {
  it('opens the path on the web, or reloads where it is', () => {
    loadPageAgain('/projects')
    expect(location.href).toBe('/hq/projects')
    loadPageAgain()
    expect(location.reload).toHaveBeenCalledTimes(1)
  })

  it('reloads the one local file of the desktop app, with the path in the hash', () => {
    ;(window as { electronAPI?: unknown }).electronAPI = {}
    loadPageAgain('/projects')
    expect(location.href).toBe('')
    expect(location.hash).toBe('/projects')
    expect(location.reload).toHaveBeenCalledTimes(1)
  })
})

describe('onSignInPage', () => {
  it.each([
    ['web', '/hq/login', '', true],
    ['web', '/hq/projects', '#/login', false],
    ['desktop', '/opt/allye/index.html', '#/login', true],
    ['desktop', '/opt/allye/index.html', '#/login?reason=password_changed', true],
    ['desktop', '/opt/allye/index.html', '#/projects?from=/login', false],
  ])('reads the address of the %s app: %s%s', (app, pathname, hash, expected) => {
    if (app === 'desktop') (window as { electronAPI?: unknown }).electronAPI = {}
    Object.assign(location, { pathname, hash })
    expect(onSignInPage()).toBe(expected)
  })
})

describe('the stop', () => {
  it('lets each editor keep its text, once, also one that asks too late', () => {
    const [kept, released, late] = [vi.fn(), vi.fn(), vi.fn()]
    atTheStop(kept)
    atTheStop(released)()
    stopRequests()
    stopRequests()
    atTheStop(late)
    expect(kept).toHaveBeenCalledTimes(1)
    expect(released).not.toHaveBeenCalled()
    expect(late).toHaveBeenCalledTimes(1)
  })

  it('loads again when the browser brings the stopped page back', () => {
    stopRequests()
    const shown = new Event('pageshow')
    Object.assign(shown, { persisted: true })
    window.dispatchEvent(shown)
    expect(location.reload).toHaveBeenCalled()
  })
})

it('tells a session of another organization from one of another person (ALY-331)', () => {
  const token = (person: string, organization?: string) => createMockAccessToken(person, 'x', organization)
  workFor(token('u1', 'org-b'))
  expect(organizationOf(token('u1', 'org-b'))).toBe('org-b')
  expect([token('u1', 'org-b'), token('u1', 'org-a'), token('u1'), token('u2', 'org-b'), null].map(isElsewhere)).toEqual([false, true, true, true, false])
  expect(isOthers(token('u1', 'org-a'))).toBe(false)
})

it('reads the person of a token, and nothing from one it cannot read', () => {
  expect(personOf(createMockAccessToken('u1'))).toBe('u1')
  expect(personOf('not-a-token')).toBeUndefined()
  expect(personOf('')).toBeUndefined()
})
