/**
 * Forgot Password Hook
 * Handles password recovery request
 */

import { useState, useCallback } from 'react'
import { useMutation } from '@tanstack/react-query'
import api from '@/services/api'

interface ForgotPasswordRequest {
  email: string
}

interface ForgotPasswordResponse {
  message: string
}

export function useForgotPassword() {
  const [success, setSuccess] = useState(false)

  const mutation = useMutation({
    mutationFn: async (data: ForgotPasswordRequest): Promise<ForgotPasswordResponse> => {
      const response = await api.post<ForgotPasswordResponse>('/api/auth/forgot-password', data)
      return response.data
    },
    onSuccess: () => {
      setSuccess(true)
    },
  })

  const forgotPassword = useCallback(
    async (data: ForgotPasswordRequest) => {
      setSuccess(false)
      return mutation.mutateAsync(data)
    },
    [mutation]
  )

  const resetState = useCallback(() => {
    setSuccess(false)
    mutation.reset()
  }, [mutation])

  return {
    isLoading: mutation.isPending,
    error: mutation.error?.message || null,
    success,
    forgotPassword,
    resetState,
  }
}
