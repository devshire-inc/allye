import { useCallback, useEffect, useRef, useState } from 'react'

import { getLegalVersions, type LegalVersions } from '@/lib/api/legal'

// Legal versions for the terms checkbox (ALY-244). Local state on purpose: auth routes carry no query cache.
// Results of superseded calls and of an unmounted hook are ignored.

type Status = 'loading' | 'ready' | 'error'

export interface UseLegalVersions {
  versions: LegalVersions | null
  status: Status
  refetch: () => Promise<void>
}

export function useLegalVersions(): UseLegalVersions {
  const [state, setState] = useState<{ versions: LegalVersions | null; status: Status }>({
    versions: null,
    status: 'loading',
  })
  const callId = useRef(0)
  const mounted = useRef(true)

  const load = useCallback(async () => {
    const id = ++callId.current
    setState({ versions: null, status: 'loading' })
    try {
      const versions = await getLegalVersions()
      if (mounted.current && id === callId.current) setState({ versions, status: 'ready' })
    } catch {
      if (mounted.current && id === callId.current) setState({ versions: null, status: 'error' })
    }
  }, [])

  useEffect(() => {
    mounted.current = true
    void load()
    return () => {
      mounted.current = false
    }
  }, [load])

  return { versions: state.versions, status: state.status, refetch: load }
}
