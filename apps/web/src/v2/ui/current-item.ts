import { cva } from "class-variance-authority";

import { FOCUS_RING } from "./focus";

// Current / selected item look (internal, like `focus`): the main nav item of the shell (AppNav) is the single
// reference for every "current item in a list, nav, rail or tree". Current is a subtle neutral border, the
// accent-soft fill and accent text; idle is a transparent border with a hover surface; keyboard focus is only the
// shared focus-visible ring. Never a bright accent outline at rest, so two highlighted items never show two
// bright boxes at once.

/** Border and fill of a current item, for cards whose text keeps its own colors. */
export const CURRENT_SURFACE = "border-ay-b bg-ay-as";
/** Full current look: surface plus accent semibold text. */
export const CURRENT_ITEM = `${CURRENT_SURFACE} font-semibold text-ay-a`;
/** Idle item: transparent border (no layout shift when it becomes current) and the hover surface. */
export const IDLE_ITEM = "border-transparent text-ay-t2 hover:bg-ay-r hover:text-ay-t";

/** Nav-style item: one `current` switch plus the bordered box and the focus-visible ring. */
export const navItemVariants = cva(["border", FOCUS_RING], {
  variants: {
    current: { true: CURRENT_ITEM, false: IDLE_ITEM },
  },
  defaultVariants: { current: false },
});
