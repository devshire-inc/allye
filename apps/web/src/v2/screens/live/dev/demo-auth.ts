import type api from '@/services/api'
import type { ProfileResponse } from '@/types/auth'

// The profile the Live demo harness signs in with (ALY-291.7): fake values only, so the real re-authentication prompt can
// open there (it reads the account from the auth context). `hasPassword` is true and there is no second factor: the password step. Dev harness only.

export const DEMO_PROFILE: ProfileResponse = {
  user: { id: '00000000-0000-4000-8000-0000000000a1', email: 'demo@example.test', name: 'Demo' },
  tenant: { id: '00000000-0000-4000-8000-0000000000b1', name: 'Demo', type: 'team' },
  teams: [{ id: '00000000-0000-4000-8000-0000000000c1', name: 'Demo', role: 'owner' }],
  team: { id: '00000000-0000-4000-8000-0000000000c1', name: 'Demo' },
  permissions: [],
  hasPassword: true,
  authProviders: [],
}

/** The provider reads the profile only when a session is stored; this value is fake and is never sent anywhere. */
export const DEMO_TOKEN = 'demo-not-a-token'

/** The profile read answers with `DEMO_PROFILE` (`socialOnly`: no password, the prompt offers a code by e-mail); there is no second factor; any other read fails at once, so nothing goes to the network. */
export function stubDemoAuth(client: Pick<typeof api, 'get'>, options: { socialOnly?: boolean } = {}): void {
  const profile = options.socialOnly === true ? { ...DEMO_PROFILE, hasPassword: false } : DEMO_PROFILE
  localStorage.setItem('access_token', DEMO_TOKEN)
  client.get = (async (url: string) => {
    if (url === '/api/auth/profile') return { data: { data: profile } }
    if (url === '/api/auth/mfa/status') return { data: { data: { enrolled: false } } }
    throw new Error(`The Live demo has no answer for ${url}`)
  }) as typeof api.get
}
