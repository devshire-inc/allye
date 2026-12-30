/**
 * Modules Service - Allye Service
 * Allye Architecture: Service for managing available modules
 */

import api from './api'

export interface TModule {
  id: string
  name: string
  description: string
  allowed_actions?: string[]
}

export interface TModulesResponse {
  message: string
  modules: TModule[]
}

export const modulesService = {
  /**
   * Get all available modules for permissions
   */
  async getAvailableModules(): Promise<TModule[]> {
    try {
      const response = await api.get<{ data: TModulesResponse }>('/api/access-groups/available/modules')
      const modules = response.data.data?.modules ?? (response.data as unknown as TModulesResponse)?.modules ?? []
      return modules
    } catch (error) {
      console.error('Error fetching available modules:', error)
      throw error
    }
  },
}
