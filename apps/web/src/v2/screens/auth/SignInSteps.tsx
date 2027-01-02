import { zodResolver } from '@hookform/resolvers/zod'
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { useForm } from 'react-hook-form'
import { Link } from 'react-router-dom'
import { z } from 'zod'
import { PixelIcon } from '@v2/assets'
import { CodeInput } from '@v2/patterns/code-input'
import { Button, ErrorState } from '@v2/ui'

import { usePasskeySupport } from '@/hooks/use-passkey-support'
import { isElectron } from '@/lib/desktop'
import { SOCIAL_BLOCKED_STANDALONE_TEXT, useSocialSignInBlocked } from '@/lib/pwa/social-standalone'
import { EmailSchema } from '@/lib/schemas'

import { AuthField } from './AuthField'
import type { LoginFlow } from './hooks/use-login-flow'
import { useSignInCode, type SignInCode } from './hooks/use-sign-in-code'

// The one sign-in of every screen that asks for one: the e-mail, then the password or a code by e-mail, and beside them
// Google, GitHub and, where they work, a passkey. The steps never tell whether an address has an account. The desktop build has no code by e-mail and
// keeps one form with e-mail and password.

const emailField = z.string().email('Please enter a valid email address').pipe(EmailSchema)
const passwordField = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .regex(/[a-zA-Z]/, 'Password must contain at least one letter')
  .regex(/\d/, 'Password must contain at least one number')
const emailSchema = z.object({ email: emailField })
const passwordSchema = z.object({ password: passwordField })
const credentialsSchema = z.object({ email: emailField, password: passwordField })

const SPINNER = 12 as const
const CODE_LENGTH = 8
const LINE = 'flex flex-wrap items-center justify-between gap-ay-8 text-ay-base text-ay-t2'

function Spinner() {
  return <PixelIcon name="loader" size={SPINNER} className="motion-safe:animate-spin" />
}

function GithubMark() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor" className="size-ay-16 shrink-0">
      <path d="M12 0a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2.2c-3.3.7-4-1.4-4-1.4-.6-1.4-1.4-1.8-1.4-1.8-1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1.1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.5-1.3-5.5-5.9 0-1.3.5-2.4 1.2-3.2-.1-.3-.5-1.5.1-3.2 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0C17.3 4.7 18.3 5 18.3 5c.7 1.7.2 2.9.1 3.2.8.8 1.2 1.9 1.2 3.2 0 4.6-2.8 5.6-5.5 5.9.4.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.6A12 12 0 0 0 12 0z" />
    </svg>
  )
}

/** Needs no e-mail, so it is at every step. */
function PasskeyButton({ flow, disabled }: { flow: LoginFlow; disabled: boolean }) {
  return (
    <Button
      variant="secondary"
      disabled={disabled && !flow.passkeyPending}
      loading={flow.passkeyPending}
      leadingIcon={<PixelIcon name="key" size={SPINNER} />}
      onClick={() => void flow.submitPasskey()}
    >
      Sign in with a passkey
    </Button>
  )
}

function SocialButtons({ flow, disabled }: { flow: LoginFlow; disabled: boolean }) {
  // Fixed constant list, empty at release (ALY-272 AC-22, D-12): hides only the social block, never the form.
  const blocked = useSocialSignInBlocked()
  const passkey = usePasskeySupport() ? <PasskeyButton flow={flow} disabled={disabled} /> : null
  if (blocked) {
    return (
      <>
        {passkey}
        <p role="status" className="m-ay-0 rounded-ay-12 border border-ay-b bg-ay-as px-ay-14 py-ay-12 text-ay-md text-ay-g">
          {SOCIAL_BLOCKED_STANDALONE_TEXT}
        </p>
      </>
    )
  }
  return (
    <>
      <div className="flex items-center gap-ay-12 font-mono text-ay-xs text-ay-m">
        <span aria-hidden="true" className="h-px flex-1 bg-ay-b" />
        or continue with
        <span aria-hidden="true" className="h-px flex-1 bg-ay-b" />
      </div>
      {passkey}
      <div className="grid grid-cols-1 gap-ay-10 md:grid-cols-2">
        <Button
          variant="secondary"
          disabled={disabled}
          onClick={() => void flow.signInWithProvider('google')}
          leadingIcon={<span className="font-mono font-bold">G</span>}
        >
          Google
        </Button>
        <Button variant="secondary" disabled={disabled} onClick={() => void flow.signInWithProvider('github')} leadingIcon={<GithubMark />}>
          GitHub
        </Button>
      </div>
    </>
  )
}

const forgotPassword = (
  <Link to="/forgot-password" className="text-ay-sm text-ay-a hover:underline">
    Forgot password?
  </Link>
)

