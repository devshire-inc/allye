/**
 * Profile Hook - User Profile State Management
 * Uses auth context for profile data, mutations for updates
 */

import { useMemo } from 'react'
import { useMutation } from '@tanstack/react-query'
import { useAuth } from '@/contexts/auth.context'
import { profileService } from '@/services/profile.service'
import type {
  TProfileData,
} from '@/types/profile.types'

export function useProfile() {
  const { user, tenant, team, isLoading, refreshUser } = useAuth()

  // Map auth context data to TProfileData format
  const profile = useMemo<TProfileData | null>(() => {
    if (!user || !tenant || !team) return null
    return {
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        type: (user.type as 'individual' | 'enterprise') || 'individual',
        status: (user.status as 'active' | 'inactive' | 'pending') || 'active',
        language: (user.language as 'en-US' | 'es-ES' | 'pt-BR') || 'en-US',
        metadata: user.metadata || '',
        created_at: user.created_at || '',
        updated_at: user.updated_at || '',
      },
      tenant: {
        id: tenant.id,
        name: tenant.name,
        type: tenant.type as 'individual' | 'enterprise',
        plan: {
          id: tenant.plan?.id || '',
          name: tenant.plan?.name || 'Free',
          type: (tenant.plan?.type as 'free' | 'paid') || 'free',
        },
      },
      team: {
        id: team.id,
        name: team.name,
        description: team.description,
      },
    }
  }, [user, tenant, team])

  const updateProfileMutation = useMutation({
    mutationFn: profileService.updateProfile,
    onSuccess: () => {
      refreshUser()
    },
  })

  const changePasswordMutation = useMutation({
    mutationFn: profileService.changePassword,
  })

  const updateLanguageMutation = useMutation({
    mutationFn: profileService.updateLanguage,
    onSuccess: () => {
      refreshUser()
    },
  })

  return {
    profile,
    loading: isLoading,
    error: null,
    updating:
      updateProfileMutation.isPending ||
      changePasswordMutation.isPending ||
      updateLanguageMutation.isPending,
    getProfile: refreshUser,
    updateProfile: updateProfileMutation.mutateAsync,
    changePassword: changePasswordMutation.mutateAsync,
    updateLanguage: updateLanguageMutation.mutateAsync,
  }
}
