import { createContext, useCallback, useEffect, useRef, useState, type RefObject } from 'react'

import type { TreeModel, TreeNode } from '../model/tree'

// Follow mode of the flight-log tree (ALY-264 AC-22, AC-32, D-21). The tree model stays pure (`model/tree.ts`); the
// follow state, the "N new" counter and the scrolling live here. Following is the default: the open state is the
// model's defaults (AC-26) and the active node (else the newest one) is kept in view, `nearest` as AC-22 says, by
// moving only what scrolls the tree: the list while it has its own scroll, the page (`main`) when it does not (the
// phone, LV-151). Opening a session lands there. Opening or folding a node (`toggle`), or the user scrolling the tree
// (`USER_SCROLL_KEYS`, wheel, touch, the scrollbar) stops following, so nothing moves under someone reading; the
// manual open states stay and the counter then shows the visible changes applied to the run since the pause (calls
// started or ended, phrases, task moves, state rows: one counter per run, D-21). `resume` (the jump pill) follows
// again and clears the manual opens and the expanded trails (`trailEpoch`), and so does a session pick in the strip
// (`pickKey`, the selected session included); a run switch resets everything. Picking a
// task (`pickTask`, AC-32) opens its node, scrolls it into view and highlights it for 2 s (a timer, cleared on
// unmount), and counts as a manual open; a reveal (`reveal`, ALY-267 D-22) does the same to any node by id, once per `seq`.
// Expanding a trail is the trail's own state and never stops following. With a pinned Captain card (ALY-284 AC-15) the
// kept node stops below it (`pinnedRef`, its height read at scroll time); `scrollIntoView` and the browser's focus scroll
// get the same room from the CSS scroll margin the card writes. While only the captain works (`captainSolo`, AC-22) the
// pill's jump lands on that card and takes the focus there; the kept node follows as ever. While the Finish node reads
// finishing it is the active place and is kept ahead of any node (ALY-284.20, amending C-05): it stays out of the model,
// so `activeNodeId` and the tally do not know it, and with the clarity layer off the list simply holds no such row.

/** How long a picked task's node is highlighted (AC-32). */
export const HIGHLIGHT_MS = 2000

/**
 * The trail fold epoch of the tree (`Follow.trailEpoch`), read by every `ActivityTrail`: a trail expanded under an
 * older epoch reads as folded, so a resume folds every expanded trail without remounting the rows.
 */
export const TrailFoldEpoch = createContext(0)

const NO_OPEN: ReadonlyMap<string, boolean> = new Map()

/** A vertical drag shorter than this is a tap or a horizontal swipe of the strip or the tabs, not a scroll. */
const TOUCH_SCROLL_MIN = 8
const USER_SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'])

/**
 * Visible changes applied to a run, as one tally (AC-22): every call counts once when it starts and once when it
 * ends, every phrase of its trail (the received count), every task move and every state row. The "N new" of a pause
 * is the tally now minus the tally at the pause.
 */
export function visibleChanges(model: TreeModel): number {
  let n = model.rootRows.length
  for (const node of model.nodes) {
    for (const row of node.rows) {
      if (row.kind === 'call') {
        const trail = row.entry.trail ?? null
        const phrases = trail === null ? 0 : Math.max(trail.count ?? trail.items.length, trail.items.length)
        n += 1 + (row.entry.active ? 0 : 1) + phrases
      } else if (row.kind === 'task' || row.kind === 'state') n += 1
    }
  }
  return n
}

/** The node to keep in view: the last node open by default (running, else waiting while nothing runs), else none. */
export function activeNodeId(model: TreeModel): string | null {
  for (let i = model.nodes.length - 1; i >= 0; i -= 1) if (model.nodes[i].defaultOpen === true) return model.nodes[i].id
  return null
}

