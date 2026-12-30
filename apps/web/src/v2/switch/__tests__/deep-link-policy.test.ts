// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { isAllowedDeepLink } from '../deep-link-policy'

describe('isAllowedDeepLink', () => {
  it.each([
    ['allye://projects', '/projects'],
    ['allye://projects/ALY', '/projects/ALY'],
    ['allye://projects/ALY/specs/ALY-71', '/projects/ALY/specs/ALY-71'],
    ['allye://projects/ALY/tasks/ALY-71.12/', '/projects/ALY/tasks/ALY-71.12'],
    ['ALLYE://my-work', '/my-work'],
    ['allye://todos?filter=open', '/todos?filter=open'],
    ['allye://skills/abc-123', '/skills/abc-123'],
    ['allye://', '/'],
    ['allye://settings#section', '/settings'],
  ])('allows %s', (url, path) => {
    expect(isAllowedDeepLink(url)).toEqual({ path })
  })

  it.each([
    'allye://projects/../login',
    'allye://projects/%2e%2e/team',
    'allye://projects/%2E%2E/team',
    'allye://projects/%252e%252e/team',
    'allye://projects/a%2fb',
    'allye://projects/a%5Cb',
    'allye:////evil.com',
    'allye:///projects',
    'allye://projects//x',
    'allye://evil.com/path',
    'allye://projects\\..\\x',
    'javascript:alert(1)',
    'allye:javascript:alert(1)',
    'https://example.com/projects',
    'file:///etc/passwd',
    'allye://unknown-area/x',
    'allye://projects/a\u0000b',
    'allye://projects/a%00b',
    'allye://projects/a\nb',
    'allye://auth/callback',
    'allye://auth/callback#access_token=x',
    'allye://login',
    'allye://reset-password',
    'allye://oauth/consent',
    'allye://create-account',
    'allye://create-account#token=abc',
    'allye://redeem-invite',
    'allye://projects?token=abc',
    'allye://projects?code=abc',
    'allye://projects?Refresh_Token=abc',
    'allye://projects#access_token=x&refresh_token=y',
    'allye://projects#code=abc',
    '',
  ])('rejects %j', (url) => {
    expect(isAllowedDeepLink(url)).toBeNull()
  })

  it('rejects non-string input', () => {
    expect(isAllowedDeepLink(undefined as unknown as string)).toBeNull()
  })
})
