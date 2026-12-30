import { useState } from 'react'
import { useForm } from 'react-hook-form'
import { Link, useNavigate } from 'react-router-dom'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { PixelIcon } from '@v2/assets'
import { Button, ErrorState, type UserError } from '@v2/ui'

import type { LegalVersions } from '@/lib/api/legal'
import { useNoReferrer } from '@/lib/link-token'
import { GENERIC_ERROR_TITLE } from '@/lib/projects/error-messages'

import { useAcceptInvite, type SubmitOutcome } from './hooks/use-accept-invite'
import { useLegalVersions } from './hooks/use-legal-versions'
import { TERMS_LOAD_FAILED_MESSAGE } from './lib/terms-error'
import { AuthField } from './AuthField'
import { AuthScreen, useFrameGuard } from './AuthScreen'
import { TermsCheckbox } from './TermsCheckbox'
import { PasswordRequirements, StateIcon } from './ResetPassword'

// v2 accept invite (ALY-77.6, ALY-228, AC-05, AC-13). Same schema and copy as v1. The hook reads
// ?t=, strips it from the URL and redeems only on submit. Deviations: the v1
// PasswordStrengthIndicator is replaced by area-local requirement rows (as in the prototype); a failure
// shows inline through ErrorState (no Toaster on auth routes).
// ALY-332 AC-08: the page names the organization and shows the step that applies: the password form for a new account,
// "Sign in to join" or "Join" for a person who already has one. It joins only on a click.

const acceptInviteSchema = z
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

type AcceptInviteFormData = z.infer<typeof acceptInviteSchema>

const SMALL = 12 as const
const TERMS_LOAD_ERROR: UserError = { title: TERMS_LOAD_FAILED_MESSAGE, isUnexpected: false }
const ACTIVATE_FALLBACK = 'Failed to activate account. Please try again or request a new invite.'
const JOIN_FALLBACK = 'We could not add you to the organization. Try again.'
const LOAD_FALLBACK = 'We could not load your invitation. Try again.'

const LINK_ERROR_CODES: readonly (string | undefined)[] = ['LINK_EXPIRED', 'LINK_INVALID_TYPE']

/** The generic text says nothing about an invite. */
function withFallback(error: UserError | null, fallback: string): UserError | null {
  return error && (error.isUnexpected || error.title === GENERIC_ERROR_TITLE) ? { title: fallback, isUnexpected: false } : error
}

/** The name as typed by its owner: plain text, isolated so that it cannot reorder the sentence around it. */
function OrganizationName({ children }: { children: string }) {
  return <bdi className="break-words font-medium text-ay-t">{children}</bdi>
}

function InvitedBadge() {
  return (
    <div className="mb-ay-16 inline-flex items-center gap-ay-8 rounded-ay-pill bg-ay-as px-ay-12 py-ay-4 text-ay-sm font-medium text-ay-a">
      <PixelIcon name="check" size={SMALL} />
      You&apos;re invited!
    </div>
  )
}

const spinner = <PixelIcon name="loader" size={SMALL} className="motion-safe:animate-spin" />

function Redirecting() {
  return (
    <div className="flex items-center gap-ay-8 text-ay-sm text-ay-m">
      {spinner}
      Redirecting...
    </div>
  )
}

interface PasswordStepProps {
  organizationName: string
  pending: boolean
  error: UserError | null
  termsError: string | null
  submit: (password: string, versions: LegalVersions) => Promise<SubmitOutcome>
}

function PasswordStep({ organizationName, pending, error, termsError, submit }: PasswordStepProps) {
  const { versions, status: versionsStatus, refetch } = useLegalVersions()
  // Consent is tied to the versions the user saw (BR-03): a refetch that brings other versions unticks the box.
  const [ackedFor, setAckedFor] = useState<string | null>(null)
  const versionsKey = versions ? `${versions.terms}|${versions.privacy}` : null
  const accepted = versionsKey !== null && ackedFor === versionsKey
  const {
    register,
    handleSubmit,
    watch,
    formState: { errors },
  } = useForm<AcceptInviteFormData>({ resolver: zodResolver(acceptInviteSchema) })
  const password = watch('password', '')

  return (
    <AuthScreen
      title="Activate your account"
      subtitle={
        <>
          <OrganizationName>{organizationName}</OrganizationName> invited you to Allye. Set up your password to activate your
          account.
        </>
      }
      footer={
        <Link to="/login" className="text-ay-a hover:underline">
          Back to login
        </Link>
      }
    >
      <InvitedBadge />
      <form noValidate onSubmit={handleSubmit(async (data) => {
          if (!versions || !accepted) return
          const outcome = await submit(data.password, versions)
          if (outcome === 'terms') await refetch()
        })} className="flex flex-col gap-ay-16">
        {error ? <ErrorState variant="inline" error={error} /> : null}
        <div className="flex flex-col gap-ay-8">
          <AuthField
            id="password"
            type="password"
            label="Password"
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
        {versionsStatus === 'error' ? <ErrorState variant="inline" error={TERMS_LOAD_ERROR} onRetry={() => void refetch()} /> : null}
        <TermsCheckbox
          checked={accepted}
          onCheckedChange={(next) => setAckedFor(next ? versionsKey : null)}
          disabled={pending || versionsStatus !== 'ready'}
          error={termsError}
        />
        <Button
          type="submit"
          disabled={!accepted || versionsStatus !== 'ready'}
          loading={pending}
          leadingIcon={pending ? spinner : undefined}
        >
          {pending ? 'Activating account...' : 'Activate Account'}
        </Button>
      </form>
    </AuthScreen>
  )
}