/** The node that started last, for a session with nothing active: a finished or idle run lands on where it stopped. */
function newestNodeId(model: TreeModel): string | null {
  let newest: TreeNode | null = null
  for (const n of model.nodes) {
    if (n.startedAt !== null && (newest?.startedAt == null || Date.parse(n.startedAt) >= Date.parse(newest.startedAt))) newest = n
  }
  return newest?.id ?? null
}

/** The node of a task: its task node, else the first node holding a call or a move of that task ("Other"). */
function taskNode(model: TreeModel, key: string): TreeNode | null {
  const own = model.nodes.find((n) => n.taskKey === key)
  if (own !== undefined) return own
  return model.nodes.find((n) => n.rows.some((r) => (r.kind === 'call' || r.kind === 'task') && r.entry.taskKey === key)) ?? null
}

/** The Finish node while it reads finishing: a row of the list, no model node. */
const liveFinish = (list: HTMLElement | null) => list?.querySelector<HTMLElement>('li[data-finish-live]') ?? null

/** The node row element of `id` inside the list (attribute compared, never a selector built from the id). */
function nodeElement(list: HTMLElement | null, id: string): HTMLElement | null {
  if (list === null) return null
  for (const el of list.querySelectorAll<HTMLElement>('li[data-node-id]')) if (el.getAttribute('data-node-id') === id) return el
  return null
}

interface FollowState {
  runId: string
  /** The session pick the state belongs to (`UseFollowInput.pickKey`): a new pick follows again. */
  pickKey: number
  following: boolean
  /** Manual open states by node id (empty while following: a resume clears them). */
  open: ReadonlyMap<string, boolean>
  /** `visibleChanges` at the pause (0 while following). */
  base: number
  /** Bumped by every resume (pill or session pick): the trails fold back (their expanded state is keyed by it). */
  trailEpoch: number
  /** Bumped by the jump pill only: scroll to the active node and move the focus there. */
  jump: number
  /** The picked node and the pick number (a new pick of the same node restarts the 2 s). */
  highlight: { id: string; seq: number } | null
  /** `seq` of the last reveal applied (0 before the first): a reveal applies once, and a resume never undoes that. */
  revealSeq: number
}

const initial = (runId: string, pickKey: number): FollowState => ({
  runId,
  pickKey,
  following: true,
  open: NO_OPEN,
  base: 0,
  trailEpoch: 0,
  jump: 0,
  highlight: null,
  revealSeq: 0,
})

/** Following again: the manual opens cleared, the counter reset, the expanded trails folded. */
const resumed = (s: FollowState): FollowState => ({ ...s, following: true, open: NO_OPEN, base: 0, trailEpoch: s.trailEpoch + 1 })

/** The state of this run and session pick: a run switch resets it (D-21), a new pick of the session resumes (AC-22). */
function current(s: FollowState, runId: string, pickKey: number): FollowState {
  if (s.runId !== runId) return initial(runId, pickKey)
  return s.pickKey === pickKey ? s : { ...resumed(s), pickKey }
}

/** The state after a manual open: paused (the tally taken at the pause), with `id` open or folded. */
function paused(s: FollowState, model: TreeModel, id: string, isOpen: boolean): FollowState {
  const base = s.following ? visibleChanges(model) : s.base
  return { ...s, following: false, open: new Map(s.open).set(id, isOpen), base }
}

/** A manual open that also highlights the node for 2 s (a task pick, a reveal). */
const highlighted = (s: FollowState, model: TreeModel, id: string): FollowState => ({
  ...paused(s, model, id, true),
  highlight: { id, seq: (s.highlight?.seq ?? 0) + 1 },
})

/** The state with `reveal` applied, once its node is in the tree; a reveal waits for a node still to come. */
function revealed(s: FollowState, reveal: NodeReveal | null, model: TreeModel): FollowState {
  if (reveal === null || reveal.seq === s.revealSeq || !model.nodes.some((n) => n.id === reveal.nodeId)) return s
  return { ...highlighted(s, model, reveal.nodeId), revealSeq: reveal.seq }
}

