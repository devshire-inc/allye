import { describe, expect, it } from 'vitest'

import { LIVE_REQUEST_STATES } from '@/services/live.service'
import type { LiveRequest, LiveRequestAuditEntry, LiveRequestState } from '@/types/live.types'
import {
  currentRequest,
  remainingMs,
  REQUEST_FINAL_HOLD_MS,
  requestHoldEndsMs,
  requestShowing,
  requestViewState,
  type RequestLocal,
  type RequestViewState,
} from '../requests'

const T0 = Date.parse('2026-10-30T12:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()
const EXPIRES = T0 + 100_000

function request(over: Partial<LiveRequest> = {}): LiveRequest {
  return {
    id: 'req-1',
    kind: 'permission',
    tool: 'Edit',
    phrase: 'Edit src/app.ts',
    questions: null,
    risk: 'normal',
    state: 'pending',
    answerable: true,
    expiresAt: iso(EXPIRES),
    createdAt: iso(T0),
    decision: { summary: null },
    audit: [],
    ...over,
  }
}

const auditRow = (event: LiveRequestAuditEntry['event'], at: number): LiveRequestAuditEntry => ({ event, at: iso(at), actor: 'system', device: null, latencyMs: null })

const failure: RequestLocal = { kind: 'error', error: { title: 'Rate limited', message: 'Try again shortly.', isUnexpected: false } }
const LOCALS: (RequestLocal | null)[] = [
  null,
  { kind: 'submitting' },
  { kind: 'sent' },
  { kind: 'lost', by: 'terminal' },
  { kind: 'lost', by: 'allye' },
  { kind: 'expired' },
  failure,
]

const view = (over: Partial<LiveRequest>, local: RequestLocal | null = null, nowMs = T0 + 1_000, hasSecret = true) =>
  requestViewState(request(over), { hasSecret, nowMs, local })

describe('requestViewState (AC-05, BR-05)', () => {
  it('offers a pending answerable request only while the secret is in memory', () => {
    expect(view({})).toBe('answerable')
    expect(view({ answerable: false })).toBe('not_answerable')
    expect(view({}, null, T0 + 1_000, false)).toBe('not_answerable')
  })

  it.each<[LiveRequestState, RequestViewState]>([
    ['delivered', 'delivered'],
    ['undelivered', 'not_delivered'],
    ['terminal', 'terminal'],
    ['expired', 'expired'],
    ['answered', 'sent'],
  ])('reads the server state %s first, even with a stale answerable flag', (state, expected) => {
    expect(view({ state, answerable: true })).toBe(expected)
    expect(view({ state, answerable: false }, null, T0 + 1_000, false)).toBe(expected)
  })

  it('shows sent while the server still says answered: it never claims delivery early', () => {
    expect(view({ state: 'answered' })).toBe('sent')
    expect(view({ state: 'answered' }, { kind: 'sent' })).toBe('sent')
    expect(view({ state: 'answered' }, { kind: 'submitting' })).toBe('sent')
    expect(view({ state: 'answered' }, failure)).toBe('sent')
  })

  it('claims delivered only when the server state says so', () => {
    for (const state of LIVE_REQUEST_STATES) {
      for (const local of LOCALS) {
        for (const nowMs of [T0, EXPIRES + 1]) {
          if (state !== 'delivered') expect(view({ state }, local, nowMs)).not.toBe('delivered')
        }
      }
    }
  })

  it('shows the local facts over a list that has not caught up with a pending row', () => {
    expect(view({}, { kind: 'submitting' })).toBe('submitting')
    expect(view({}, { kind: 'sent' })).toBe('sent')
    expect(view({}, { kind: 'expired' })).toBe('expired')
    expect(view({}, failure)).toBe('error')
  })

  it('maps a 409 by the terminal to terminal and one by Allye to sent or what the server says later', () => {
    expect(view({}, { kind: 'lost', by: 'terminal' })).toBe('terminal')
    expect(view({ state: 'answered' }, { kind: 'lost', by: 'terminal' })).toBe('terminal')
    expect(view({}, { kind: 'lost', by: 'allye' })).toBe('sent')
    expect(view({ state: 'answered' }, { kind: 'lost', by: 'allye' })).toBe('sent')
    expect(view({ state: 'delivered' }, { kind: 'lost', by: 'allye' })).toBe('delivered')
    expect(view({ state: 'undelivered' }, { kind: 'lost', by: 'allye' })).toBe('not_delivered')
  })

  it('never reads a request that left pending as answerable again, in any combination', () => {
    const left = LIVE_REQUEST_STATES.filter((s) => s !== 'pending')
    for (const state of left) {
      for (const local of LOCALS) {
        for (const answerable of [true, false]) {
          for (const hasSecret of [true, false]) {
            for (const nowMs of [T0, EXPIRES, EXPIRES + 61_000]) {
              const seen = requestViewState(request({ state, answerable }), { hasSecret, nowMs, local })
              expect(['answerable', 'not_answerable', 'submitting', 'error']).not.toContain(seen)
            }
          }
        }
      }
    }
  })

  it('never goes back from an outcome the server confirmed to a pending view', () => {
    for (const local of [{ kind: 'sent' }, { kind: 'lost', by: 'terminal' }, { kind: 'lost', by: 'allye' }, { kind: 'expired' }] satisfies RequestLocal[]) {
      for (const hasSecret of [true, false]) {
        const seen = requestViewState(request(), { hasSecret, nowMs: T0 + 1_000, local })
        expect(['answerable', 'not_answerable', 'submitting']).not.toContain(seen)
      }
    }
  })
})

describe('remainingMs (AC-04)', () => {
  const expiresAt = iso(EXPIRES)

  it('counts down from expiresAt and the time passed in', () => {
    expect(remainingMs(expiresAt, T0)).toBe(100_000)
    expect(remainingMs(expiresAt, T0 + 99_999)).toBe(1)
  })

  it('is exact after a 61 s jump, with no tick in between', () => {
    expect(remainingMs(expiresAt, T0 + 1_000)).toBe(99_000)
    expect(remainingMs(expiresAt, T0 + 62_000)).toBe(38_000)
  })

  it('takes the server-adjusted time: a local clock 30 s behind changes nothing', () => {
    const localNow = T0 - 30_000
    const offset = 30_000
    expect(remainingMs(expiresAt, localNow + offset)).toBe(100_000)
  })

  it('stops at zero and reads an unreadable time as zero', () => {
    expect(remainingMs(expiresAt, EXPIRES)).toBe(0)
    expect(remainingMs(expiresAt, EXPIRES + 61_000)).toBe(0)
    expect(remainingMs('not a date', T0)).toBe(0)
  })
})

describe('requestViewState at the deadline (AC-04)', () => {
  it('stays answerable up to the last millisecond and expires at zero', () => {
    expect(view({}, null, EXPIRES - 1)).toBe('answerable')
    expect(view({}, null, EXPIRES)).toBe('expired')
  })

  it('expires a tab that slept past the deadline, with no event in between', () => {
    expect(view({}, null, EXPIRES + 61_000)).toBe('expired')
  })

  it('fails closed on an unreadable deadline', () => {
    expect(view({ expiresAt: 'not a date' })).toBe('expired')
  })

  it('turns a failed answer into expired at zero: there is nothing left to retry', () => {
    expect(view({}, failure, EXPIRES - 1)).toBe('error')
    expect(view({}, failure, EXPIRES)).toBe('expired')
  })

  it('keeps a request that was never offered as not answerable past the deadline', () => {
    expect(view({ answerable: false }, null, EXPIRES + 1)).toBe('not_answerable')
    expect(view({}, null, EXPIRES + 1, false)).toBe('not_answerable')
  })

  it('holds an accepted or sent decision past the deadline until the server speaks', () => {
    expect(view({}, { kind: 'submitting' }, EXPIRES + 1)).toBe('submitting')
    expect(view({}, { kind: 'sent' }, EXPIRES + 1)).toBe('sent')
    expect(view({ state: 'answered' }, null, EXPIRES + 1)).toBe('sent')
  })
})

describe('currentRequest', () => {
  const none = new Set<string>()
  const older = request({ id: 'older', createdAt: iso(T0) })
  const newer = request({ id: 'newer', createdAt: iso(T0 + 5_000) })

  it('picks the oldest pending answerable request, whatever the list order', () => {
    expect(currentRequest([newer, older], none)?.id).toBe('older')
    expect(currentRequest([older, newer], none)?.id).toBe('older')
  })

  it('skips a pending request that is not answerable', () => {
    expect(currentRequest([request({ id: 'closed', answerable: false }), newer], none)?.id).toBe('newer')
  })

  it('reads the state first: a request that left pending with a stale answerable is no offer', () => {
    expect(currentRequest([request({ state: 'terminal', answerable: true })], none)).toBeNull()
  })

  it('falls back to the newest witnessed request', () => {
    const list = [
      request({ id: 'seen-old', state: 'delivered', createdAt: iso(T0) }),
      request({ id: 'seen-new', state: 'terminal', createdAt: iso(T0 + 5_000) }),
      request({ id: 'unseen', state: 'expired', createdAt: iso(T0 + 9_000) }),
    ]
    expect(currentRequest(list, new Set(['seen-old', 'seen-new']))?.id).toBe('seen-new')
  })

  it('prefers a pending answerable request over a newer witnessed one', () => {
    const seen = request({ id: 'seen', state: 'answered', createdAt: iso(T0 + 9_000) })
    expect(currentRequest([seen, older], new Set(['seen']))?.id).toBe('older')
  })

  it('has nothing to show for an empty list or only unwitnessed rows', () => {
    expect(currentRequest([], none)).toBeNull()
    expect(currentRequest([request({ state: 'delivered' })], none)).toBeNull()
  })
})

describe('requestShowing and the final hold', () => {
  const seen = new Set(['req-1'])
  const none = new Set<string>()
  const CHANGED = T0 + 40_000

  it('shows a pending request, witnessed or not', () => {
    expect(requestShowing(request(), none, T0)).toBe(true)
  })

  it('counts a request that left pending only when this tab witnessed it', () => {
    const left = request({ state: 'delivered', audit: [auditRow('delivered', CHANGED)] })
    expect(requestShowing(left, none, CHANGED)).toBe(false)
    expect(requestShowing(request({ state: 'answered' }), none, CHANGED)).toBe(false)
    expect(requestShowing(left, seen, CHANGED)).toBe(true)
  })

  it('keeps an answered request until it reaches a final state, past any hold', () => {
    const answered = request({ state: 'answered', audit: [auditRow('answered', CHANGED)] })
    expect(requestShowing(answered, seen, CHANGED + 10 * REQUEST_FINAL_HOLD_MS)).toBe(true)
    expect(requestHoldEndsMs(answered)).toBeNull()
  })

  it.each<Exclude<LiveRequestState, 'pending' | 'answered'>>(['delivered', 'undelivered', 'terminal', 'expired'])('holds %s for 60 s from its own state change', (state) => {
    const req = request({ state, audit: [auditRow('opened', T0), auditRow('answered', T0 + 1_000), auditRow(state, CHANGED)] })
    expect(requestHoldEndsMs(req)).toBe(CHANGED + 60_000)
    expect(requestShowing(req, seen, CHANGED + 59_999)).toBe(true)
    expect(requestShowing(req, seen, CHANGED + 60_000)).toBe(false)
  })

  it('reads the hold from the expiry when the audit has no row of the state', () => {
    const req = request({ state: 'expired' })
    expect(requestHoldEndsMs(req)).toBe(EXPIRES + 60_000)
    expect(requestShowing(req, seen, EXPIRES + 60_000)).toBe(false)
  })

  it('never holds a final state on an unreadable time', () => {
    const req = request({ state: 'terminal', expiresAt: 'not a date', audit: [] })
    expect(requestShowing(req, seen, T0)).toBe(false)
  })
})