function AcceptInviteFlow() {
  useNoReferrer()
  const navigate = useNavigate()
  const invite = useAcceptInvite()
  const { status, organizationName, pending } = invite
  const error = withFallback(invite.error, status === 'form' ? ACTIVATE_FALLBACK : status === 'failed' ? LOAD_FALLBACK : JOIN_FALLBACK)

  if (status === 'loading') {
    return (
      <AuthScreen title="Your invitation">
        <div role="status" className="flex items-center gap-ay-8 text-ay-sm text-ay-m">
          {spinner}
          Loading your invitation...
        </div>
      </AuthScreen>
    )
  }

  if (status === 'failed') {
    return (
      <AuthScreen title="Your invitation">
        <ErrorState variant="inline" error={error} onRetry={() => void invite.retry()} />
      </AuthScreen>
    )
  }

  if (status === 'expired' && error?.code === 'LINK_USED') {
    return (
      <AuthScreen title="Invitation already used" subtitle="This invitation was already accepted. Sign in to open Allye.">
        <Button asChild>
          <Link to="/login">Sign in</Link>
        </Button>
      </AuthScreen>
    )
  }

  if (status === 'expired') {
    const reason = error && !LINK_ERROR_CODES.includes(error.code) ? error : null
    return (
      <AuthScreen
        title={reason ? 'This invitation cannot be used' : 'Invite link expired'}
        subtitle={reason ? undefined : 'This invite link has expired or is invalid.'}
      >
        <div className="flex flex-col gap-ay-12">
          <StateIcon tone="err" name="alert" />
          {reason ? (
            <ErrorState variant="inline" error={reason} />
          ) : (
            <p className="m-ay-0 text-ay-base text-ay-m">Ask the person who invited you for a new invite.</p>
          )}
          <Button asChild>
            <Link to="/login">Back to Login</Link>
          </Button>
        </div>
      </AuthScreen>
    )
  }

  if (status === 'success') {
    return (
      <AuthScreen title="Account activated!" subtitle="Your account is ready. Redirecting you to login...">
        <div className="flex flex-col gap-ay-12">
          <StateIcon tone="ok" name="check" />
          <Redirecting />
        </div>
      </AuthScreen>
    )
  }

  if (status === 'joined' || status === 'joined_signed_out') {
    const signedIn = status === 'joined'
    return (
      <AuthScreen
        title="Welcome!"
        subtitle={
          <p role="status" className="m-ay-0">
            You joined <OrganizationName>{organizationName}</OrganizationName>.{' '}
            {signedIn ? 'You can switch to it in the organization menu.' : 'Redirecting you to sign in...'}
          </p>
        }
      >
        <div className="flex flex-col gap-ay-12">
          <StateIcon tone="ok" name="check" />
          {signedIn ? (
            <Button autoFocus onClick={() => navigate('/')}>
              Continue to Allye
            </Button>
          ) : (
            <Redirecting />
          )}
        </div>
      </AuthScreen>
    )
  }

  if (status === 'form') {
    return (
      <PasswordStep
        organizationName={organizationName}
        pending={pending}
        error={error}
        termsError={invite.termsError}
        submit={invite.submit}
      />
    )
  }

  const joins = status === 'join'
  return (
    <AuthScreen
      title="Join an organization"
      subtitle={
        <>
          <OrganizationName>{organizationName}</OrganizationName> invited you to join their organization.{' '}
          {joins ? 'Your account and your other organizations stay as they are.' : 'You already have an Allye account.'}
        </>
      }
    >
      <InvitedBadge />
      <div className="flex flex-col gap-ay-12">
        {error ? <ErrorState variant="inline" error={error} /> : null}
        <Button
          loading={pending}
          leadingIcon={pending ? spinner : undefined}
          onClick={() => void (joins ? invite.join() : invite.signIn())}
        >
          {joins ? 'Join' : 'Sign in to join'}
        </Button>
        {invite.canSwitchAccount ? (
          <Button variant="secondary" onClick={invite.switchAccount}>
            Use another account
          </Button>
        ) : null}
      </div>
    </AuthScreen>
  )
}

export default function AcceptInvite() {
  // Token and hash are read only in the non-framed subtree (framed: neutral notice, P-INVITE-13).
  const framed = useFrameGuard()
  if (framed) return <AuthScreen title="Activate your account" />
  return <AcceptInviteFlow />
}
