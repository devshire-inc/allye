import { useState } from 'react'
import { useForm } from 'react-hook-form'
import { Link } from 'react-router-dom'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { PixelIcon } from '@v2/assets'
import { Button, ErrorState, toUserError, type UserError } from '@v2/ui'

import { GENERIC_ERROR_TITLE } from '@/lib/projects/error-messages'
import { EmailSchema } from '@/lib/schemas'
import { useForgotPassword } from '@/hooks/use-forgot-password'

import { AuthField } from './AuthField'
import { AuthScreen, useFrameGuard } from './AuthScreen'
import { StateIcon } from './ResetPassword'

// v2 forgot password (ALY-77.5, AC-04, AC-13, BR-06). Same schema, request (shared v1 hook, POST
// /api/auth/forgot-password) and copy as v1. Deviations: a coded server message
// is shown on screen and never the success state (v1 swallowed it); a failure without a server message
// shows the v1 generic copy inline instead of a toast (no Toaster is mounted on auth routes).
// Not rendered (no API support): "Resend email" / "Request new link" buttons; the link goes back to login.

const forgotPasswordSchema = z.object({
  email: z.string().email('Please enter a valid email address').pipe(EmailSchema),
})

type ForgotPasswordFormData = z.infer<typeof forgotPasswordSchema>

const SPINNER = 12 as const
const CONNECTION_COPY = 'Something went wrong. Please check your connection and try again.'

function ForgotPasswordFlow() {
  const { isLoading, success, forgotPassword } = useForgotPassword()
  const [error, setError] = useState<UserError | null>(null)
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<ForgotPasswordFormData>({ resolver: zodResolver(forgotPasswordSchema) })

  const onSubmit = async (data: ForgotPasswordFormData) => {
    setError(null)
    try {
      await forgotPassword({ email: data.email })
    } catch (caught) {
      const userError = toUserError(caught, { operation: 'forgot-password' })
      const generic = !userError || userError.isUnexpected || userError.title === GENERIC_ERROR_TITLE
      setError(generic ? { title: CONNECTION_COPY, isUnexpected: false } : userError)
    }
  }

  if (success) {
    return (
      <AuthScreen
        title="Check your email"
        subtitle="We've sent password reset instructions to your email address. Please check your inbox and spam folder."
      >
        <div className="flex flex-col gap-ay-16">
          <StateIcon tone="ok" name="mail" />
          <p className="m-ay-0 rounded-ay-12 border border-ay-b bg-ay-p px-ay-14 py-ay-12 text-ay-md text-ay-m">
            Didn't receive the email? Check your spam folder or try again with a different email address.
          </p>
          <Button asChild variant="secondary">
            <Link to="/login">Back to Login</Link>
          </Button>
        </div>
      </AuthScreen>
    )
  }

  return (
    <AuthScreen
      title="Forgot your password?"
      subtitle="No worries! Enter your email and we'll send you reset instructions."
      footer={
        <Link to="/login" className="text-ay-a hover:underline">
          Back to login
        </Link>
      }
    >
      <form noValidate onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-ay-16">
        {error ? <ErrorState variant="inline" error={error} /> : null}
        <AuthField
          id="email"
          type="email"
          label="Email"
          placeholder="you@example.com"
          autoComplete="email"
          autoFocus
          error={errors.email?.message}
          {...register('email')}
        />
        <Button
          type="submit"
          loading={isLoading}
          leadingIcon={isLoading ? <PixelIcon name="loader" size={SPINNER} className="motion-safe:animate-spin" /> : undefined}
        >
          {isLoading ? 'Sending...' : 'Send Instructions'}
        </Button>
      </form>
    </AuthScreen>
  )
}

export default function ForgotPassword() {
  // The hook is mounted only in the non-framed subtree.
  const framed = useFrameGuard()
  if (framed) return <AuthScreen title="Forgot your password?" />
  return <ForgotPasswordFlow />
}
