import {
  KeyboardCode,
  pointerWithin,
  rectIntersection,
  type CollisionDetection,
  type KeyboardCoordinateGetter,
  type KeyboardCodes,
} from '@dnd-kit/core'

/**
 * Board drag & drop helpers shared by the Specs and Tasks boards (dnd-kit).
 *
 * - Pointer drags use `pointerWithin` (the column under the cursor), falling back to the rectangle
 *   intersection when the cursor sits in a gap between columns.
 * - Keyboard drags have no pointer coordinates (`pointerWithin` never matched, so the drag stayed in
 *   "Picked up …" forever): they use the dragged card's rectangle.
 */
export const boardCollisionDetection: CollisionDetection = (args) => {
  if (args.pointerCoordinates) {
    const hits = pointerWithin(args)
    return hits.length > 0 ? hits : rectIntersection(args)
  }
  return rectIntersection(args)
}

/**
 * Space picks up / drops, Esc cancels. Enter is left out of `start` so it keeps opening the card
 * (the cards are buttons); it still drops a card that is being moved.
 */
export const BOARD_KEYBOARD_CODES: KeyboardCodes = {
  start: [KeyboardCode.Space],
  cancel: [KeyboardCode.Esc],
  end: [KeyboardCode.Space, KeyboardCode.Enter],
}

interface Rect {
  top: number
  left: number
  width: number
  height: number
}

const center = (r: Rect) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 })
const overlapsY = (a: Rect, y: number) => y >= a.top && y <= a.top + a.height
const overlapsX = (a: Rect, x: number) => x >= a.left && x <= a.left + a.width

/**
 * Arrow keys move the dragged card to the next droppable column (←/→) or swimlane cell (↑/↓); disabled
 * (not allowed) columns aren't droppable, so they are skipped. Returns the card's new top-left.
 */
export const boardKeyboardCoordinates: KeyboardCoordinateGetter = (event, { context }) => {
  const { collisionRect, droppableRects, droppableContainers } = context
  const code = event.code
  if (
    code !== KeyboardCode.Right &&
    code !== KeyboardCode.Left &&
    code !== KeyboardCode.Up &&
    code !== KeyboardCode.Down
  ) {
    return undefined
  }
  event.preventDefault()
  if (!collisionRect) return undefined
  const from = center(collisionRect)
  const horizontal = code === KeyboardCode.Right || code === KeyboardCode.Left
  const sign = code === KeyboardCode.Right || code === KeyboardCode.Down ? 1 : -1

  const candidates = droppableContainers
    .getEnabled()
    .map((container) => droppableRects.get(container.id))
    .filter((rect): rect is NonNullable<typeof rect> => !!rect)
    .filter((rect) => {
      const c = center(rect)
      return horizontal ? (c.x - from.x) * sign > 1 : (c.y - from.y) * sign > 1
    })
  // Prefer the same row (swimlane) / same column, else the nearest one in that direction.
  const sameLine = candidates.filter((rect) => (horizontal ? overlapsY(rect, from.y) : overlapsX(rect, from.x)))
  const pool = sameLine.length > 0 ? sameLine : candidates
  const target = pool.sort((a, b) => {
    const ca = center(a)
    const cb = center(b)
    return horizontal ? Math.abs(ca.x - from.x) - Math.abs(cb.x - from.x) : Math.abs(ca.y - from.y) - Math.abs(cb.y - from.y)
  })[0]
  if (!target) return undefined

  const to = center(target)
  // Keep the card inside the target: horizontally centred, near the top of the cell.
  return {
    x: to.x - collisionRect.width / 2,
    y: Math.min(target.top + 8, to.y - collisionRect.height / 2),
  }
}
