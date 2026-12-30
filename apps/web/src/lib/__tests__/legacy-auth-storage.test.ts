import { beforeEach, describe, expect, it } from 'vitest'

import { clearLegacySupabaseStorage } from '../legacy-auth-storage'

describe('clearLegacySupabaseStorage', () => {
  beforeEach(() => {
    sessionStorage.clear()
    localStorage.clear()
    sessionStorage.setItem('mfa_supabase_token', 'a')
    sessionStorage.setItem('mfa_supabase_refresh', 'b')
    sessionStorage.setItem('other', 'keep')
    localStorage.setItem('sb-abcd-auth-token', '{}')
    localStorage.setItem('sb-abcd-auth-token-code-verifier', 'v')
    localStorage.setItem('access_token', 'api')
    localStorage.setItem('sb-notes', 'keep')
  })

  it('removes the MFA tokens and the supabase session keys, nothing else', () => {
    clearLegacySupabaseStorage()
    expect(sessionStorage.getItem('mfa_supabase_token')).toBeNull()
    expect(sessionStorage.getItem('mfa_supabase_refresh')).toBeNull()
    expect(localStorage.getItem('sb-abcd-auth-token')).toBeNull()
    expect(localStorage.getItem('sb-abcd-auth-token-code-verifier')).toBeNull()
    expect(sessionStorage.getItem('other')).toBe('keep')
    expect(localStorage.getItem('access_token')).toBe('api')
    expect(localStorage.getItem('sb-notes')).toBe('keep')
  })

  it('runs on every page, including the OAuth return page', () => {
    window.history.replaceState({}, '', '/hq/auth/callback')
    clearLegacySupabaseStorage()
    expect(localStorage.getItem('sb-abcd-auth-token')).toBeNull()
    window.history.replaceState({}, '', '/')
  })
})
