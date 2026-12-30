import { attempt } from "../shared/caller";
import type { BoardCardBorder } from "./types";

// The caller's card border at the Board's seam (ALY-70.4; kept in board/ when caller.ts moved to
// shared/, ALY-70.6). Internal.

/** The caller's card border; a throw or an unknown value = `default`. */
export function borderOf<TCard>(cardBorder: ((card: TCard) => BoardCardBorder) | undefined, card: TCard): BoardCardBorder {
  return attempt(() => cardBorder?.(card), undefined) === "danger" ? "danger" : "default";
}
