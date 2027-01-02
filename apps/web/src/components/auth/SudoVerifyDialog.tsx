import { useState, useEffect, useRef } from 'react'
import { Loader2, ShieldCheck } from 'lucide-react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { InputOTP, InputOTPGroup, InputOTPSlot, InputOTPSeparator } from '@/components/ui/input-otp'
import { getAuthBridgeCode, mfaSudoStart, mfaSudoVerify, mfaVerify, type AuthBridgeErrorCode } from '@/lib/api/auth-bridge'
import { extractApiErrorMessage } from '@/lib/http-errors'
import { PASSKEY_DEVICE_TEXTS, PASSKEY_ELSEWHERE_TEXT, PasskeyDeviceError, canUsePasskeys } from '@/lib/passkeys'
import { maySend } from '@/lib/session-takeover'

interface SudoVerifyDialogProps {
  open: boolean
  onSuccess: () => void
  onCancel: () => void
}

// Step-up (ALY-228.2, AC-05): sudo-start (bearer) -> verify with the sudo ticket -> sudo-verify. The ticket is
// held in this component only (never in the shared login ticket store), is reused after a wrong code and is
// replaced when the API says it is gone. No Supabase client or token is involved. A passkey confirms as well (ALY-404), and
// without an authenticator app no ticket is started.
const MESSAGES: Partial<Record<AuthBridgeErrorCode, string>> = {
  MFA_CODE_INVALID: 'Invalid code. Please try again.',
  MFA_LOCKED: 'Too many wrong codes. Wait before you try again.',
  MFA_TICKET_INVALID: 'Your verification session expired. Sign in again.',
  SUDO_SESSION_UNAVAILABLE: 'Sign in again to verify with your authenticator.',
}

function messageFor(error: unknown, fallback: string): string {
  const code = getAuthBridgeCode(error)
  return (code && MESSAGES[code]) || fallback
}

function passkeyMessageFor(error: unknown): string {
  if (error instanceof PasskeyDeviceError) return PASSKEY_DEVICE_TEXTS[error.reason]
  return getAuthBridgeCode(error) === 'PASSKEY_INVALID' ? PASSKEY_DEVICE_TEXTS.failed : extractApiErrorMessage(error)
}

/** How this person can confirm here; neither: a passkey is the only proof, and none can be used in this browser. */
interface Ways {
  code: boolean
  passkey: boolean
}

async function readWays(): Promise<Ways> {
  try {
    const { mfaService } = await import('@/services/mfa.service')
    const { enrolled, passkeys = 0, passkeyOnly } = await mfaService.getStatus()
    const passkey = passkeys > 0 && canUsePasskeys()
    return { code: enrolled || !(passkey || passkeyOnly), passkey }
  } catch {
    // Not known: the code, which says itself when it cannot be used
    return { code: true, passkey: false }
  }
}

function descriptionFor(ways: Ways | null): string {
  if (!ways) return 'This action requires MFA re-verification.'
  if (!ways.code) return ways.passkey ? 'This action requires MFA re-verification. Use your passkey to continue.' : PASSKEY_ELSEWHERE_TEXT
  return `This action requires MFA re-verification. Enter the code from your authenticator app${ways.passkey ? ', or use your passkey' : ''}.`
}

