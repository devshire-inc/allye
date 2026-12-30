import { useState, useEffect, useRef } from 'react'
import { Loader2, ShieldCheck } from 'lucide-react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { InputOTP, InputOTPGroup, InputOTPSlot, InputOTPSeparator } from '@/components/ui/input-otp'
import { getAuthBridgeCode, mfaSudoStart, mfaSudoVerify, mfaVerify, type AuthBridgeErrorCode } from '@/lib/api/auth-bridge'
import { maySend } from '@/lib/session-takeover'

interface SudoVerifyDialogProps {
  open: boolean
  onSuccess: () => void
  onCancel: () => void
}

// Step-up (ALY-228.2, AC-05): sudo-start (bearer) -> verify with the sudo ticket -> sudo-verify. The ticket is
// held in this component only (never in the shared login ticket store), is reused after a wrong code and is
// replaced when the API says it is gone. No Supabase client or token is involved.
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

export function SudoVerifyDialog({ open, onSuccess, onCancel }: SudoVerifyDialogProps) {
  const [code, setCode] = useState('')
  const [isVerifying, setIsVerifying] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [ready, setReady] = useState(false)
  const ticket = useRef<string | null>(null)
  const codeAccepted = useRef(false)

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
    if (!open) {
      ticket.current = null
      return
    }
    setCode('')
    setError(null)
    setIsVerifying(false)
    let current = true
    void startTicket(() => current)
    return () => {
      current = false
      ticket.current = null
    }
  }, [open])

  const handleVerify = async () => {
    const held = ticket.current
    if (code.length !== 6 || !held) return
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

  return (
    <Dialog open={open} onOpenChange={(isOpen) => { if (!isOpen) onCancel() }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5" />
            Confirm your identity
          </DialogTitle>
          <DialogDescription>
            This action requires MFA re-verification. Enter the code from your authenticator app.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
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

          {error && (
            <p className="text-sm text-destructive text-center">{error}</p>
          )}

          <div className="flex gap-2 justify-end">
            <Button variant="outline" onClick={onCancel} disabled={isVerifying}>
              Cancel
            </Button>
            <Button onClick={handleVerify} disabled={code.length !== 6 || isVerifying || !ready}>
              {isVerifying ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin mr-2" />
                  Verifying...
                </>
              ) : (
                'Verify'
              )}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
