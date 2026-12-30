import type { Announcements, ScreenReaderInstructions } from '@dnd-kit/core'

/**
 * Screen-reader announcements for the Projects boards: keys and titles ("Task ALY-7.1 moved to In review"),
 * never the internal UUIDs dnd-kit announces by default.
 */
export function boardAnnouncements(opts: {
  /** "Task" / "Spec". */
  noun: string
  /** Draggable id (UUID) → "ALY-7.1 · Title". */
  describeItem: (id: string) => string
  /** Droppable id → column label ("In review"). */
  describeColumn: (id: string) => string
  /** Whether the item may be dropped on that column (blocked columns are announced as such). */
  canDrop?: (itemId: string, columnId: string) => boolean
}): Announcements {
  const { noun, describeItem, describeColumn, canDrop } = opts
  const item = (id: string | number) => `${noun} ${describeItem(String(id))}`
  const column = (itemId: string | number, id: string | number) => {
    const label = describeColumn(String(id))
    return canDrop && !canDrop(String(itemId), String(id)) ? `${label} (not allowed)` : label
  }
  return {
    onDragStart: ({ active }) => `Picked up ${item(active.id)}.`,
    onDragOver: ({ active, over }) => (over ? `${item(active.id)} is over ${column(active.id, over.id)}.` : `${item(active.id)} is no longer over a column.`),
    onDragEnd: ({ active, over }) => (over ? `${item(active.id)} dropped on ${column(active.id, over.id)}.` : `${item(active.id)} dropped.`),
    onDragCancel: ({ active }) => `Moving ${item(active.id)} was cancelled.`,
  }
}

export const BOARD_SCREEN_READER_INSTRUCTIONS: ScreenReaderInstructions = {
  draggable:
    'To pick up a card, press space. Use the arrow keys to move it between columns, space or enter to drop, escape to cancel. Columns that cannot accept the card are skipped. Enter opens the card.',
}
