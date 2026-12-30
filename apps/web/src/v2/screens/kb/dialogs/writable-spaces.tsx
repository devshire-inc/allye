import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useCan } from '@v2/access'
import { useKbTreeData } from '../kb-queries'

/** Gates that read the target space's own tree capabilities (the `kb.*` capability rows). */
export type KbSpaceGate =
  | 'kb.page.create-child'
  | 'kb.space.empty.create'
  | 'kb.page.empty.templates'
  | 'kb.copy.target'

export interface KbSpaceTarget {
  key: string
  gate: KbSpaceGate
}

type Status = 'yes' | 'no'

/** Renders nothing: reads the space's tree (shared query) and reports whether `gate` allows the caller. */
function Probe({ space, gate, onStatus }: { space: string; gate: KbSpaceGate; onStatus: (key: string, status: Status | null) => void }) {
  const tree = useKbTreeData(space)
  const allowed = useCan(gate, { kbCapabilities: tree.data?.capabilities })
  const settled = !tree.isPending
  useEffect(() => {
    onStatus(space, settled ? (allowed ? 'yes' : 'no') : null)
  }, [space, settled, allowed, onStatus])
  return null
}

export interface KbWritableSpaces {
  /** Mount these once: they fetch the trees and report the gates. */
  probes: ReactNode
  /** Keys whose gate allows, in `targets` order. */
  writable: string[]
  /** A target has not answered yet. */
  loading: boolean
}

/**
 * Which of `targets` the caller may write, per its tree capabilities through the `@v2/access` gate (never a
 * permission check): one `Probe` per target, because hooks cannot run in a loop.
 */
export function useKbWritableSpaces(targets: readonly KbSpaceTarget[]): KbWritableSpaces {
  const [status, setStatus] = useState<Record<string, Status | null>>({})
  const onStatus = useCallback((key: string, next: Status | null) => {
    setStatus((previous) => (previous[key] === next ? previous : { ...previous, [key]: next }))
  }, [])
  const signature = targets.map((target) => `${target.key}:${target.gate}`).join('|')
  const probes = useMemo(
    () =>
      targets.map((target) => <Probe key={`${target.key}:${target.gate}`} space={target.key} gate={target.gate} onStatus={onStatus} />),
    // `signature` stands for the content of `targets`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [signature, onStatus],
  )
  return {
    probes,
    writable: targets.filter((target) => status[target.key] === 'yes').map((target) => target.key),
    loading: targets.some((target) => !status[target.key]),
  }
}
