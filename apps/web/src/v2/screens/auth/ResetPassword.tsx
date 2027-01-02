import { useRef, useState } from 'react'
import { useForm } from 'react-hook-form'
import { Link } from 'react-router-dom'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { PixelIcon } from '@v2/assets'
import { Button, ErrorState, toUserError, type UserError } from '@v2/ui'

import { GENERIC_ERROR_TITLE } from '@/lib/projects/error-messages'
import { useResetPassword } from '@/hooks/use-reset-password'
import { LOGIN_NOTICES, useLinkCredential, useNoReferrer, type LoginNotice } from '@/lib/link-token'

import { AuthField } from './AuthField'
import { AuthScreen, useFrameGuard } from './AuthScreen'
import { PasskeysReminder } from './PasskeysReminder'

// v2 reset password (ALY-77.5, ALY-228, AC-04, AC-13, BR-06, BR-07). Same schema and copy as v1. The
// link token comes from ?t= only, is read once, stripped from the URL
// and redeemed only on submit with {linkToken, newPassword} (P-RESET-13); no referrer is sent from this screen. Deviations: the v1 PasswordStrengthIndicator is
// replaced by the area-local requirement rows of the prototype; a failure shows inline instead of a toast
// (no Toaster on auth routes); "Request New Link" is a link to /forgot-password (no other endpoint).

const resetPasswordSchema = z
  .object({
    password: z
      .string()
      .min(8, 'Password must be at least 8 characters')
      .regex(/[a-zA-Z]/, 'Password must contain at least one letter')
      .regex(/\d/, 'Password must contain at least one number'),
    confirmPassword: z.string(),
  })
  .refine((data) => data.password === data.confirmPassword, {
    message: 'Passwords do not match',
    path: ['confirmPassword'],
  })

type ResetPasswordFormData = z.infer<typeof resetPasswordSchema>

const SPINNER = 12 as const
const ICON = 24 as const
const LOGIN_NOTICE: LoginNotice = { notice: LOGIN_NOTICES.passwordReset }
const RESET_FALLBACK = 'Failed to reset password. The link may have expired.'

interface StateIconProps {
  tone: 'ok' | 'err'
  name: 'mail' | 'check' | 'alert'
}

/** Round status glyph of the message states (check your email, password reset, link expired, account ready). */
export function StateIcon({ tone, name }: StateIconProps) {
  return (
    <div
      aria-hidden="true"
      className={`flex size-ay-52 items-center justify-center rounded-ay-16 ${tone === 'ok' ? 'bg-ay-as text-ay-g' : 'bg-ay-rs text-ay-red'}`}
    >
      <PixelIcon name={name} size={ICON} />
    </div>
  )
}

const REQUIREMENTS = [
  { id: 'length', label: 'At least 8 characters', test: (value: string) => value.length >= 8 },
  { id: 'letter', label: 'One letter', test: (value: string) => /[a-zA-Z]/.test(value) },
  { id: 'number', label: 'One number', test: (value: string) => /\d/.test(value) },
] as const

/** Area-local requirement rows (prototype), same rules as the schema. */
export function PasswordRequirements({ password }: { password: string }) {
  return (
    <ul aria-label="Password requirements" className="m-ay-0 flex list-none flex-col gap-ay-4 p-ay-0">
      {REQUIREMENTS.map((rule) => {
        const met = rule.test(password)
        return (
          <li
            key={rule.id}
            data-met={met}
            className={`flex items-center gap-ay-8 text-ay-sm ${met ? 'text-ay-g' : 'text-ay-m'}`}
          >
            <PixelIcon name={met ? 'check' : 'close'} size={SPINNER} />
            {rule.label}
            <span className="sr-only">{met ? ' (met)' : ' (not met)'}</span>
          </li>
        )
      })}
    </ul>
  )
}

function ResetPasswordFlow() {
  useNoReferrer()
  const { ready, credential } = useLinkCredential()
  const { isLoading, resetPassword } = useResetPassword()
  const inFlight = useRef(false)
  const [done, setDone] = useState(false)
  const [error, setError] = useState<UserError | null>(null)
  const {
    register,
    handleSubmit,
    watch,
    formState: { errors },
  } = useForm<ResetPasswordFormData>({ resolver: zodResolver(resetPasswordSchema) })
  const password = watch('password', '')

  const onSubmit = async (data: ResetPasswordFormData) => {
    if (!credential || inFlight.current) return
    inFlight.current = true
    setError(null)
    try {
      await resetPassword({ credential, password: data.password })
      setDone(true)
    } catch (caught) {
      inFlight.current = false
      const userError = toUserError(caught, { operation: 'reset-password' })
      const generic = !userError || userError.isUnexpected || userError.title === GENERIC_ERROR_TITLE
      setError(generic ? { title: RESET_FALLBACK, isUnexpected: false } : userError)
    }
  }

  if (!ready) return <AuthScreen title="Reset your password" />

  if (!credential) {
    return (
      <AuthScreen
        title="Link expired"
        subtitle="This password reset link has expired or is invalid. Please request a new one."
      >
        <div className="flex flex-col gap-ay-12">
          <StateIcon tone="err" name="alert" />
          <Button asChild>
            <Link to="/forgot-password">Request New Link</Link>
          </Button>
          <Button asChild variant="secondary">
            <Link to="/login">Back to Login</Link>
          </Button>
        </div>
      </AuthScreen>
    )
  }

  if (done) {
    return (
      <AuthScreen
        title="Password reset successfully"
        subtitle="Your password has been updated. You can now sign in with your new password."
      >
        <div className="flex flex-col gap-ay-16">
          <StateIcon tone="ok" name="check" />
          <Button asChild>
            <Link to="/login" state={LOGIN_NOTICE}>
              Go to Login
            </Link>
          </Button>
        </div>
      </AuthScreen>
    )
  }

  return (
    <AuthScreen
      title="Reset your password"
      subtitle="Enter your new password below."
      footer={
        <Link to="/login" className="text-ay-a hover:underline">
          Back to login
        </Link>
      }
    >
      <form noValidate onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-ay-16">
        {error ? <ErrorState variant="inline" error={error} /> : null}
        <div className="flex flex-col gap-ay-8">
          <AuthField
            id="password"
            type="password"
            label="New Password"
            placeholder="••••••••"
            autoComplete="new-password"
            autoFocus
            error={errors.password?.message}
            {...register('password')}
          />
          <PasswordRequirements password={password} />
        </div>
        <AuthField
          id="confirmPassword"
          type="password"
          label="Confirm Password"
          placeholder="••••••••"
          autoComplete="new-password"
          error={errors.confirmPassword?.message}
          {...register('confirmPassword')}
        />
        <PasskeysReminder />
        <Button
          type="submit"
          loading={isLoading}
          leadingIcon={isLoading ? <PixelIcon name="loader" size={SPINNER} className="motion-safe:animate-spin" /> : undefined}
        >
          {isLoading ? 'Resetting...' : 'Reset Password'}
        </Button>
      </form>
    </AuthScreen>
  )
}

export default function ResetPassword() {
  // Token and hash are read only in the non-framed subtree (P-RESET-14).
  const framed = useFrameGuard()
  if (framed) return <AuthScreen title="Reset your password" />
  return <ResetPasswordFlow />
}
