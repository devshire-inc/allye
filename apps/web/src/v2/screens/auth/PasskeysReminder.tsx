import { usePasskeysEnabled } from '@/hooks/use-passkey-support'
import { isElectron } from '@/lib/desktop'
import { PASSKEYS_STAY_SIGNED_OUT_TEXT } from '@/lib/passkeys'

/**
 * Passkeys stay after a changed or reset password and after "Sign out everywhere". Nobody is signed in here, so the text says "if".
 * Nothing where the server has no passkeys, and nothing in the desktop app, whose sign-in knows none.
 */
export function PasskeysReminder() {
  if (!usePasskeysEnabled(!isElectron())) return null
  return (
    <p role="status" className="m-ay-0 rounded-ay-12 border border-ay-b bg-ay-as px-ay-14 py-ay-12 text-ay-md text-ay-t2">
      {PASSKEYS_STAY_SIGNED_OUT_TEXT}
    </p>
  )
}
