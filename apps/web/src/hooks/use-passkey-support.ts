import { useEffect, useState } from 'react'

import { passkeysEnabled } from '@/lib/api/passkeys'
import { canUsePasskeys } from '@/lib/passkeys'

/** Whether the server has passkeys; false until it answered. With `ask` false nothing is asked. */
export function usePasskeysEnabled(ask = true): boolean {
  const [enabled, setEnabled] = useState(false)
  useEffect(() => {
    if (!ask) return
    let live = true
    void passkeysEnabled().then((answer) => {
      if (live) setEnabled(answer)
    })
    return () => {
      live = false
    }
  }, [ask])
  return ask && enabled
}

/** Whether a person can use a passkey here: the server has them, and so has this browser. */
export function usePasskeySupport(): boolean {
  return usePasskeysEnabled(canUsePasskeys())
}
