import { useForm } from 'react-hook-form'
import { useSearchParams } from 'react-router-dom'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { PixelIcon } from '@v2/assets'
import { Button, Card, ErrorState } from '@v2/ui'

import { useAuth } from '@/contexts/auth.context'

import { AuthField } from './AuthField'
import { AuthScreen } from './AuthScreen'
import { useOAuthConsent } from './hooks/use-oauth-consent'
import { formatRedirectHost } from './lib/redirect-host'

// v2 OAuth consent (ALY-77.8, AC-07, AC-13, BR-05). Same requests, copy and validation as v1
// OAuthConsent through useOAuthConsent. The hook is mounted only below AuthScreen's frame guard, so a
// framed page makes no request and renders no Approve. Everything about the client (name, resource,
// scopes, tenants) is rendered as plain text from the server response only.
// Deviations from Auth.dc.html (consent): the "access granted" / "access denied" end states are not
// rendered (no API support, the redirect carries the outcome); the redirect host comes from the server
// (redirect_host, ALY-227) and is shown as plain text under // RETURNS TO, never a link, never decoded,
// while the resource host stays in the REQUESTED ACCESS card; the static "Tenant" row of the card becomes
// the tenant choice; 28 -> token title size via AuthScreen.

const NAME_CAP = 80
const ICON = 12 as const
const SPINNER = 12 as const

const loginSchema = z.object({
  email: z.string().email('Please enter a valid email address'),
  password: z.string().min(1, 'Password is required'),
})
type LoginFormData = z.infer<typeof loginSchema>

const SCOPE_DESCRIPTIONS: Record<string, string> = {
  'mcp:tools': 'Use Allye tools within your existing permissions',
  openid: 'Confirm your identity',
  offline_access: 'Maintain this connection until it expires or you revoke it',
}

const NINETY_DAYS_MS = 7776000000

function capName(name: string): string {
  const trimmed = name.trim()
  return trimmed.length > NAME_CAP ? `${trimmed.slice(0, NAME_CAP)}…` : trimmed
}

function resourceHost(resource: string): string {
  try {
    return new URL(resource).host
  } catch {
    return resource
  }
}

function GithubMark() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor" className="size-ay-16 shrink-0">
      <path d="M12 0a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2.2c-3.3.7-4-1.4-4-1.4-.6-1.4-1.4-1.8-1.4-1.8-1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1.1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.5-1.3-5.5-5.9 0-1.3.5-2.4 1.2-3.2-.1-.3-.5-1.5.1-3.2 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0C17.3 4.7 18.3 5 18.3 5c.7 1.7.2 2.9.1 3.2.8.8 1.2 1.9 1.2 3.2 0 4.6-2.8 5.6-5.5 5.9.4.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.6A12 12 0 0 0 12 0z" />
    </svg>
  )
}

function InlineLogin({
  pending,
  onLogin,
  onSocial,
}: {
  pending: boolean
  onLogin: (email: string, password: string) => Promise<void>
  onSocial: (provider: 'google' | 'github') => Promise<void>
}) {
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<LoginFormData>({ resolver: zodResolver(loginSchema) })

  return (
    <div className="flex flex-col gap-ay-16">
      <form noValidate onSubmit={handleSubmit((data) => onLogin(data.email, data.password))} className="flex flex-col gap-ay-16">
        <AuthField
          id="email"
          type="email"
          label="Email"
          autoComplete="email"
          error={errors.email?.message}
          {...register('email')}
        />
        <AuthField
          id="password"
          type="password"
          label="Password"
          autoComplete="current-password"
          error={errors.password?.message}
          {...register('password')}
        />
        <Button
          type="submit"
          disabled={pending}
          leadingIcon={pending ? <PixelIcon name="loader" size={SPINNER} className="motion-safe:animate-spin" /> : undefined}
        >
          Sign in
        </Button>
      </form>
      <div className="grid grid-cols-1 gap-ay-10 md:grid-cols-2">
        <Button
          variant="secondary"
          disabled={pending}
          onClick={() => void onSocial('google')}
          leadingIcon={<span className="font-mono font-bold">G</span>}
        >
          Google
        </Button>
        <Button variant="secondary" disabled={pending} onClick={() => void onSocial('github')} leadingIcon={<GithubMark />}>
          GitHub
        </Button>
      </div>
    </div>
  )
}

