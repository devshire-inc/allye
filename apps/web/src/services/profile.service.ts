/**
 * Profile Service - User Profile Management
 * Allye Architecture: Service for managing user profile data
 */

import api from './api'
import type {
  TProfileData,
  TUpdateProfileRequest,
  TChangePasswordRequest,
  TUpdateLanguageRequest
} from '@/types/profile.types'

export const profileService = {
  /**
   * Get complete user profile
   */
  async getProfile(): Promise<TProfileData> {
    const response = await api.get<{ data: TProfileData }>('/api/auth/profile')
    return response.data.data ?? response.data as unknown as TProfileData
  },

  /**
   * Update user profile
   */
  async updateProfile(profileData: TUpdateProfileRequest): Promise<{ message: string; user: unknown }> {
    const { language, ...profileDataWithoutLanguage } = profileData

    // 1. Update profile (name and metadata)
    const response = await api.patch<{ data: { message: string; user: unknown } }>('/api/auth/profile', profileDataWithoutLanguage)

    // 2. If language was provided, update it separately
    if (language) {
      try {
        await profileService.updateLanguage({ language })
      } catch {
        // Don't fail the main operation if language update fails
      }
    }

    return response.data.data ?? response.data as unknown as { message: string; user: unknown }
  },

  /**
   * Change user password
   */
  async changePassword(passwordData: TChangePasswordRequest): Promise<{ message: string }> {
    const response = await api.post<{ data: { message: string } }>('/api/auth/change-password', passwordData)
    return response.data.data ?? response.data as unknown as { message: string }
  },

  /**
   * Update user language
   */
  async updateLanguage(languageData: TUpdateLanguageRequest): Promise<{ message: string; user: unknown }> {
    const response = await api.patch<{ data: { message: string; user: unknown } }>('/api/auth/language', languageData)
    return response.data.data ?? response.data as unknown as { message: string; user: unknown }
  },
}
