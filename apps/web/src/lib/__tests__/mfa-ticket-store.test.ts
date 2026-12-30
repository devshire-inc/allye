import { beforeEach, describe, expect, it } from 'vitest'

import { clearMfaTicket, getMfaTicket, MFA_TICKET_TTL_MS, setMfaTicket, setMfaTicketClock } from '../mfa-ticket-store'

describe('mfa-ticket-store', () => {
  beforeEach(() => {
    setMfaTicketClock()
    clearMfaTicket()
  })

  it('is empty until a ticket is set', () => {
    expect(getMfaTicket()).toBeNull()
  })

  it('keeps the ticket and purpose across reads (survives navigation)', () => {
    setMfaTicket('t-1', 'login_mfa')
    expect(getMfaTicket()).toEqual({ ticket: 't-1', purpose: 'login_mfa' })
    expect(getMfaTicket()).toEqual({ ticket: 't-1', purpose: 'login_mfa' })
  })

  it('replaces the previous ticket and clears on demand', () => {
    setMfaTicket('t-1', 'setup')
    setMfaTicket('t-2', 'sudo')
    expect(getMfaTicket()).toEqual({ ticket: 't-2', purpose: 'sudo' })
    clearMfaTicket()
    expect(getMfaTicket()).toBeNull()
  })

  it('never writes to web storage', () => {
    setMfaTicket('secret-ticket', 'setup')
    expect(JSON.stringify([Object.entries(sessionStorage), Object.entries(localStorage)])).not.toContain('secret-ticket')
  })

  it('expires at the absolute client TTL and then returns null (injected clock)', () => {
    let now = 1_000
    setMfaTicketClock(() => now)
    setMfaTicket('t-1', 'login_mfa')
    now += MFA_TICKET_TTL_MS - 1
    expect(getMfaTicket()).toEqual({ ticket: 't-1', purpose: 'login_mfa' })
    now += 1
    expect(getMfaTicket()).toBeNull()
    now -= 1
    expect(getMfaTicket()).toBeNull()
  })

  it('the TTL is stamped at set: a new ticket starts a new window', () => {
    let now = 0
    setMfaTicketClock(() => now)
    setMfaTicket('t-1', 'setup')
    now = MFA_TICKET_TTL_MS - 10
    setMfaTicket('t-2', 'setup')
    now = MFA_TICKET_TTL_MS + 10
    expect(getMfaTicket()).toEqual({ ticket: 't-2', purpose: 'setup' })
  })
})
