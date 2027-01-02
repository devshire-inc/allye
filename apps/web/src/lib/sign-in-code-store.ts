// Where the open requests of a sign-in by code stay (lib/api/sign-in-code.ts reads and writes them). Apart from it and
// small, because every start and end of a session forgets them and so this file is part of the first load.

const KEY = 'allye_sign_in_code'

/** Used only where the browser refuses the tab storage. */
let memory: string | null = null

export function readSignInCodes(): string | null {
  if (memory !== null) return memory
  try {
    return window.sessionStorage.getItem(KEY)
  } catch {
    return null
  }
}

export function writeSignInCodes(raw: string): void {
  memory = null
  try {
    window.sessionStorage.setItem(KEY, raw)
  } catch {
    memory = raw
  }
}

/** Forgets the addresses and requests of this tab. */
export function forgetSignInCodes(): void {
  memory = null
  try {
    window.sessionStorage.removeItem(KEY)
  } catch {
    // storage unavailable
  }
}