function ConsentBody() {
  const [searchParams] = useSearchParams()
  const consent = useOAuthConsent({ uid: searchParams.getAll('interaction_uid') })
  const { user } = useAuth()
  const { step, view, error, pending } = consent

  const expiry = new Date(Date.now() + NINETY_DAYS_MS).toLocaleDateString()
  const heading = view ? `Authorize ${capName(view.client.display_name)}` : 'Connect an MCP application'
  // A missing field behaves like an empty host (BR-05); the text is a React text node, never parsed or linked.
  const returns = view ? formatRedirectHost(view.redirect_host ?? '') : null
  const showConsent = view !== null && (step === 'consent' || step === 'submitting')

  return (
    <div className="flex flex-col gap-ay-16">
      <div className="flex flex-col gap-ay-6">
        <h2 className="m-ay-0 break-words font-mono text-ay-lg font-bold text-ay-t">{heading}</h2>
        {step === 'login' ? <p className="m-ay-0 text-ay-base text-ay-m">Sign in to continue</p> : null}
        {view ? (
          <p className="m-ay-0 text-ay-sm text-ay-m">
            Application names are supplied by the client and are not verified by Allye.
          </p>
        ) : null}
      </div>

      {error && step !== 'error' ? <ErrorState variant="inline" error={error} /> : null}

      {step === 'loading' ? (
        <div role="status" className="flex items-center justify-center gap-ay-8 py-ay-32 text-ay-m">
          <PixelIcon name="loader" size={SPINNER} className="motion-safe:animate-spin" />
          Loading authorization...
        </div>
      ) : null}

      {step === 'login' ? (
        <InlineLogin pending={consent.loginPending} onLogin={consent.login} onSocial={consent.socialLogin} />
      ) : null}

      {showConsent && view ? (
        <div className="flex flex-col gap-ay-16">
          <div className="flex items-center justify-between gap-ay-12 text-ay-md">
            <span className="min-w-0 break-words text-ay-m">Signed in as {user?.name || user?.email}</span>
            <Button size="sm" variant="ghost" disabled={pending} onClick={consent.switchAccount}>
              Switch account
            </Button>
          </div>
          <Card padding="16" gap="12">
            <span className="font-mono text-ay-xs text-ay-m">{'// REQUESTED ACCESS'}</span>
            <span className="font-mono text-ay-lg font-bold text-ay-t">{resourceHost(view.resource)}</span>
            <p className="m-ay-0 break-all rounded-ay-8 bg-ay-r p-ay-8 font-mono text-ay-xs text-ay-t2">{view.resource}</p>
            <ul className="m-ay-0 flex list-none flex-col gap-ay-8 p-ay-0">
              {view.scopes.map((scope) => (
                <li key={scope} className="flex items-center gap-ay-8 text-ay-md text-ay-t">
                  <span className="text-ay-g">
                    <PixelIcon name="check" size={ICON} />
                  </span>
                  {SCOPE_DESCRIPTIONS[scope] ?? scope}
                </li>
              ))}
            </ul>
            <p className="m-ay-0 text-ay-sm text-ay-m">
              Access lasts up to 90 days from approval (until approximately {expiry}). You must authorize again after it
              expires. You can revoke this connection in Security settings.
            </p>
          </Card>

          {returns ? (
            <div className="flex flex-col gap-ay-4">
              <span className="font-mono text-ay-xs text-ay-m">{'// RETURNS TO'}</span>
              <p className="m-ay-0 font-mono text-ay-sm text-ay-t">
                After you approve, you will be sent to <span className="break-all font-bold">{returns.text}</span>.
                {returns.hint ? <> <span className="text-ay-m">{returns.hint}</span></> : null}
              </p>
            </div>
          ) : null}

          {view.eligible_tenants.length === 0 ? (
            <div role="alert" className="rounded-ay-12 border border-ay-warn bg-ay-ws px-ay-14 py-ay-12 text-ay-md">
              No tenants are available for this account. Ask an administrator for access or switch account.
            </div>
          ) : (
            <div className="flex flex-col gap-ay-6">
              <label htmlFor="oauth-tenant" className="text-ay-md font-medium text-ay-t">
                Tenant
              </label>
              <select
                id="oauth-tenant"
                value={consent.tenantId}
                disabled={pending}
                onChange={(event) => consent.setTenantId(event.target.value)}
                className="h-ay-40 w-full rounded-ay-12 border border-ay-b bg-ay-bg px-ay-12 text-ay-base text-ay-t disabled:cursor-not-allowed disabled:opacity-50"
              >
                <option value="">Choose a tenant</option>
                {view.eligible_tenants.map((tenant) => (
                  <option key={tenant.id} value={tenant.id}>
                    {tenant.mfa_required ? `${tenant.name} — two-factor authentication required` : tenant.name}
                  </option>
                ))}
              </select>
              <p className="m-ay-0 text-ay-sm text-ay-m">
                This connection stays in the selected tenant. Teams are selected separately for each operation.
              </p>
            </div>
          )}

          {consent.needsMfaPassword ? (
            <form
              className="flex flex-col gap-ay-12 rounded-ay-12 border border-ay-b p-ay-16"
              onSubmit={(event) => {
                event.preventDefault()
                void consent.submitMfaPassword()
              }}
            >
              <p className="m-ay-0 text-ay-md text-ay-t">
                Confirm your password to start two-factor authentication for this tenant.
              </p>
              <AuthField
                id="mfa-password"
                type="password"
                label="Current password"
                autoComplete="current-password"
                value={consent.mfaPassword}
                disabled={pending}
                onChange={(event) => consent.setMfaPassword(event.target.value)}
              />
              <p className="m-ay-0 text-ay-md text-ay-m">
                No password? Sign in again with Google or GitHub to set up your authenticator.
              </p>
              <Button type="submit" disabled={!consent.mfaPassword || pending}>
                Continue with two-factor authentication
              </Button>
            </form>
          ) : null}

          <div className="grid grid-cols-2 gap-ay-10">
            <Button variant="secondary" disabled={pending} onClick={() => void consent.decide('deny')}>
              Deny
            </Button>
            <Button
              disabled={!consent.canApprove}
              onClick={() => void consent.decide('approve')}
              leadingIcon={pending ? <PixelIcon name="loader" size={SPINNER} className="motion-safe:animate-spin" /> : undefined}
            >
              Approve
            </Button>
          </div>
        </div>
      ) : null}

      {step === 'redirecting' ? (
        <p role="status" className="m-ay-0 text-center text-ay-m">
          Returning to your application...
        </p>
      ) : null}

      {step === 'error' && error ? (
        <ErrorState variant="section" error={error} onRetry={consent.validUid ? consent.retry : undefined} />
      ) : null}
    </div>
  )
}

export default function OAuthConsent() {
  return (
    <AuthScreen title="Authorize access">
      <ConsentBody />
    </AuthScreen>
  )
}
