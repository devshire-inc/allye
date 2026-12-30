import { callerText } from "../shared/caller";
import type { BoardCard, BoardColumn } from "./types";

// Column titles of the Board (ALY-70.11). Internal. A column title is caller text: rendered
// through the shared seam (shared/caller.ts), so a title that is not a string (or a getter that throws)
// never breaks a render, and a string is cleaned like every caller text.

/** Shown for a column whose title is not a usable string. */
const NEUTRAL_TITLE = "Column";
/** "Move to" label of a column whose title is not a usable string. */
const NEUTRAL_MOVE_TO = "Move to column";

/** The column's title, cleaned; the neutral title when it is not a usable string. */
export function columnTitle(column: BoardColumn<BoardCard>): string {
  return callerText(() => column.title, NEUTRAL_TITLE);
}

/** The default "Move to <title>" label (no `moveToLabel`, or one that throws or returns junk). */
export function moveToFallback(column: BoardColumn<BoardCard>): string {
  const title = callerText(() => column.title, undefined);
  return title === undefined ? NEUTRAL_MOVE_TO : `Move to ${title}`;
}
