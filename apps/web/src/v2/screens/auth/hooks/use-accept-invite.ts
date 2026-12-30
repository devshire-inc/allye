import { isAxiosError } from 'axios'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { toUserError, type UserError } from '@v2/ui'

import { useAuth } from '@/contexts/auth.context'
import {
  acceptInviteWithPass,
  getAuthBridgeCode,
  joinInvite,
  previewInvite,
  redeemLink,
  type InviteStep,
} from '@/lib/api/auth-bridge'
import type { LegalVersions } from '@/lib/api/legal'
import { LOGIN_NOTICES, useLinkCredential, type LoginNotice } from '@/lib/link-token'
import { isSessionRejected } from '@/lib/token-refresh'
import { holdSignInRedirect } from '@/services/api'

import {
  clearPendingInvite,
  dropJoinPass,
  INVITE_SIGN_IN_PATH as safeSignInPath,
  joinPassFor,
  readPendingInvite,
  savePendingInvite,
} from '../lib/pending-invite-store'
import { TERMS_NOT_ACCEPTED_MESSAGE, TERMS_STALE_MESSAGE, readTermsError } from '../lib/terms-error'

// v2 invite acceptance (ALY-77.2, ALY-228, ALY-332). The link token (?t=) is read and stripped from the URL on load, and
// only the preview is asked then: it names the organization and the step, and nothing is accepted before a click (BR-07).
// - `password` (the account was never activated): the password submit redeems the token once; the user signs in through
//   /login afterwards.
// - `sign_in` (a working account): the token waits in the tab (pending-invite-store) while the person signs in as always
//   and comes back, also over a page load. Then one click joins, with the session or, for a person without an open
//   organization, with the one-time pass of that sign-in.
export type AcceptInviteStatus =
  | 'loading'
  /** The preview could not be loaded; `retry` asks again. */
  | 'failed'
  | 'form'
  | 'sign_in'
  | 'join'
  /** The account was activated with a password; /login follows by itself. */
  | 'success'
  /** Joined with the open session. */
  | 'joined'
  /** Joined with a pass, so without a session; /login follows by itself. */
  | 'joined_signed_out'
  /** No link, or one that is over; `error` says why when the API told. */
  | 'expired'

export interface AcceptInvite {
  status: AcceptInviteStatus
  organizationName: string
  pending: boolean
  error: UserError | null
  /** Specific inline message of a 409 TERMS_VERSION_STALE or 422 TERMS_NOT_ACCEPTED (AC-03). */
  termsError: string | null
  /** Sends the versions the user saw (BR-03); 'terms' tells the screen to refetch them. */
  submit: (password: string, versions: LegalVersions) => Promise<SubmitOutcome>
  join: () => Promise<void>
  /** Opens the normal sign-in, which comes back here. */
  signIn: () => Promise<void>
  /** The open session cannot join with this link. */
  canSwitchAccount: boolean
  /** Signs out and opens the sign-in, which comes back here. */
  switchAccount: () => void
  retry: () => Promise<void>
}

export type SubmitOutcome = 'done' | 'terms' | 'error' | 'skipped'

const REDIRECT_MS = 2000
const OPEN_MAIL_AGAIN: UserError = { title: 'Open the link in your invitation email again.', isUnexpected: false }
/** Refusals that only another sign-in can solve. */
const OTHER_ACCOUNT_CODES: readonly (string | undefined)[] = ['INVITE_OTHER_PERSON', 'INTERACTIVE_SESSION_REQUIRED']

interface Link {
  token: string
  /** Read from the tab store: only for the step `sign_in`, never sent with a password (D-15). */
  stored: boolean
}

type View = 'loading' | 'failed' | 'expired' | 'success' | 'joined' | 'joined_signed_out' | InviteStep

/** The link can never work again: expired, used, cancelled, or its organization is gone. */
function isLinkOver(error: unknown): boolean {
  const status = isAxiosError(error) ? error.response?.status : undefined
  return status === 400 || status === 404 || status === 410 || getAuthBridgeCode(error) === 'LINK_USED'
}

/** The open session is over. A refusal of the join itself has the same statuses, so only a 401 or the refresh counts. */
function isSessionOver(error: unknown): boolean {
  if (!isSessionRejected(error)) return false
  return !isAxiosError(error) || error.response?.status === 401 || (error.config?.url ?? '').includes('/auth/refresh-token')
}

