// In-memory holder of the MFA ticket (ALY-228, D-02, BR-02). Module state only: it survives SPA navigation
// (/login -> /mfa/verify -> /mfa/setup) and is lost on a page reload, which sends the user back to login.
// Never persisted, never logged. Cleared on success and on MFA_TICKET_INVALID.

export type MfaTicketPurpose = 'login_mfa' | 'setup' | 'sudo'

export interface HeldMfaTicket {
  ticket: string
  purpose: MfaTicketPurpose
}

/** The API ticket lives 5 minutes from issue; the client forgets it at the same absolute age (ALY-228). */
export const MFA_TICKET_TTL_MS = 5 * 60 * 1000

let held: (HeldMfaTicket & { expiresAt: number }) | null = null
let clock: () => number = () => Date.now()

/** Test seam: replaces the clock (pass nothing to restore). */
export function setMfaTicketClock(next?: () => number): void {
  clock = next ?? (() => Date.now())
}

export function setMfaTicket(ticket: string, purpose: MfaTicketPurpose): void {
  held = { ticket, purpose, expiresAt: clock() + MFA_TICKET_TTL_MS }
}

export function getMfaTicket(): HeldMfaTicket | null {
  if (!held) return null
  if (clock() >= held.expiresAt) {
    held = null
    return null
  }
  return { ticket: held.ticket, purpose: held.purpose }
}

/** False once a newer sign-in took over: an accepted one clears the ticket, another MFA one replaces it (ALY-316). */
export function holdsMfaTicket(ticket: string): boolean {
  return held?.ticket === ticket
}

export function clearMfaTicket(): void {
  held = null
}
