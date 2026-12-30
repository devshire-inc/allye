import { useEffect, useRef, useState } from 'react'
import { useForm } from 'react-hook-form'
import { Link } from 'react-router-dom'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { PixelIcon } from '@v2/assets'
import { Button, ErrorState, type UserError } from '@v2/ui'

import { landingUrl } from '@/lib/landing-url'
import { useNoReferrer } from '@/lib/link-token'

import { useCreateAccount, type LinkError } from './hooks/use-create-account'
import { AuthField } from './AuthField'
import { AuthScreen, useFrameGuard } from './AuthScreen'
import { PasswordRequirements } from './ResetPassword'
import { TermsCheckbox } from './TermsCheckbox'

// v2 create account (ALY-248.2, AC-01, AC-02, AC-04, AC-13, AC-14, AC-15, BR-01, BR-02, BR-03, BR-09, BR-10).
// The access link is read from the URL fragment by useCreateAccount (cleared before any request). Failures
// are inline (ErrorState or field errors) and never raise a transient notification. No gate rule, wave cap or queue position is shown.

const createAccountSchema = z
  .object({
    name: z.string().trim().min(1, 'Enter your name').max(100, 'Name must be at most 100 characters'),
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

type CreateAccountFormData = z.infer<typeof createAccountSchema>

const SMALL = 12 as const
const TERMS_ID = 'create-account-terms'

type FocusTarget = { kind: 'terms' | 'error'; n: number }

function inline(message: string): UserError {
  return { title: message, isUnexpected: false }
}

function LinkProblem({ linkError, onRetry }: { linkError: LinkError; onRetry: () => void }) {
  return (
    <AuthScreen title="Create your account">
      <div className="flex flex-col gap-ay-16">
        <ErrorState variant="inline" error={inline(linkError.message)} onRetry={linkError.kind === 'retry' ? onRetry : undefined} />
        {linkError.kind === 'expired' ? (
          <Button asChild>
            <a href={landingUrl('/')}>Request a new access link</a>
          </Button>
        ) : null}
        {linkError.kind === 'signin' ? (
          <Button asChild>
            <Link to="/login">Go to Login</Link>
          </Button>
        ) : null}
      </div>
    </AuthScreen>
  )
}

function CreateAccountFlow() {
  useNoReferrer()
  const { status, info, linkError, pending, submitError, termsError, submit, retry } = useCreateAccount()
  const [accepted, setAccepted] = useState(false)
  const {
    register,
    handleSubmit,
    watch,
    formState: { errors, isValid },
  } = useForm<CreateAccountFormData>({ resolver: zodResolver(createAccountSchema), mode: 'onChange' })
  const password = watch('password', '')
  const [focusTarget, setFocusTarget] = useState<FocusTarget | null>(null)
  const submitErrorRef = useRef<HTMLDivElement>(null)

  // AC-13: after a failed submit, focus the first error target (terms checkbox, else the inline error).
  useEffect(() => {
    if (!focusTarget) return
    if (focusTarget.kind === 'terms') document.getElementById(TERMS_ID)?.focus()
    else submitErrorRef.current?.focus()
  }, [focusTarget])

  if (status === 'link-error' && linkError) return <LinkProblem linkError={linkError} onRetry={retry} />
  if (status === 'inspecting' || !info) {
    return (
      <AuthScreen title="Create your account">
        <p role="status" className="m-ay-0 flex items-center gap-ay-8 text-ay-sm text-ay-m">
          <PixelIcon name="loader" size={SMALL} className="motion-safe:animate-spin" />
          Checking your link...
        </p>
      </AuthScreen>
    )
  }

  const firstError = errors.name?.message ?? errors.password?.message ?? errors.confirmPassword?.message
  const canSubmit = isValid && accepted && !pending && status === 'ready'

  return (
    <AuthScreen
      title="Create your account"
      subtitle="Your access is ready. Choose a name and a password."
      footer={
        <Link to="/login" className="text-ay-a hover:underline">
          Back to login
        </Link>
      }
    >
      <form
        noValidate
        onSubmit={handleSubmit(async (data) => {
          if (!accepted) return
          const outcome = await submit(data.name.trim(), data.password)
          if (outcome === 'terms') setAccepted(false)
          if (outcome === 'terms' || outcome === 'error') {
            setFocusTarget((prev) => ({ kind: outcome === 'terms' ? 'terms' : 'error', n: (prev?.n ?? 0) + 1 }))
          }
        })}
        className="flex flex-col gap-ay-16"
      >
        {firstError ? (
          <p role="alert" className="sr-only">
            Check the form: {firstError}
          </p>
        ) : null}
        {submitError ? (
          <div ref={submitErrorRef} tabIndex={-1} className="outline-none">
            <ErrorState variant="inline" error={inline(submitError)} />
          </div>
        ) : null}
        <AuthField
          id="email"
          type="email"
          label="Email"
          autoComplete="email"
          readOnly
          value={info.email}
        />
        <AuthField
          id="name"
          label="Name"
          placeholder="Your name"
          autoComplete="name"
          autoFocus
          error={errors.name?.message}
          {...register('name')}
        />
        <div className="flex flex-col gap-ay-8">
          <AuthField
            id="password"
            type="password"
            label="Password"
            placeholder="••••••••"
            autoComplete="new-password"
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
        <TermsCheckbox id={TERMS_ID} checked={accepted} onCheckedChange={setAccepted} disabled={pending} error={termsError} />
        <Button
          type="submit"
          disabled={!canSubmit}
          loading={pending}
          leadingIcon={pending ? <PixelIcon name="loader" size={SMALL} className="motion-safe:animate-spin" /> : undefined}
        >
          {pending ? 'Creating account...' : 'Create account'}
        </Button>
      </form>
    </AuthScreen>
  )
}

export default function CreateAccount() {
  // Framed: neutral notice only, before the fragment is read.
  const framed = useFrameGuard()
  if (framed) return <AuthScreen title="Create your account" />
  return <CreateAccountFlow />
}
