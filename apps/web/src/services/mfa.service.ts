import api from './api'
import type { MfaStatus } from '@/types/auth'

// Legacy MFA endpoints (status, disable, admin reset). The ticket-based flow (setup, verify, complete,
// sudo) lives in lib/api/auth-bridge.ts (ALY-228): no Supabase token is sent from here.
export const mfaService = {
  async getStatus(): Promise<MfaStatus> {
    const response = await api.get<{ data: MfaStatus }>('/api/auth/mfa/status')
    return response.data.data
  },

  /** Without a password the API wants a second step at most 5 minutes old, which a passkey gives. */
  async disable(password?: string): Promise<void> {
    await api.delete('/api/auth/mfa/factor', { data: password === undefined ? {} : { password } })
  },

  async adminReset(userId: string): Promise<void> {
    await api.post('/api/auth/mfa/admin-reset', { userId })
  },
}
