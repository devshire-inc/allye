import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { z } from 'zod'
import { Button, ErrorState, type UserError } from '@v2/ui'

import { WAITLIST_MESSAGE } from '@/lib/api/access-errors'
import { landingUrl } from '@/lib/landing-url'
import { useNoReferrer } from '@/lib/link-token'

import { AuthField } from './AuthField'
import { AuthScreen } from './AuthScreen'
import { sanitizeInviteCode, useRedeemInvite } from './hooks/use-redeem-invite'

// v2 redeem invite (ALY-248.5, AC-09, D-67): public form, code prefilled from the untrusted ?code= query
// (strict shape, only ever placed in the input value). Success shows the fixed neutral confirmation; every
// failure is inline, never a toast, and no gate rule or counter is shown.

const emailSchema = z.string().trim().email()
const WAITLIST_LINK_TEXT = 'join the waitlist'

function inline(message: string): UserError {
  return { title: message, isUnexpected: false }
}

function CodeInvalid({ message }: { message: string }) {
  const at = message.indexOf(WAITLIST_LINK_TEXT)
  return (
    <p role="alert" className="m-ay-0 text-ay-sm text-ay-red">
      {at < 0 ? (
        message
      ) : (
        <>
          {message.slice(0, at)}
          <a href={landingUrl('/')} className="underline">
            {WAITLIST_LINK_TEXT}
          </a>
          {message.slice(at + WAITLIST_LINK_TEXT.length)}
        </>
      )}
    </p>
  )
}

export function RedeemInvite() {
  useNoReferrer()
  const [params] = useSearchParams()
  const [code, setCode] = useState(() => sanitizeInviteCode(params.get('code')))
  const [email, setEmail] = useState('')
  const { pending, done, failure, submit } = useRedeemInvite()
  const codeRef = useRef<HTMLInputElement>(null)
  const emailRef = useRef<HTMLInputElement>(null)
  const formErrorRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!failure) return
    if (failure.field === 'code') codeRef.current?.focus()
    else if (failure.field === 'email') emailRef.current?.focus()
    else formErrorRef.current?.focus()
  }, [failure])

  const footer = (
    <Link to="/login" className="text-ay-a hover:underline">
      Sign in
    </Link>
  )

  if (done) {
    return (
      <AuthScreen title="Redeem your invite" footer={footer}>
        <p role="status" className="m-ay-0 text-ay-base text-ay-t">
          {WAITLIST_MESSAGE}
        </p>
      </AuthScreen>
    )
  }

  const canSubmit = code.trim().length > 0 && emailSchema.safeParse(email).success && !pending

  const onSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (!canSubmit) return
    void submit(code, email)
  }

  return (
    <AuthScreen title="Redeem your invite" subtitle="Enter your invite code and email. We'll send your access link there." footer={footer}>
      <form noValidate onSubmit={onSubmit} className="flex flex-col gap-ay-16">
        {failure?.field === 'form' ? (
          <div ref={formErrorRef} tabIndex={-1} className="outline-none">
            <ErrorState variant="inline" error={inline(failure.message)} />
          </div>
        ) : null}
        {failure?.field === 'code' ? <CodeInvalid message={failure.message} /> : null}
        <AuthField
          id="invite-code"
          ref={codeRef}
          label="Invite code"
          placeholder="XXXX-XXXX-XXXX"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          maxLength={32}
          value={code}
          onChange={(event) => setCode(event.target.value.toUpperCase())}
        />
        <AuthField
          id="email"
          ref={emailRef}
          type="email"
          label="Email"
          placeholder="you@example.com"
          autoComplete="email"
          error={failure?.field === 'email' ? failure.message : undefined}
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
        <Button type="submit" disabled={!canSubmit}>
          {pending ? 'Sending...' : 'Redeem invite'}
        </Button>
      </form>
    </AuthScreen>
  )
}

export default RedeemInvite