/** "Sign in": busy only while the form itself is on its way, not during a sign-in with a passkey. */
function SubmitButton({ flow, disabled }: { flow: LoginFlow; disabled?: boolean }) {
  const signingIn = flow.pending && !flow.passkeyPending
  return (
    <Button type="submit" disabled={disabled || flow.passkeyPending} loading={signingIn} leadingIcon={signingIn ? <Spinner /> : undefined}>
      {signingIn ? 'Signing in...' : 'Sign in'}
    </Button>
  )
}

/** What a sign-in with a password ends with: the notice of an e-mail that is not confirmed, and the button. */
function PasswordSubmit({ flow, disabled }: { flow: LoginFlow; disabled?: boolean }) {
  return (
    <>
      {flow.unverifiedEmail ? (
        <div role="alert" className="flex flex-col gap-ay-8 rounded-ay-12 border border-ay-warn bg-ay-ws px-ay-14 py-ay-12 text-ay-md">
          <strong>Email not verified</strong>
          <span className="text-ay-t2">Please verify your email before logging in.</span>
          <Button variant="secondary" size="sm" className="self-start" disabled={flow.resendCooldown > 0} onClick={() => void flow.resend()}>
            {flow.resendCooldown > 0 ? 'Email sent — check your inbox' : 'Resend verification email'}
          </Button>
        </div>
      ) : null}
      <SubmitButton flow={flow} disabled={disabled} />
    </>
  )
}

/** E-mail and password in one form: the desktop build. */
function CredentialsForm({ flow, email }: { flow: LoginFlow; email: string }) {
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<z.infer<typeof credentialsSchema>>({ resolver: zodResolver(credentialsSchema), defaultValues: { email } })
  return (
    <form noValidate onSubmit={handleSubmit((data) => flow.submit(data.email, data.password))} className="flex flex-col gap-ay-16">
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
      <AuthField
        id="password"
        type="password"
        label="Password"
        placeholder="••••••••"
        autoComplete="current-password"
        error={errors.password?.message}
        labelAction={forgotPassword}
        {...register('password')}
      />
      <PasswordSubmit flow={flow} />
    </form>
  )
}

function EmailStep({ email, onContinue }: { email: string; onContinue: (email: string) => void }) {
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<z.infer<typeof emailSchema>>({ resolver: zodResolver(emailSchema), defaultValues: { email } })
  return (
    <form noValidate onSubmit={handleSubmit((data) => onContinue(data.email))} className="flex flex-col gap-ay-16">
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
      <Button type="submit">Continue</Button>
    </form>
  )
}

/** The line with the address of the sign-in, above every step that follows it. */
function AddressLine({ id, children, disabled, onChange }: { id?: string; children: ReactNode; disabled: boolean; onChange: () => void }) {
  return (
    <div className={LINE}>
      <span id={id} className="min-w-ay-0 max-w-full break-words">
        {children}
      </span>
      <Button variant="ghost" size="sm" disabled={disabled} onClick={onChange}>
        Change e-mail
      </Button>
    </div>
  )
}

interface StepProps {
  flow: LoginFlow
  code: SignInCode
  email: string
  onChangeEmail: () => void
  onUseCode: () => void
}

function ChoiceStep({ code, email, onChangeEmail, onUseCode, onUsePassword }: StepProps & { onUsePassword: () => void }) {
  return (
    <div role="group" aria-labelledby="sign-in-address" className="flex flex-col gap-ay-12">
      <AddressLine id="sign-in-address" disabled={code.asking} onChange={onChangeEmail}>
        Sign in as <strong className="text-ay-t">{email}</strong>
      </AddressLine>
      <Button autoFocus disabled={code.asking} onClick={onUsePassword}>
        Enter your password
      </Button>
      <Button variant="secondary" loading={code.asking} onClick={onUseCode}>
        E-mail me a code
      </Button>
    </div>
  )
}

function PasswordStep({ flow, code, email, onChangeEmail, onUseCode }: StepProps) {
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<z.infer<typeof passwordSchema>>({ resolver: zodResolver(passwordSchema) })
  const busy = flow.pending || code.asking
  return (
    <form noValidate onSubmit={handleSubmit((data) => (busy ? undefined : flow.submit(email, data.password)))} className="flex flex-col gap-ay-16">
      <AddressLine disabled={busy} onChange={onChangeEmail}>
        Sign in as <strong className="text-ay-t">{email}</strong>
      </AddressLine>
      {/* Tells password managers whose password this is */}
      <input type="text" autoComplete="username" value={email} readOnly hidden />
      <AuthField
        id="password"
        type="password"
        label="Password"
        placeholder="••••••••"
        autoComplete="current-password"
        autoFocus
        error={errors.password?.message}
        labelAction={forgotPassword}
        {...register('password')}
      />
      <PasswordSubmit flow={flow} disabled={code.asking} />
      <Button variant="ghost" disabled={flow.pending} loading={code.asking} onClick={onUseCode}>
        E-mail me a code instead
      </Button>
    </form>
  )
}

