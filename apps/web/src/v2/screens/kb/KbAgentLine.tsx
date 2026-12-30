import { useMemo } from 'react'
import { buildHierarchy } from '@/components/kb/kb-tree-utils'
import { useKbUserName } from '@/hooks/use-kb'
import { kbStrings } from '@/lib/kb-strings'
import type { KbSpaceActivityItem, KbTreeNode } from '@/types/kb.types'
import { useKbSpaceActivity } from './kb-activity-queries'
import { kbHomeStrings } from './kb-home-state'

const h = kbHomeStrings.spaceHome.agentLine
const MAX_SECTIONS = 2
const MAX_ACTORS = 2
const MAX_DEPTH = 8
const LINE = 'm-ay-0 flex flex-wrap items-center gap-x-ay-8 font-mono text-ay-sm text-ay-m'

/** Titles of the top-level pages that hold the items (the page itself when it is top-level), first seen first. */
function touchedSections(items: readonly KbSpaceActivityItem[], nodes: readonly KbTreeNode[]): string[] {
  const { parentOf } = buildHierarchy([...nodes])
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const titles: string[] = []
  for (const item of items) {
    let cursor: string | null = item.id
    let root: KbTreeNode | undefined
    for (let depth = 0; cursor && depth < MAX_DEPTH; depth += 1) {
      const node = byId.get(cursor)
      if (!node) break
      root = node
      cursor = parentOf.get(cursor) ?? null
    }
    if (root && cursor === null) {
      const title = root.title || kbStrings.sidebar.untitled
      if (!titles.includes(title)) titles.push(title)
    }
  }
  return titles.slice(0, MAX_SECTIONS)
}

/** Member name of an actor; an unknown member shows the client name, else nothing (never the id). */
function ActorName({ item, first }: { item: KbSpaceActivityItem; first: boolean }) {
  const name = useKbUserName(item.actor_id)
  const label = name !== kbStrings.shell.unknownUser ? name : (item.actor_client ?? '')
  if (!label) return null
  return <span>{first ? h.by(label) : label} </span>
}

function actorList(items: readonly KbSpaceActivityItem[]): KbSpaceActivityItem[] {
  const seen = new Set<string>()
  const out: KbSpaceActivityItem[] = []
  for (const item of items) {
    if (seen.has(item.actor_id)) continue
    seen.add(item.actor_id)
    out.push(item)
  }
  return out.slice(0, MAX_ACTORS)
}

interface Props {
  spaceKey: string
  /** Tree nodes of the space, already loaded by the screen. */
  nodes: readonly KbTreeNode[]
}

/**
 * Agent-activity line of the space home (ALY-160.5, BR-03, AC-06, AC-07): "N agent updates today", the
 * sections touched, the latest actors and the mission label, as plain text (no live region, no control,
 * no review state). Hidden while loading and on any failure; a space without pages gets the new-space sentence.
 */
export function KbAgentLine({ spaceKey, nodes }: Props) {
  const brandNew = nodes.length === 0
  const activity = useKbSpaceActivity(brandNew ? undefined : spaceKey)
  const agentItems = useMemo(() => (activity.data?.items ?? []).filter((i) => i.source === 'agent'), [activity.data])
  const sections = useMemo(() => touchedSections(agentItems, nodes), [agentItems, nodes])

  if (brandNew) {
    return (
      <p data-testid="kb-agent-line-new" className={LINE}>
        {h.newSpace}
      </p>
    )
  }
  const count = activity.data?.agent_updates_24h ?? 0
  if (!activity.isSuccess || count <= 0 || agentItems.length === 0) return null

  const actors = actorList(agentItems)
  const mission = agentItems.find((i) => i.mission_ref)?.mission_ref
  return (
    <p data-testid="kb-agent-line" className={LINE}>
      <span className="text-ay-t">{h.count(count)} </span>
      {sections.length > 0 ? <span>{h.sections(sections.join(', '))} </span> : null}
      {actors.map((item, index) => (
        <ActorName key={item.actor_id} item={item} first={index === 0} />
      ))}
      {mission ? <span>{h.mission(mission)}</span> : null}
    </p>
  )
}
