import type { ReactNode } from "react";

import type { GlyphName } from "@v2/assets";

// Document contract types (ALY-70.1, AC-01, AC-03). Presentational (D-03): the caller decides editability
// (from @v2/access) and handles every intent.

/** Layout of the pattern: `desktop` at md and up, `mobile` below md (BR-07). Internal. */
export type DocumentLayout = "desktop" | "mobile";

/** Content of the icon tile that overlaps the cover strip: a PixelIcon glyph, or short text (initials, a key). */
export type DocumentIcon = { glyph: GlyphName } | { text: string };

/** The cover strip (dot pattern on the accent-soft surface). */
export interface DocumentCover {
  /** Toolbar inside the strip: the caller's breadcrumb, save state and actions (KB-Note, P-Spec). */
  bar?: ReactNode;
}

/** One action of the floating dock (KB-Note, P-Spec: Links 4, Comments 2, History v12). */
export interface DocumentDockAction {
  /** Stable id; also the React key. */
  id: string;
  label: string;
  /** Leading PixelIcon glyph (the prototype dock has none; optional). */
  icon?: GlyphName;
  /** Trailing mono count or version ("4", "v12"). */
  count?: string | number;
  /** Toggle state (the panel this action opens is shown): rendered as aria-pressed and the accent fill.
   *  Omit for a plain action (no aria-pressed). */
  active?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}