export function SudoVerifyDialog({ open, onSuccess, onCancel }: SudoVerifyDialogProps) {
  const [code, setCode] = useState('')
  const [isVerifying, setIsVerifying] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [ready, setReady] = useState(false)
  const ticket = useRef<string | null>(null)
  const codeAccepted = useRef(false)
  const [ways, setWays] = useState<Ways | null>(null)
  const [passkeyBusy, setPasskeyBusy] = useState(false)
  /** Changes each time the dialog opens or closes: an answer for an earlier one is not wanted. */
  const opening = useRef(0)

  const startTicket = async (isCurrent: () => boolean = () => true) => {
    ticket.current = null
    codeAccepted.current = false
    setReady(false)
    try {
      const started = await mfaSudoStart()
      if (!isCurrent()) return
      ticket.current = started
      setReady(true)
    } catch (err: unknown) {
      if (isCurrent()) setError(messageFor(err, 'Failed to start MFA verification'))
    }
  }

  useEffect(() => {
    opening.current += 1
    if (!open) {
      ticket.current = null
      return
    }
    setWays(null)
    setPasskeyBusy(false)
    setCode('')
    setError(null)
    setIsVerifying(false)
    let current = true
    void readWays().then((found) => {
      if (!current) return
      setWays(found)
      if (found.code) void startTicket(() => current)
    })
    return () => {
      current = false
      opening.current += 1
      ticket.current = null
    }
  }, [open])

  const handlePasskey = async () => {
    if (isVerifying) return
    const asked = opening.current
    const wanted = () => opening.current === asked
    setIsVerifying(true)
    setPasskeyBusy(true)
    setError(null)
    try {
      const { accountService } = await import('@/services/account.service')
      await accountService.passkeyReauth(wanted)
      if (wanted()) onSuccess()
    } catch (err: unknown) {
      if (wanted()) setError(passkeyMessageFor(err))
    } finally {
      if (wanted()) {
        setIsVerifying(false)
        setPasskeyBusy(false)
      }
    }
  }

  const handleVerify = async () => {
    const held = ticket.current
    if (code.length !== 6 || !held || isVerifying) return
    setIsVerifying(true)
    setError(null)

    try {
      // A code the API accepted is not sent again when only the final step failed.
      if (!codeAccepted.current) {
        await mfaVerify(held, code)
        codeAccepted.current = true
      }

      // New API tokens carrying a fresh mfaVerifiedAt; the ticket is consumed by this call.
      const tokens = await mfaSudoVerify(held)
      ticket.current = null

      // Somebody else signed in from another tab: their tokens stay, and this page loads again (ALY-317)
      if (!maySend(localStorage.getItem('access_token'))) return
      localStorage.setItem('access_token', tokens.accessToken)
      localStorage.setItem('refresh_token', tokens.refreshToken)

      onSuccess()
    } catch (err: unknown) {
      setError(messageFor(err, 'Invalid code. Please try again.'))
      setCode('')
      // A dead ticket is replaced so the next attempt can work; a wrong code keeps the same ticket.
      if (getAuthBridgeCode(err) === 'MFA_TICKET_INVALID') await startTicket()
    } finally {
      setIsVerifying(false)
    }
  }

  const nowhere = ways !== null && !ways.code && !ways.passkey

  return (
    <Dialog open={open} onOpenChange={(isOpen) => { if (!isOpen) onCancel() }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5" />
            Confirm your identity
          </DialogTitle>
          <DialogDescription>{descriptionFor(ways)}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          {ways?.code && (
            <div className="flex justify-center">
              <InputOTP
                maxLength={6}
                value={code}
                onChange={setCode}
                onComplete={handleVerify}
                autoFocus
              >
                <InputOTPGroup>
                  <InputOTPSlot index={0} />
                  <InputOTPSlot index={1} />
                  <InputOTPSlot index={2} />
                </InputOTPGroup>
                <InputOTPSeparator />
                <InputOTPGroup>
                  <InputOTPSlot index={3} />
                  <InputOTPSlot index={4} />
                  <InputOTPSlot index={5} />
                </InputOTPGroup>
              </InputOTP>
            </div>
          )}

          {ways?.passkey && (
            // Never natively disabled: it keeps the focus in the dialog while the device asks
            <Button
              variant={ways.code ? 'outline' : 'default'}
              className="w-full aria-disabled:opacity-50"
              autoFocus={!ways.code}
              aria-disabled={isVerifying}
              aria-busy={passkeyBusy}
              onClick={handlePasskey}
            >
              {passkeyBusy && <Loader2 className="h-4 w-4 animate-spin mr-2" />}
              Use your passkey
            </Button>
          )}

          {error && (
            <p role="alert" className="text-sm text-destructive text-center">{error}</p>
          )}

          <div className="flex gap-2 justify-end">
            <Button variant="outline" onClick={onCancel} disabled={isVerifying && !passkeyBusy}>
              {nowhere ? 'Close' : 'Cancel'}
            </Button>
            {(ways === null || ways.code) && (
              <Button onClick={handleVerify} disabled={code.length !== 6 || isVerifying || !ready}>
                {isVerifying && !passkeyBusy ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin mr-2" />
                    Verifying...
                  </>
                ) : (
                  'Verify'
                )}
              </Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
