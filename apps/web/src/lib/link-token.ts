import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'

// Email-link token handling shared by accept-invite, verify-email and reset-password (ALY-228, AC-01,
// AC-02, BR-02, BR-07). The token is read once, removed from the URL, kept only in memory and never
// redeemed on load: the screen redeems it after an explicit click or submit.

const QUERY_KEYS = ['t', 'token'] as const

/** The only credential of the three link pages is `?t=`; `token` and the fragment are never read (ALY-94 AC-11). */
export function readLinkCredential(search: URLSearchParams): string | null {
  return search.get('t') || null
}

/** Removes `t`, `token` and the whole fragment from the address bar (other query fields stay). */
export function stripLinkFromUrl(): void {
  const params = new URLSearchParams(window.location.search)
  let changed = window.location.hash !== ''
  for (const key of QUERY_KEYS) {
    if (params.has(key)) {
      params.delete(key)
      changed = true
    }
  }
  if (!changed) return
  const query = params.toString()
  window.history.replaceState(window.history.state, '', window.location.pathname + (query ? `?${query}` : ''))
}

export interface LinkCredentialState {
  ready: boolean
  credential: string | null
}

/** Reads the credential once (StrictMode safe), strips it from the URL and exposes it in memory only. */
export function useLinkCredential(): LinkCredentialState {
  const [searchParams] = useSearchParams()
  const [state, setState] = useState<LinkCredentialState>({ ready: false, credential: null })
  const read = useRef(false)

  useEffect(() => {
    if (read.current) return
    read.current = true
    const credential = readLinkCredential(searchParams)
    stripLinkFromUrl()
    setState({ ready: true, credential })
  }, [searchParams])

  return state
}

/** `<meta name="referrer" content="no-referrer">` while the screen is mounted. */
export function useNoReferrer(): void {
  useEffect(() => {
    const meta = document.createElement('meta')
    meta.name = 'referrer'
    meta.content = 'no-referrer'
    document.head.appendChild(meta)
    return () => meta.remove()
  }, [])
}

/** The only texts /login accepts from router state after a link was redeemed (anything else is ignored). */
export const LOGIN_NOTICES = {
  inviteAccepted: 'Your account is ready. Sign in to continue.',
  inviteJoined: 'You joined the organization. Sign in to continue.',
  emailConfirmed: 'Your email is confirmed. Sign in to continue.',
  passwordReset: 'Your password was updated. Sign in with your new password.',
  accountCreated: 'Your account was created. Sign in to continue.',
  mfaSessionExpired: 'Your verification session expired. Sign in again.',
} as const

export type LoginNoticeText = (typeof LOGIN_NOTICES)[keyof typeof LOGIN_NOTICES]

/** Router state sent with the redirect to /login after a link was redeemed. */
export interface LoginNotice {
  notice: LoginNoticeText
}

/** The fixed notice carried by a router state, or null for anything else. */
export function readLoginNotice(state: unknown): LoginNoticeText | null {
  const value = (state as { notice?: unknown } | null | undefined)?.notice
  return typeof value === 'string' && (Object.values(LOGIN_NOTICES) as string[]).includes(value)
    ? (value as LoginNoticeText)
    : null
}
