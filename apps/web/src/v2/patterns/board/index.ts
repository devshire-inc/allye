// board pattern public API (ALY-70.3, AC-04, AC-13, BR-03, BR-04, BR-08; contract C6). Drag plumbing
// (dnd.ts, sensors.ts), the move hook and the column/card views stay internal. Deep imports used by the
// folder: @v2/ui/cn, @v2/ui/focus, @v2/ui/pill-tone (PILL_TONE_BG), @v2/ui/errors/to-user-error (isUserError,
// cleanUserText), @v2/tokens/scales (DURATIONS_MS, EASING).
export { Board } from "./Board";
export type { BoardProps } from "./Board";
export type {
  BoardCanDrop,
  BoardCard,
  BoardCardBorder,
  BoardCardContext,
  BoardCardState,
  BoardColumn,
  BoardMove,
  BoardRenderProps,
} from "./types";
