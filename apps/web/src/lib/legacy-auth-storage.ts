// One-time cleanup of Supabase leftovers on the first load of the auth-bridge build (ALY-228, BR-02):
// the temporary MFA tokens in sessionStorage and the supabase-js session in localStorage (sb-<ref>-auth-token).
// Social login no longer uses supabase-js (ALY-228.3), so nothing needs the sb-* keys on any page.
// Storage errors are ignored on purpose.

const MFA_KEYS = ['mfa_supabase_token', 'mfa_supabase_refresh'] as const
const SUPABASE_SESSION_KEY = /^sb-.+-auth-token(-code-verifier)?$/

export function clearLegacySupabaseStorage(): void {
  try {
    for (const key of MFA_KEYS) sessionStorage.removeItem(key)
  } catch {
    // storage unavailable: nothing to clear
  }
  try {
    const stale: string[] = []
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index)
      if (key && SUPABASE_SESSION_KEY.test(key)) stale.push(key)
    }
    for (const key of stale) localStorage.removeItem(key)
  } catch {
    // storage unavailable: nothing to clear
  }
}
