import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { TreeModel, TreeNode } from '../../model/tree'
import { useFollow, type Follow, type NodeReveal } from '../use-follow'

// A long session opened on its oldest entries. Opening lands on the running or newest node,
// following moves what scrolls the tree (the page on a phone, the list on desktop), and any user scroll stops it.

type Box = { top: number; height: number }

const MAIN: Box = { top: 0, height: 700 }
const LIST: Box = { top: 400, height: 620 }

function treeNode(id: string, over: Partial<TreeNode> = {}): TreeNode {
  return { id, kind: 'task', label: id, title: id, taskKey: null, rows: [], startedAt: null, endedAt: null, queued: false, defaultOpen: false, taskStatus: null, ...over }
}

function modelOf(nodes: TreeNode[]): TreeModel {
  return { nodes, rootRows: [], running: 0, ended: false }
}

const LONG = modelOf([
  treeNode('planning', { startedAt: '2026-10-30T02:40:00.000Z' }),
  treeNode('task:ALY-267.32', { startedAt: '2026-10-30T04:40:00.000Z' }),
  treeNode('task:ALY-267.33', { startedAt: '2026-10-30T16:00:00.000Z', defaultOpen: true }),
  treeNode('gates', { queued: true }),
])

let follow: Follow

function Tree({ runId = 'run-a', model = LONG, pickKey = 0, reveal = null, card = false, finish = null }: { runId?: string; model?: TreeModel; pickKey?: number; reveal?: NodeReveal | null; card?: boolean; finish?: 'live' | 'quiet' | null }) {
  const pinnedRef = useRef<HTMLDivElement | null>(null)
  follow = useFollow({ runId, model, pickKey, reveal, pinnedRef })
  return (
    <main data-testid="page">
      <nav data-testid="strip" />
      <div ref={follow.listRef} data-testid="list">
        {card ? <div ref={pinnedRef} data-testid="card" /> : null}
        <ul>
          {model.nodes.map((n) => (
            <li key={n.id} data-node-id={n.id} data-testid={n.id} />
          ))}
          {finish === null ? null : <li data-kind="finish" data-testid="finish" {...(finish === 'live' ? { 'data-finish-live': '' } : {})} />}
        </ul>
      </div>
    </main>
  )
}

/** The first load: events are pending, so the page is there but the list is not mounted yet. */
function LateTree({ listMounted }: { listMounted: boolean }) {
  follow = useFollow({ runId: 'run-a', model: LONG })
  return (
    <main data-testid="page">
      {listMounted ? <div ref={follow.listRef} data-testid="list" /> : null}
    </main>
  )
}

