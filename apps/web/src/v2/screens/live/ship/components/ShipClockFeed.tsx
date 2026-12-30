import { useEffect } from 'react'

import { useLiveNow } from '@/hooks/use-live-clock'

import type { ShipStore } from '../model/ship-store'

/** Takes the 1 Hz Live clock into the store from a leaf, so the tick renders nothing else (ALY-267 AC-51). */
export function ShipClockFeed({ store }: { store: ShipStore }) {
  const now = useLiveNow()
  useEffect(() => store.setNow(now), [store, now])
  return null
}
