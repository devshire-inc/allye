/**
 * Reset Password Hook
 * Redeems a recovery link with the new password (ALY-228): the API link token.
 */

import { useState, useCallback } from 'react'
import { useMutation } from '@tanstack/react-query'
import { redeemLink } from '@/lib/api/auth-bridge'

interface ResetPasswordRequest {
  credential: string
  password: string
}

interface ResetPasswordResponse {
  message: string
}

export function useResetPassword() {
  const [success, setSuccess] = useState(false)

  const mutation = useMutation({
    mutationFn: async ({ credential, password }: ResetPasswordRequest): Promise<ResetPasswordResponse> =>
      redeemLink('reset-password', { linkToken: credential, password }),
    onSuccess: () => {
      setSuccess(true)
    },
  })

  const resetPassword = useCallback(
    async (data: ResetPasswordRequest) => {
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
    resetPassword,
    resetState,
  }
}