describe('useFollow scrolling', () => {
  /** Where each element sits on screen: the running node is 1700 down a long story unless a test moves it. */
  let boxes: Record<string, Box>
  let listScrolls: boolean
  let moved: { el: string; to: number }[]

  beforeEach(() => {
    boxes = { page: MAIN, list: LIST, 'task:ALY-267.33': { top: 1700, height: 200 }, 'task:ALY-267.32': { top: 1600, height: 44 } }
    listScrolls = false
    moved = []
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const box = boxes[this.getAttribute('data-testid') ?? ''] ?? { top: 0, height: 0 }
      return { top: box.top, bottom: box.top + box.height, height: box.height, left: 0, right: 390, width: 390 } as DOMRect
    })
    vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (this: Element, to: number) {
      moved.push({ el: this.getAttribute('data-testid') ?? '', to })
    })
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.getAttribute('data-testid') === 'list' && listScrolls ? 2000 : 620
    })
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(620)
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  describe('the Finish node while it is the active place (ALY-284.20, amends C-05)', () => {
    beforeEach(() => {
      boxes.finish = { top: 2200, height: 120 }
    })

    it('keeps it in view, ahead of the active node', () => {
      render(<Tree finish="live" />)
      expect(moved).toEqual([{ el: 'page', to: 1620 }])
    })

    it('keeps it with no node to keep', () => {
      render(<Tree finish="live" model={modelOf([])} />)
      expect(moved).toEqual([{ el: 'page', to: 1620 }])
    })

    it('stops below the pinned card', () => {
      boxes.card = { top: 0, height: 90 }
      boxes.finish = { top: 40, height: 120 }
      render(<Tree finish="live" card />)
      expect(moved).toEqual([{ el: 'page', to: -50 }])
    })

    it('moves only the list on desktop', () => {
      listScrolls = true
      boxes.list = { top: 0, height: 620 }
      render(<Tree finish="live" />)
      expect(moved).toEqual([{ el: 'list', to: 1700 }])
    })

    it('keeps the active node when Finish is not lit, as with no Finish at all', () => {
      render(<Tree finish="quiet" />)
      expect(moved).toEqual([{ el: 'page', to: 1200 }])
    })

    it('stops with a manual fold, and holds still as it grows', () => {
      const { rerender } = render(<Tree finish="live" />)
      act(() => follow.toggle('task:ALY-267.33'))
      moved = []
      boxes.finish = { top: 2400, height: 120 }
      rerender(<Tree finish="live" model={{ ...LONG }} />)
      expect(follow.following).toBe(false)
      expect(moved).toEqual([])
    })
  })

  describe('opening a long run', () => {
    it('lands on the running node by moving the page on a phone', () => {
      render(<Tree />)
      expect(moved).toEqual([{ el: 'page', to: 1200 }])
    })

    it('moves only the list on desktop, so the header stays on screen', () => {
      listScrolls = true
      render(<Tree />)
      expect(moved.map((m) => m.el)).toEqual(['list'])
    })

    it('lands on the newest node of a session with nothing running', () => {
      boxes['task:ALY-267.32'] = { top: 1600, height: 44 }
      const idle = modelOf(LONG.nodes.map((n) => ({ ...n, defaultOpen: false })))
      boxes['task:ALY-267.33'] = { top: 1000, height: 44 }
      render(<Tree model={idle} />)
      expect(moved).toEqual([{ el: 'page', to: 344 }])
    })

    it('leaves the page alone when the running node is already in view', () => {
      boxes['task:ALY-267.33'] = { top: 300, height: 200 }
      render(<Tree />)
      expect(moved).toEqual([])
    })

    it('never moves under someone reading a node taller than the screen', () => {
      boxes['task:ALY-267.33'] = { top: -200, height: 1500 }
      render(<Tree />)
      expect(moved).toEqual([])
    })
  })

  describe('as steps arrive', () => {
    it('keeps the running node in view while following', () => {
      const { rerender } = render(<Tree />)
      moved = []
      boxes['task:ALY-267.33'] = { top: 600, height: 300 }
      rerender(<Tree model={{ ...LONG }} />)
      expect(moved).toEqual([{ el: 'page', to: 200 }])
    })
  })

  describe('a user scroll pauses the follow', () => {
    const arrive = (rerender: (ui: React.ReactElement) => void) => {
      moved = []
      rerender(<Tree model={{ ...LONG }} />)
    }

    it.each([
      ['a wheel up', (page: HTMLElement) => fireEvent.wheel(page, { deltaY: -40 })],
      ['a wheel down', (page: HTMLElement) => fireEvent.wheel(page, { deltaY: 40 })],
      ['Page Up', (page: HTMLElement) => fireEvent.keyDown(page, { key: 'PageUp' })],
      [
        'a finger dragging down',
        (page: HTMLElement) => {
          fireEvent.touchStart(page, { touches: [{ clientX: 100, clientY: 200 }] })
          fireEvent.touchMove(page, { touches: [{ clientX: 102, clientY: 260 }] })
        },
      ],
    ])('stops on %s and nothing moves after it', (_name, scroll) => {
      const { rerender, getByTestId } = render(<Tree />)
      expect(follow.following).toBe(true)
      scroll(getByTestId('page'))
      expect(follow.following).toBe(false)
      arrive(rerender)
      expect(moved).toEqual([])
    })

    it('ignores a horizontal swipe of the strip or the tabs', () => {
      const { getByTestId } = render(<Tree />)
      fireEvent.touchStart(getByTestId('strip'), { touches: [{ clientX: 300, clientY: 200 }] })
      fireEvent.touchMove(getByTestId('strip'), { touches: [{ clientX: 120, clientY: 212 }] })
      expect(follow.following).toBe(true)
    })

    it('ignores a tap', () => {
      const { getByTestId } = render(<Tree />)
      fireEvent.touchStart(getByTestId('page'), { touches: [{ clientX: 100, clientY: 200 }] })
      fireEvent.touchMove(getByTestId('page'), { touches: [{ clientX: 100, clientY: 203 }] })
      expect(follow.following).toBe(true)
    })

    it('on desktop only a scroll of the list counts, not the page around it', () => {
      listScrolls = true
      const { getByTestId } = render(<Tree />)
      fireEvent.wheel(getByTestId('strip'), { deltaY: -40 })
      expect(follow.following).toBe(true)
      fireEvent.wheel(getByTestId('task:ALY-267.33'), { deltaY: -40 })
      expect(follow.following).toBe(false)
    })

    it('counts what arrived during the pause', () => {
      const withCall = modelOf([{ ...LONG.nodes[2], rows: [{ kind: 'task', id: 'm', depth: 2, entry: {} } as TreeNode['rows'][number]] }])
      const { rerender, getByTestId } = render(<Tree />)
      fireEvent.wheel(getByTestId('page'), { deltaY: -40 })
      rerender(<Tree model={withCall} />)
      expect(follow.newCount).toBe(1)
    })

    it('stops on a wheel during the first load, once the list mounts after the hook', () => {
      const { rerender, getByTestId } = render(<LateTree listMounted={false} />)
      fireEvent.wheel(getByTestId('page'), { deltaY: 40 })
      rerender(<LateTree listMounted />)
      expect(follow.following).toBe(true)
      fireEvent.wheel(getByTestId('page'), { deltaY: 40 })
      expect(follow.following).toBe(false)
    })

    it('attaches once per list: no double listeners across renders, none left after unmount', () => {
      const { rerender, getByTestId, unmount } = render(<LateTree listMounted={false} />)
      const page = getByTestId('page')
      const add = vi.spyOn(page, 'addEventListener')
      const remove = vi.spyOn(page, 'removeEventListener')
      rerender(<LateTree listMounted />)
      rerender(<LateTree listMounted />)
      rerender(<LateTree listMounted />)
      expect(add.mock.calls.filter((c) => c[0] === 'wheel')).toHaveLength(1)
      unmount()
      expect(remove.mock.calls.filter((c) => c[0] === 'wheel')).toHaveLength(1)
    })

    it('does not stop on a programmatic scroll event', () => {
      const { getByTestId } = render(<Tree />)
      fireEvent.scroll(getByTestId('page'))
      expect(follow.following).toBe(true)
    })

    it('stops listening on unmount', () => {
      const { getByTestId, unmount } = render(<Tree />)
      const page = getByTestId('page')
      const remove = vi.spyOn(page, 'removeEventListener')
      unmount()
      expect(remove.mock.calls.map((c) => c[0])).toEqual(expect.arrayContaining(['wheel', 'touchstart', 'touchmove', 'keydown', 'pointerdown']))
    })
  })

  describe('resume', () => {
    it('follows again from the jump pill and scrolls back to the running node', () => {
      const scrollTo = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {})
      const { rerender, getByTestId } = render(<Tree />)
      fireEvent.wheel(getByTestId('page'), { deltaY: -40 })
      moved = []
      act(() => follow.resume())
      expect(follow.following).toBe(true)
      expect(scrollTo.mock.contexts.at(-1)).toBe(getByTestId('task:ALY-267.33'))
      moved = []
      rerender(<Tree model={{ ...LONG }} />)
      expect(moved).toEqual([{ el: 'page', to: 1200 }])
    })

    it('follows again on a session pick', () => {
      const { rerender, getByTestId } = render(<Tree />)
      fireEvent.wheel(getByTestId('page'), { deltaY: -40 })
      moved = []
      rerender(<Tree pickKey={1} />)
      expect(follow.following).toBe(true)
      expect(moved).toEqual([{ el: 'page', to: 1200 }])
    })
  })

  // ALY-267 D-22: "Open in the tree" stops the follow as a manual open does, so what follows it never takes the reader away.
  describe.each([
    ['a phone, where the page scrolls', false],
    ['desktop, where the list scrolls', true],
  ])('a reveal on %s', (_layout, ownScroll) => {
    const REVEAL: NodeReveal = { nodeId: 'task:ALY-267.32', seq: 1 }
    /** Desktop lands by moving the list (ALY-284 F-4); the phone by `scrollIntoView`, which writes no `scrollTop` here. */
    const LANDED = ownScroll ? [{ el: 'list', to: 1200 }] : []
    let scrollTo: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
      listScrolls = ownScroll
      scrollTo = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {})
    })

    it('lands on its node on mount, and the follow never takes it to the running node', () => {
      const { getByTestId, rerender } = render(<Tree reveal={REVEAL} />)
      expect(follow.following).toBe(false)
      expect(follow.highlightId).toBe(REVEAL.nodeId)
      expect(scrollTo.mock.contexts).toEqual(ownScroll ? [] : [getByTestId(REVEAL.nodeId)])
      expect(moved).toEqual(LANDED)
      rerender(<Tree model={{ ...LONG }} reveal={REVEAL} />)
      expect(moved).toEqual(LANDED)
      expect(scrollTo).toHaveBeenCalledTimes(ownScroll ? 0 : 1)
    })

    it('takes over from a follow already running when the story loads', () => {
      const { getByTestId, rerender } = render(<Tree />)
      expect(moved.map((m) => m.el)).toEqual([ownScroll ? 'list' : 'page'])
      moved = []
      rerender(<Tree reveal={REVEAL} />)
      expect(scrollTo.mock.contexts).toEqual(ownScroll ? [] : [getByTestId(REVEAL.nodeId)])
      expect(moved).toEqual(LANDED)
    })

    it('stays on its node while steps arrive, and a user scroll changes nothing', () => {
      const { getByTestId, rerender } = render(<Tree reveal={REVEAL} />)
      moved = []
      fireEvent.wheel(getByTestId(REVEAL.nodeId), { deltaY: -40 })
      rerender(<Tree model={{ ...LONG }} reveal={REVEAL} />)
      expect(follow.following).toBe(false)
      expect(moved).toEqual([])
    })

    it('gives way to the jump pill, and does not come back', () => {
      const { getByTestId, rerender } = render(<Tree reveal={REVEAL} />)
      moved = []
      act(() => follow.resume())
      expect(follow.following).toBe(true)
      if (ownScroll) expect(moved).toContainEqual({ el: 'list', to: 1300 })
      else expect(scrollTo.mock.contexts.at(-1)).toBe(getByTestId('task:ALY-267.33'))
      moved = []
      rerender(<Tree model={{ ...LONG }} reveal={REVEAL} />)
      expect(follow.following).toBe(true)
      expect(moved.map((m) => m.el)).toEqual([ownScroll ? 'list' : 'page'])
    })

    it('gives way to a session pick, and does not come back', () => {
      const { rerender } = render(<Tree reveal={REVEAL} />)
      moved = []
      rerender(<Tree pickKey={1} reveal={REVEAL} />)
      expect(follow.following).toBe(true)
      expect(follow.open.size).toBe(0)
      expect(moved.map((m) => m.el)).toEqual([ownScroll ? 'list' : 'page'])
      expect(scrollTo).toHaveBeenCalledTimes(ownScroll ? 0 : 1)
    })
  })

  // ALY-284 F-4: `scrollIntoView` moves every scroller, so on desktop a pick would take the page, and the tabs that hold
  // the keyboard, off screen. A pick, a reveal and a jump land on the list alone there.
  describe('a pick on desktop, where the list scrolls', () => {
    const TASK = 'ALY-267.32'
    const PICKED = modelOf(LONG.nodes.map((n) => (n.id === `task:${TASK}` ? { ...n, taskKey: TASK } : n)))
    let scrollTo: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
      listScrolls = true
      scrollTo = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {})
    })

    it('moves the list alone: the node lands at the top and `main` never moves', () => {
      render(<Tree model={PICKED} />)
      moved = []
      act(() => follow.pickTask(TASK))
      expect(moved).toEqual([{ el: 'list', to: 1200 }])
      expect(scrollTo).not.toHaveBeenCalled()
    })

    it("lands the node's head below the card, by the card's height rounded up", () => {
      boxes.card = { top: 400, height: 203.375 }
      render(<Tree model={PICKED} card />)
      moved = []
      act(() => follow.pickTask(TASK))
      expect(moved).toEqual([{ el: 'list', to: 1200 - 204 }])
    })

    it('takes a node above the list back down', () => {
      boxes[`task:${TASK}`] = { top: 300, height: 44 }
      render(<Tree model={PICKED} />)
      moved = []
      act(() => follow.pickTask(TASK))
      expect(moved).toEqual([{ el: 'list', to: -100 }])
    })

    it('a jump lands the same way, on the list alone', () => {
      const { getByTestId } = render(<Tree card />)
      boxes.card = { top: 400, height: 100 }
      fireEvent.wheel(getByTestId('task:ALY-267.33'), { deltaY: -40 })
      moved = []
      act(() => follow.resume())
      expect(moved[0]).toEqual({ el: 'list', to: 1200 })
      expect(moved.every((m) => m.el === 'list')).toBe(true)
      expect(scrollTo).not.toHaveBeenCalled()
    })

    it('a list off screen is brought back: the only time the page moves', () => {
      boxes.list = { top: window.innerHeight + 10, height: 620 }
      const { getByTestId } = render(<Tree model={PICKED} />)
      act(() => follow.pickTask(TASK))
      expect(scrollTo.mock.contexts).toEqual([getByTestId('list')])
      expect(scrollTo).toHaveBeenCalledWith({ block: 'nearest' })
    })
  })

  describe('a pick on a phone, where the page scrolls', () => {
    it('keeps `scrollIntoView` with `start`: the scroll margin puts it below the card', () => {
      const scrollTo = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {})
      const TASK = 'ALY-267.32'
      const { getByTestId } = render(<Tree model={modelOf(LONG.nodes.map((n) => (n.id === `task:${TASK}` ? { ...n, taskKey: TASK } : n)))} />)
      moved = []
      act(() => follow.pickTask(TASK))
      expect(scrollTo.mock.contexts).toEqual([getByTestId(`task:${TASK}`)])
      expect(scrollTo).toHaveBeenCalledWith({ block: 'start' })
      expect(moved).toEqual([])
    })
  })

  describe('a switch between sessions', () => {
    it('lands on the new session, following again after a pause in the old one', () => {
      const other = modelOf([treeNode('task:ALY-9.1', { startedAt: '2026-10-30T10:00:00.000Z', defaultOpen: true })])
      boxes['task:ALY-9.1'] = { top: 900, height: 100 }
      const { rerender, getByTestId } = render(<Tree />)
      fireEvent.wheel(getByTestId('page'), { deltaY: -40 })
      moved = []
      rerender(<Tree runId="run-b" model={other} />)
      expect(follow.following).toBe(true)
      expect(moved).toEqual([{ el: 'page', to: 300 }])
    })
  })
})