const CODE_SENT_ID = 'sign-in-code-sent'
const CODE_HINT_ID = 'sign-in-code-hint'

function CodeStep({ flow, code, email, onChangeEmail, onUsePassword, onStartAgain }: Omit<StepProps, 'onUseCode'> & { onUsePassword: () => void; onStartAgain: () => void }) {
  const [value, setValue] = useState('')
  const field = useRef<HTMLInputElement>(null)
  const entering = useRef(false)
  const busy = flow.pending || code.asking
  const invalid = flow.error?.code === 'CODE_INVALID'

  // Also after each try and each new request: the field is off meanwhile and loses the focus
  useEffect(() => {
    if (!busy) field.current?.focus()
  }, [busy])

  const enter = async (entered: string) => {
    if (entering.current || code.asking || entered.length !== CODE_LENGTH) return
    entering.current = true
    const outcome = await flow.submitCode(email, entered)
    entering.current = false
    if (outcome === 'invalid') setValue('')
    if (outcome === 'used') onStartAgain()
  }
  const submit = (event: FormEvent) => {
    event.preventDefault()
    void enter(value)
  }
  const sendAgain = async () => {
    if (await code.sendAgain(email)) setValue('')
  }

  return (
    <form noValidate onSubmit={submit} className="flex flex-col gap-ay-16">
      <AddressLine id={CODE_SENT_ID} disabled={busy} onChange={onChangeEmail}>
        We sent a code to <strong className="text-ay-t">{email}</strong>
      </AddressLine>
      <CodeInput
        ref={field}
        id="sign-in-code"
        length={CODE_LENGTH}
        value={value}
        onChange={setValue}
        onComplete={(entered) => void enter(entered)}
        disabled={busy}
        error={invalid ? flow.error?.title : undefined}
        describedBy={`${CODE_SENT_ID} ${CODE_HINT_ID}`}
      />
      <p id={CODE_HINT_ID} className="m-ay-0 text-ay-md text-ay-m">
        No code? Check your spam folder. Codes can be limited for a while: your password, Google and GitHub still work.
      </p>
      <SubmitButton flow={flow} disabled={value.length !== CODE_LENGTH || code.asking} />
      <div className="flex flex-wrap justify-center gap-ay-8">
        <Button variant="ghost" disabled={code.wait > 0 || flow.pending} loading={code.asking} onClick={() => void sendAgain()}>
          {code.wait > 0 ? `Send again in ${code.wait} s` : 'Send again'}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={onUsePassword}>
          Use password instead
        </Button>
      </div>
    </form>
  )
}

type Step = 'email' | 'choice' | 'password' | 'code'

function Steps({ flow, prefillEmail }: { flow: LoginFlow; prefillEmail: string }) {
  const code = useSignInCode({ resume: !prefillEmail, onError: flow.showError })
  const [step, setStep] = useState<Step>(code.reloadedEmail === null ? 'email' : 'code')
  const [email, setEmail] = useState(code.reloadedEmail ?? prefillEmail)

  const go = (next: Step) => {
    if (step === 'code') code.leave()
    flow.showError(null)
    setStep(next)
  }
  const changeEmail = () => go('email')
  const choosePassword = () => go('password')
  const chooseCode = async () => {
    if (await code.open(email)) setStep('code')
  }
  const shared = { flow, code, email, onChangeEmail: changeEmail, onUseCode: () => void chooseCode() }
  // The code field shows its own error
  const error = step === 'code' && flow.error?.code === 'CODE_INVALID' ? null : flow.error

  return (
    <div className="flex flex-col gap-ay-16">
      {error ? <ErrorState variant="inline" error={error} /> : null}
      {step === 'email' ? (
        <EmailStep
          email={email}
          onContinue={(next) => {
            setEmail(next)
            go('choice')
          }}
        />
      ) : null}
      {step === 'choice' ? <ChoiceStep {...shared} onUsePassword={choosePassword} /> : null}
      {step === 'password' ? <PasswordStep {...shared} /> : null}
      {step === 'code' ? (
        <CodeStep
          {...shared}
          onUsePassword={choosePassword}
          onStartAgain={() => {
            code.leave()
            setStep('email')
          }}
        />
      ) : null}
      <SocialButtons flow={flow} disabled={flow.pending || code.asking} />
    </div>
  )
}

export interface SignInStepsProps {
  flow: LoginFlow
  /** The address to start with. */
  prefillEmail?: string
}

export function SignInSteps({ flow, prefillEmail = '' }: SignInStepsProps) {
  if (!isElectron()) return <Steps flow={flow} prefillEmail={prefillEmail} />
  return (
    <div className="flex flex-col gap-ay-16">
      {flow.error ? <ErrorState variant="inline" error={flow.error} /> : null}
      <CredentialsForm flow={flow} email={prefillEmail} />
      <SocialButtons flow={flow} disabled={flow.pending} />
    </div>
  )
}