/** The room the pinned card takes, rounded up: a row one fraction of a pixel under it is still under it. */
export const pinnedHeight = (pinned: Element | null | undefined): number => Math.ceil(pinned?.getBoundingClientRect().height ?? 0)

/** `scrollIntoView({ block: 'nearest' })` on `scroller` alone: it would also move every scroller around it. `margin` is covered by the pinned card. */
function keepInView(scroller: HTMLElement, el: HTMLElement, margin: number): void {
  const box = scroller.getBoundingClientRect()
  const r = el.getBoundingClientRect()
  const top = box.top + margin
  const above = r.top < top
  const below = r.bottom > box.bottom
  // In the box, or a node taller than the box that fills it: nothing moves under the reader.
  if (above === below) return
  const tall = r.height > box.bottom - top
  scroller.scrollTop += (above ? !tall : tall) ? r.top - top : r.bottom - box.bottom
}

/** The list scrolls itself (desktop); without its own scroll the page does. */
const hasOwnScroll = (list: HTMLElement) => list.scrollHeight > list.clientHeight

/** The list's box intersects the viewport (a list the user scrolled away from is never brought back). */
function inViewport(el: HTMLElement): boolean {
  const r = el.getBoundingClientRect()
  const view = el.ownerDocument.defaultView
  const height = view?.innerHeight ?? 0
  const width = view?.innerWidth ?? 0
  return r.bottom > 0 && r.right > 0 && r.top < height && r.left < width
}

/**
 * A pick, a reveal or a jump: the node's top right below the pinned card; `nearest` would land a node taller than the
 * list on its end, the head out of sight. A list with its own scroll moves alone, because `scrollIntoView` moves every
 * scroller and the page would take the tabs holding the keyboard off screen; the page moves only to bring back a list
 * that is off it. Without its own scroll the page is the scroller, and `li` carries the card's scroll margin.
 */
function landOn(list: HTMLElement, el: HTMLElement, margin: number): void {
  if (!hasOwnScroll(list)) {
    el.scrollIntoView({ block: 'start' })
    return
  }
  list.scrollTop += el.getBoundingClientRect().top - (list.getBoundingClientRect().top + margin)
  if (!inViewport(list)) list.scrollIntoView({ block: 'nearest' })
}

/** A node to open, scroll to and highlight (ALY-267 contract 10); a new `seq` is a new request. */
export interface NodeReveal {
  nodeId: string
  seq: number
}

export interface UseFollowInput {
  runId: string
  model: TreeModel
  /**
   * Bumped by every session pick in the strip, the selected session included (AC-22): a change follows again. The
   * value the hook mounts with is no pick.
   */
  pickKey?: number
  /** Null or absent: the tree behaves as if reveals did not exist. */
  reveal?: NodeReveal | null
  /** The pinned Captain card (ALY-284 AC-15): the kept node stops below it. */
  pinnedRef?: RefObject<HTMLElement | null>
  /** No step running and the session not ended (ALY-284 AC-22): the jump goes to the pinned card. */
  captainSolo?: boolean
}

export interface Follow {
  following: boolean
  /** Manual open states by node id, for `treeRows` (empty while following: the defaults apply). */
  open: ReadonlyMap<string, boolean>
  /** Open or fold a node by hand: stops following. A queued node never opens. */
  toggle: (id: string) => void
  /** Follow again (the jump pill): clears the manual opens and the expanded trails, scrolls to and focuses the active node. */
  resume: () => void
  /** Visible changes since the pause; 0 while following. */
  newCount: number
  /** The node highlighted after a task pick (2 s), else null. */
  highlightId: string | null
  /** A task picked in the task filter (AC-32): scroll its node into view, open and highlight it; stops following. */
  pickTask: (key: string) => void
  /** The Captain card's "Answer" (ALY-286.11): stops following, brings the answer row below the pinned card and moves the focus to its slot or button. It never answers. */
  showAnswer: () => void
  /** Changes on each resume: an expanded trail opened under an older epoch reads as folded. */
  trailEpoch: number
  /** The scrolling list of the tree. */
  listRef: RefObject<HTMLDivElement | null>
}

