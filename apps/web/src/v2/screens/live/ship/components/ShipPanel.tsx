import { useEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react'
import { PixelIcon } from '@v2/assets'
import { Button, IconButton } from '@v2/ui'

import type { LiveRun } from '@/types/live.types'

import type { SpriteSource } from '../art/crew'
import type { ShipPalette } from '../art/palette'
import type { PeekBy } from '../scene/scene'
import { panelOrder, type Team, type TeamMember } from '../model/teams'
import { TeamCard } from './TeamCard'

const HEADING = 'm-ay-0 flex items-center gap-ay-8 font-ay-hud text-ay-xs font-normal uppercase text-ay-a'

/** What the open card shows of its session: from its events and the answer feature, which only the selected one has. */
export interface OpenCard {
  runId: string
  /** The team as the ship shows it: a replay's at its cursor. */
  team: Team
  crew: readonly TeamMember[] | undefined
  older: boolean
  atMs: number | null
  asking: ReactNode
  details: ReactNode
  footer: ReactNode
}

export interface ShipPanelProps {
  teams: readonly Team[]
  runs: readonly LiveRun[]
  open: OpenCard | null
  picked: string | null
  highlighted: boolean
  palette: ShipPalette
  sprites: SpriteSource
  motion: boolean
  onOpen(runId: string): void
  onPick(runId: string, agent: string): void
  /** The member pointed at; null is nobody. */
  onPeek(runId: string, agent: string | null, by: PeekBy): void
  /** Ends the highlight of a team. */
  onShowAll(): void
  /** The end of the list: the phone's themes. */
  children?: ReactNode
  /** Absent on the phone, where the panel always shows. */
  onCollapse?: () => void
  /** The panel was just shown again from the keyboard's own control. */
  focusCollapse?: boolean
}

const keyboardFocus = (el: Element) => {
  try {
    return el.matches(':focus-visible')
  } catch {
    return true
  }
}

/**
 * The left panel (ALY-325 AC-05, AC-11): a card per live session, who needs the owner first, and the ended ones below. The order holds
 * while the pointer or the keyboard is in it, so no card moves away from a hand on its way to it.
 */
export function ShipPanel({ teams, runs, open, picked, highlighted, palette, sprites, motion, onOpen, onPick, onPeek, onShowAll, onCollapse, focusCollapse = false, children }: ShipPanelProps) {
  const [held, setHeld] = useState<readonly string[] | null>(null)
  const ordered = useMemo(() => panelOrder(teams, held), [teams, held])
  const byId = useMemo(() => new Map(runs.map((run) => [run.id, run])), [runs])
  const hold = () => setHeld((before) => before ?? ordered.map((team) => team.runId))
  const inside = useRef({ pointer: false, keyboard: false })
  const release = () => {
    if (!inside.current.pointer && !inside.current.keyboard) setHeld(null)
  }
  const onFocus = (event: FocusEvent) => {
    if (!keyboardFocus(event.target)) return
    inside.current.keyboard = true
    hold()
  }
  const onBlur = (event: FocusEvent) => {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
    inside.current.keyboard = false
    release()
  }

  // A pick on the ship shows its row.
  const list = useRef<HTMLDivElement>(null)
  const openId = open?.runId ?? null
  useEffect(() => {
    if (picked !== null) list.current?.querySelector('[data-picked]')?.scrollIntoView?.({ block: 'nearest' })
  }, [picked, openId])
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && picked !== null && !event.defaultPrevented && openId !== null) onPick(openId, picked)
  }

  const card = (team: Team) => {
    const run = byId.get(team.runId)
    if (run === undefined) return null
    const own = open?.runId === team.runId ? open : null
    return (
      <li key={team.runId}>
        <TeamCard
          team={own?.team ?? team}
          run={run}
          palette={palette}
          sprites={sprites}
          open={own !== null}
          picked={own === null ? null : picked}
          atMs={own?.atMs ?? null}
          motion={motion}
          onOpen={() => onOpen(team.runId)}
          onPick={(agent) => onPick(team.runId, agent)}
          onPeek={(agent, by) => onPeek(team.runId, agent, by)}
          asking={own?.asking}
          crew={own?.crew}
          older={own?.older}
          details={own?.details}
          footer={own?.footer}
        />
      </li>
    )
  }
  const live = ordered.filter((team) => !team.ended)
  const ended = ordered.filter((team) => team.ended)
  return (
    <aside aria-label="Sessions" data-part="ship-panel" className="live-ship-panel flex min-h-ay-0 flex-col border border-ay-b bg-ay-bg" onKeyDown={onKeyDown}>
      <div className="flex min-h-ay-40 items-center gap-ay-8 px-ay-12 pt-ay-6">
        <h2 className={`${HEADING} flex-1`}>
          sessions <span className="text-ay-m">{live.length}</span>
        </h2>
        {highlighted ? (
          <Button variant="secondary" size="sm" className="font-mono coarse:h-ay-tree-row-touch" onClick={onShowAll}>
            Show all
          </Button>
        ) : null}
        {onCollapse === undefined ? null : <IconButton size="sm" variant="ghost" autoFocus={focusCollapse} label="Hide the sessions" icon={<PixelIcon name="panelleftclose" />} onClick={onCollapse} />}
      </div>
      {/* `relative` keeps the words for a screen reader, which are absolute, inside this scroll box and not on the page. */}
      <div
        ref={list}
        className="relative flex min-h-ay-0 flex-1 flex-col gap-ay-12 overflow-y-auto px-ay-10 pb-ay-12 pt-ay-6"
        onPointerEnter={() => {
          inside.current.pointer = true
          hold()
        }}
        onPointerLeave={() => {
          inside.current.pointer = false
          release()
        }}
        onFocus={onFocus}
        onBlur={onBlur}
      >
        {live.length === 0 ? <p className="m-ay-0 px-ay-2 text-ay-sm text-ay-m">No session is running.</p> : <ul className="m-ay-0 flex list-none flex-col gap-ay-10 p-ay-0">{live.map(card)}</ul>}
        {ended.length === 0 ? null : (
          <>
            <h2 className={`${HEADING} px-ay-2`}>
              ended <span className="text-ay-m">{ended.length}</span>
            </h2>
            <ul className="m-ay-0 flex list-none flex-col gap-ay-10 p-ay-0">{ended.map(card)}</ul>
          </>
        )}
        {children === undefined ? null : (
          <>
            <h2 className={`${HEADING} px-ay-2`}>themes</h2>
            {children}
          </>
        )}
      </div>
    </aside>
  )
}
