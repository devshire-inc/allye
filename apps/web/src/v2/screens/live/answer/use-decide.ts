import { runWithReauthRetry } from '@v2/ui'
import { useCallback, useRef, useState } from 'react'

import { liveService } from '@/services/live.service'
import type { LiveRequest, LiveRequestDecision, LiveRequestSecret } from '@/types/live.types'

import type { RequestLocal, RequestOutcome } from '../model/requests'

import { CHANGED_ANSWER_OUTCOME, decisionOutcome, NOT_ANSWERABLE_OUTCOME, resultUnknown } from './decide-errors'

// One decision per submit (ALY-270 AC-19). The lock is a ref taken before the first await, so two clicks in one tick, or
// Enter plus click, send one request. No `useMutation`: its cache would keep the variables and the error past the wipe.
// The hash and the nonce live only in this call's scope, read from the holder of `useLiveRequests`, which also drops them
// once the request leaves pending, so a retry of the same decision sends the same body and gets the original result.

export interface UseDecideResult {
  /** Settles when the call does and never rejects. */
  submit(decision: LiveRequestDecision): Promise<void>
  submitting: boolean
  outcome: RequestOutcome | null
}

type DecidableRequest = Pick<LiveRequest, 'id' | 'state' | 'answerable'>

interface LocalState {
  id: string
  value: RequestLocal
}

const NEVER_CONFIRMED = () => Promise.resolve(false)

/**
 * `requestReauth` is the fresh-confirmation prompt (ALY-291 AC-17, BR-07): asked only when the server answers REAUTH_REQUIRED,
 * once, and the same body is sent again when it resolves true. The lock stays taken through the prompt.
 */
export function useDecide(
  { id, state, answerable }: DecidableRequest,
  secretOf: (id: string) => LiveRequestSecret | undefined,
  requestReauth: () => Promise<boolean> = NEVER_CONFIRMED,
): UseDecideResult {
  const reauthRef = useRef(requestReauth)
  reauthRef.current = requestReauth
  const inFlight = useRef(new Set<string>())
  /** Request ids only: an attempt ended with no word on whether it landed, and no later attempt confirmed it. */
  const unknownResult = useRef(new Set<string>())
  const [local, setLocal] = useState<LocalState | null>(null)
  if (local?.id !== id) {
    // Another request: its state is gone, unless it is back while its call is still out, which `settle` must reach.
    const next: LocalState | null = inFlight.current.has(id) ? { id, value: { kind: 'submitting' } } : null
    if (local !== null || next !== null) setLocal(next)
  }

  const submit = useCallback(
    async (decision: LiveRequestDecision) => {
      if (inFlight.current.has(id)) return
      const secret = state === 'pending' && answerable ? secretOf(id) : undefined
      if (secret === undefined) {
        setLocal({ id, value: NOT_ANSWERABLE_OUTCOME })
        return
      }
      inFlight.current.add(id)
      // A response that outlived its request finds another id or nothing here, and writes nothing.
      const settle = (value: RequestOutcome) => setLocal((held) => (held?.id === id ? { id, value } : held))
      setLocal({ id, value: { kind: 'submitting' } })
      try {
        // The body is built once from this call's secret, so a retry sends the same bytes and the server's fingerprint holds.
        const body = { hash: secret.hash, nonce: secret.nonce, decision }
        await runWithReauthRetry(
          () => liveService.decide(id, body),
          () => reauthRef.current(),
        )
        unknownResult.current.delete(id)
        settle({ kind: 'sent' })
      } catch (error) {
        const outcome = decisionOutcome(error)
        if (resultUnknown(outcome)) unknownResult.current.add(id)
        const changed = outcome.kind === 'lost' && outcome.by === 'allye' && unknownResult.current.has(id)
        settle(changed ? CHANGED_ANSWER_OUTCOME : outcome)
      } finally {
        inFlight.current.delete(id)
      }
    },
    [id, state, answerable, secretOf],
  )

  const current = local?.id === id ? local.value : null
  return { submit, submitting: current?.kind === 'submitting', outcome: current?.kind === 'submitting' ? null : current }
}