export function useFollow({ runId, model, pickKey = 0, reveal = null, pinnedRef, captainSolo = false }: UseFollowInput): Follow {
  const [stored, setState] = useState<FollowState>(() => initial(runId, pickKey))
  // Adjusted while rendering (shown in this commit): a run switch resets, a session pick resumes, a reveal opens its node.
  const state = revealed(current(stored, runId, pickKey), reveal, model)
  if (state !== stored) setState(state)
  const listRef = useRef<HTMLDivElement | null>(null)
  const modelRef = useRef(model)
  modelRef.current = model
  const activeId = activeNodeId(model)
  const activeRef = useRef(activeId)
  activeRef.current = activeId
  const captainSoloRef = useRef(captainSolo)
  captainSoloRef.current = captainSolo

  const toggle = useCallback(
    (id: string) => {
      const node = modelRef.current.nodes.find((n) => n.id === id)
      if (node === undefined || node.queued === true) return
      setState((prev) => {
        const s = current(prev, runId, pickKey)
        return paused(s, modelRef.current, id, !(s.open.get(id) ?? node.defaultOpen ?? false))
      })
    },
    [runId, pickKey],
  )

  const resume = useCallback(() => {
    setState((prev) => {
      const s = current(prev, runId, pickKey)
      return { ...resumed(s), jump: s.jump + 1 }
    })
  }, [runId, pickKey])

  const pickTask = useCallback(
    (key: string) => {
      const node = taskNode(modelRef.current, key)
      if (node === null) return
      setState((prev) => highlighted(current(prev, runId, pickKey), modelRef.current, node.id))
    },
    [runId, pickKey],
  )

  const showAnswer = useCallback(() => {
    setState((prev) => {
      const s = current(prev, runId, pickKey)
      return s.following ? { ...s, following: false, base: visibleChanges(modelRef.current) } : s
    })
    const list = listRef.current
    const row = list?.querySelector<HTMLElement>('[data-answer-row]')
    if (list == null || row == null) return
    landOn(list, row, pinnedHeight(pinnedRef?.current))
    row.querySelector<HTMLElement>('[data-testid="answer-slot"], button')?.focus({ preventScroll: true })
  }, [runId, pickKey, pinnedRef])

  // The highlight lasts 2 s; a new pick restarts it; unmount clears the timer.
  const highlight = state.highlight
  useEffect(() => {
    if (highlight === null) return undefined
    const list = listRef.current
    const el = nodeElement(list, highlight.id)
    if (list !== null && el !== null) landOn(list, el, pinnedHeight(pinnedRef?.current))
    const timer = setTimeout(() => setState((s) => (s.highlight === highlight ? { ...s, highlight: null } : s)), HIGHLIGHT_MS)
    return () => clearTimeout(timer)
  }, [highlight, pinnedRef])

  // The jump pill: scroll the active node into view and move the focus from the pill (it unmounts) to its head,
  // else to the flight-log section, never the body. While only the captain works, his card takes both.
  const jump = state.jump
  useEffect(() => {
    if (jump === 0) return
    const card = captainSoloRef.current ? pinnedRef?.current : null
    if (card != null) {
      card.scrollIntoView({ block: 'nearest' })
      card.focus({ preventScroll: true })
      return
    }
    const list = listRef.current
    const id = activeRef.current ?? newestNodeId(modelRef.current)
    const el = id === null ? null : nodeElement(list, id)
    if (list !== null && el != null) landOn(list, el, pinnedHeight(pinnedRef?.current))
    const target = el?.querySelector<HTMLElement>('button[data-node-head]') ?? list?.closest<HTMLElement>('section[data-flight-log]') ?? null
    target?.focus({ preventScroll: true })
  }, [jump, pinnedRef])

  // While following, keep a finishing Finish node, else the active node, else the newest one, in view: this is also the landing of a
  // session, since a switch remounts the tree and starts here. A list with its own scroll moves alone and only while it is on screen.
  const following = state.following
  const keptId = activeId ?? newestNodeId(model)
  useEffect(() => {
    if (!following) return
    const list = listRef.current
    const el = liveFinish(list) ?? (keptId === null ? null : nodeElement(list, keptId))
    if (list === null || el === null) return
    const margin = pinnedHeight(pinnedRef?.current)
    if (hasOwnScroll(list)) {
      if (inViewport(list)) keepInView(list, el, margin)
      return
    }
    const page = list.closest('main')
    if (page !== null) keepInView(page, el, margin)
  }, [following, keptId, model, pinnedRef])

  // The user scrolling what holds the tree stops following at once (AC-22 for a manual open, the same for a scroll).
  // The list can mount after the hook (events pending on a first load), so this checks on every commit which list
  // is mounted and attaches once per list, following state and run; it never re-attaches while none of them changed.
  const scrollWatch = useRef<{ list: HTMLElement; following: boolean; runId: string; pickKey: number; detach: () => void } | null>(null)
  useEffect(() => {
    const list = listRef.current
    const watch = scrollWatch.current
    const wanted = following && list !== null
    if (watch !== null && wanted && watch.list === list && watch.runId === runId && watch.pickKey === pickKey) return
    if (watch !== null) {
      watch.detach()
      scrollWatch.current = null
    }
    if (!wanted) return
    const scroller = list.closest('main') ?? list
    const stop = () =>
      setState((prev) => {
        const s = current(prev, runId, pickKey)
        return s.following ? { ...s, following: false, base: visibleChanges(modelRef.current) } : s
      })
    // With its own scroll only the list counts: the page around it can move without leaving the story.
    const onTree = (event: Event) => !hasOwnScroll(list) || (event.target instanceof Node && list.contains(event.target))
    let startX = 0
    let startY = 0
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY !== 0 && onTree(event)) stop()
    }
    const onTouchStart = (event: TouchEvent) => {
      startX = event.touches[0]?.clientX ?? 0
      startY = event.touches[0]?.clientY ?? 0
    }
    const onTouchMove = (event: TouchEvent) => {
      const dx = Math.abs((event.touches[0]?.clientX ?? startX) - startX)
      const dy = Math.abs((event.touches[0]?.clientY ?? startY) - startY)
      if (dy >= TOUCH_SCROLL_MIN && dy > dx && onTree(event)) stop()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (USER_SCROLL_KEYS.has(event.key) && onTree(event)) stop()
    }
    // A press on the scroller itself, not on anything inside it, is its scrollbar.
    const onPointerDown = (event: PointerEvent) => {
      const bar = hasOwnScroll(list) ? list : scroller
      if (event.target === bar) stop()
    }
    scroller.addEventListener('wheel', onWheel, { passive: true })
    scroller.addEventListener('touchstart', onTouchStart, { passive: true })
    scroller.addEventListener('touchmove', onTouchMove, { passive: true })
    scroller.addEventListener('keydown', onKeyDown)
    scroller.addEventListener('pointerdown', onPointerDown)
    const detach = () => {
      scroller.removeEventListener('wheel', onWheel)
      scroller.removeEventListener('touchstart', onTouchStart)
      scroller.removeEventListener('touchmove', onTouchMove)
      scroller.removeEventListener('keydown', onKeyDown)
      scroller.removeEventListener('pointerdown', onPointerDown)
    }
    scrollWatch.current = { list, following, runId, pickKey, detach }
  })
  useEffect(
    () => () => {
      scrollWatch.current?.detach()
      scrollWatch.current = null
    },
    [],
  )

  return {
    following,
    open: state.open,
    toggle,
    resume,
    newCount: following ? 0 : Math.max(0, visibleChanges(model) - state.base),
    highlightId: highlight?.id ?? null,
    pickTask,
    showAnswer,
    trailEpoch: state.trailEpoch,
    listRef,
  }
}
