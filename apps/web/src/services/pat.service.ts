/**
 * PAT Service - API calls for Personal Access Tokens
 */

import api from './api'
import type { TPat, TCreatePatRequest, TCreatePatResponse } from '@/types/pat.types'

export const patService = {
  async list(): Promise<TPat[]> {
    const response = await api.get<{ data: TPat[] }>('/api/auth/pat')
    return response.data.data
  },

  async create(data: TCreatePatRequest): Promise<TCreatePatResponse> {
    const response = await api.post<{ data: TCreatePatResponse } | TCreatePatResponse>('/api/auth/pat', data)
    const result = (response.data as { data: TCreatePatResponse }).data ?? response.data
    return result as TCreatePatResponse
  },

  async revoke(id: string): Promise<void> {
    await api.delete(`/api/auth/pat/${id}`)
  },
}