export function useAcceptInvite(): AcceptInvite {
  const navigate = useNavigate()
  const { isAuthenticated, isLoading, logout, refreshProfile } = useAuth()
  const { ready, credential } = useLinkCredential()
  const [link, setLink] = useState<Link | null>(null)
  const [view, setView] = useState<View>('loading')
  const [organizationName, setOrganizationName] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<UserError | null>(null)
  const [termsError, setTermsError] = useState<string | null>(null)
  const started = useRef(false)
  const inFlight = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
    },
    [],
  )

  // A session that ended while nobody looked would send this page to the plain /login, and the invite would be lost
  useEffect(() => {
    holdSignInRedirect(true)
    return () => holdSignInRedirect(false)
  }, [])

  const load = useCallback(async (current: Link) => {
    setView('loading')
    setError(null)
    try {
      const preview = await previewInvite(current.token)
      setOrganizationName(preview.organizationName)
      if (preview.step === 'sign_in') {
        if (!current.stored) savePendingInvite(current.token)
      } else {
        clearPendingInvite()
        if (current.stored) {
          setError(OPEN_MAIL_AGAIN)
          setView('expired')
          return
        }
      }
      setView(preview.step)
    } catch (caught) {
      const userError = toUserError(caught, { operation: 'accept-invite' })
      if (!userError) return // cancelled: the page is about to load again
      const over = isLinkOver(caught)
      if (over) clearPendingInvite()
      setError(userError)
      setView(over ? 'expired' : 'failed')
    }
  }, [])

  useEffect(() => {
    if (!ready || started.current) return
    started.current = true
    if (credential) clearPendingInvite() // a new link replaces the one that waited
    const token = credential ?? readPendingInvite()
    if (!token) {
      setView('expired')
      return
    }
    const next: Link = { token, stored: !credential }
    setLink(next)
    void load(next)
  }, [credential, load, ready])

  const submit = useCallback(
    async (password: string, versions: LegalVersions): Promise<SubmitOutcome> => {
      if (!link || link.stored || inFlight.current) return 'skipped'
      inFlight.current = true
      setPending(true)
      setError(null)
      setTermsError(null)
      const terms = { acceptedTerms: true, termsVersion: versions.terms, privacyVersion: versions.privacy }
      try {
        await redeemLink('accept-invite', { linkToken: link.token, password, ...terms })
        setView('success')
        const state: LoginNotice = { notice: LOGIN_NOTICES.inviteAccepted }
        timer.current = setTimeout(() => navigate('/login', { state }), REDIRECT_MS)
        return 'done'
      } catch (caught) {
        inFlight.current = false
        const termsFailure = readTermsError(caught)
        if (termsFailure) {
          setTermsError(termsFailure.kind === 'stale' ? TERMS_STALE_MESSAGE : TERMS_NOT_ACCEPTED_MESSAGE)
          return 'terms'
        }
        if (getAuthBridgeCode(caught) === 'INVITE_STEP_CHANGED') await load(link)
        else setError(toUserError(caught, { operation: 'accept-invite' }))
        return 'error'
      } finally {
        setPending(false)
      }
    },
    [link, load, navigate],
  )

  const joinFailed = async (current: Link, caught: unknown, withPass: boolean) => {
    const code = getAuthBridgeCode(caught)
    if (code === 'INVITE_STEP_CHANGED') {
      dropJoinPass() // the API used it up
      await load(current)
      return
    }
    if (!withPass && isSessionOver(caught)) {
      savePendingInvite(current.token)
      logout(safeSignInPath)
      return
    }
    if (code === 'JOIN_PASS_INVALID') dropJoinPass()
    if (isLinkOver(caught)) {
      clearPendingInvite()
      setView('expired')
    }
    setError(toUserError(caught, { operation: 'accept-invite' }))
  }

  const join = async () => {
    if (!link || inFlight.current) return
    inFlight.current = true
    setPending(true)
    setError(null)
    const joinPass = joinPassFor(link.token)
    try {
      if (joinPass) await acceptInviteWithPass(link.token, joinPass)
      else await joinInvite(link.token)
      clearPendingInvite()
      if (joinPass) {
        setView('joined_signed_out')
        const state: LoginNotice = { notice: LOGIN_NOTICES.inviteJoined }
        timer.current = setTimeout(() => navigate('/login', { state }), REDIRECT_MS)
      } else {
        // The switcher lists the new organization. A failure changes nothing: the person has joined
        await refreshProfile().catch(() => {})
        setView('joined')
      }
    } catch (caught) {
      await joinFailed(link, caught, joinPass !== null)
    } finally {
      inFlight.current = false
      setPending(false)
    }
  }

  const signIn = async () => {
    if (!link || inFlight.current) return
    savePendingInvite(link.token)
    if (localStorage.getItem('access_token') === null) {
      navigate(safeSignInPath)
      return
    }
    // Another tab signed in meanwhile, and this page goes on with that session; or a session that is over was left
    // here, and it must end first, as a sign-in over it would not come back to the invite.
    inFlight.current = true
    setPending(true)
    setError(null)
    try {
      await refreshProfile()
    } catch (caught) {
      if (isSessionRejected(caught)) logout(safeSignInPath)
      else setError(toUserError(caught, { operation: 'accept-invite' }))
    } finally {
      inFlight.current = false
      setPending(false)
    }
  }

  const switchAccount = () => {
    if (!link) return
    savePendingInvite(link.token)
    logout(safeSignInPath)
  }

  const retry = async () => {
    if (link) await load(link)
  }

  const status = ((): AcceptInviteStatus => {
    if (view === 'password') return 'form'
    if (view !== 'sign_in') return view
    if (link && joinPassFor(link.token)) return 'join'
    if (isLoading) return 'loading'
    return isAuthenticated ? 'join' : 'sign_in'
  })()

  return {
    status,
    organizationName,
    pending,
    error,
    termsError,
    submit,
    join,
    signIn,
    canSwitchAccount: status === 'join' && OTHER_ACCOUNT_CODES.includes(error?.code),
    switchAccount,
    retry,
  }
}
