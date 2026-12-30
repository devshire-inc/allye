import type { HTMLAttributes, ReactNode } from "react";

import type { UserError } from "@v2/ui";

// Tree contract (ALY-73.19, AC-01, BR-03, D-03): presentational. The caller owns the tree math (hierarchy,
// which rows are visible, the optimistic order) and passes the FLAT list of visible nodes in display order;
// the Tree renders it and emits intents. Strings on nodes and labels are the caller's copy (cleaned like
// every pattern caller string).

/** Where a dragged node lands relative to the target row. */
export type TreeDropMode = "before" | "inside" | "after";

/**
 * Row look (ALY-253.1, D-25). `default`: every existing caller. `kb`: the KB folder tree on desktop (rows 30,
 * indent 4 + 14 per depth up to 8, chevron 18 x 22, leaf spacer, folder/page glyph). `kb-touch`: the phone list
 * (rows 44, indent 10 + 18 per depth, chevron hit area 28 x 36, no radius).
 */
export type TreeVariant = "default" | "kb" | "kb-touch";

export interface TreeNode {
  id: string;
  parentId: string | null;
  /** 0 for a root row. Becomes `aria-level` depth + 1. */
  depth: number;
  label: string;
  /** Tooltip (defaults to the label). */
  title?: string;
  /** Leading icon. In the KB looks it replaces the folder/page glyph (a space tile). */
  icon?: ReactNode;
  hasChildren: boolean;
  expanded: boolean;
  selected?: boolean;
  favourite?: boolean;
  /** Trailing text (mono, muted): a count. In the KB looks, the direct-children count of a folder. */
  badge?: string | number;
  /** KB looks: second line under the title (mono, muted, one line with ellipsis), meant for depth-0 rows. */
  description?: string;
  /** Always-visible trailing markers before the badge (a lock or eye-off glyph). The caller labels them. */
  markers?: ReactNode;
  /** Text of the markers for assistive tech; with `description` it is the row's `aria-description` (ALY-253.3). */
  markersLabel?: string;
  /** `aria-disabled`: not selectable, not expandable, not draggable. */
  disabled?: boolean;
  /** Per node opt-out of dragging (default true when the Tree has `onMove`). */
  draggable?: boolean;
  /**
   * Selection mode: per node opt-out of the checkbox (default true). `false`: no checkbox, never checked by a
   * modified click, Space or a range; a click still calls `onSelect` (a KB space row, ALY-253.3).
   */
  selectable?: boolean;
}

/** The intent a drop (pointer, touch or Alt+Arrow) emits. */
export interface TreeMove {
  id: string;
  targetId: string;
  mode: TreeDropMode;
}

export interface TreeLabels {
  dragHandle: (label: string) => string;
  dragInstructions: string;
  expand: (label: string) => string;
  collapse: (label: string) => string;
  pickedUp: (label: string) => string;
  over: (label: string, target: string, mode: TreeDropMode) => string;
  dropped: (label: string) => string;
  cancelled: (label: string) => string;
  moved: (label: string, target: string, mode: TreeDropMode) => string;
  blocked: (label: string) => string;
  failed: (label: string) => string;
  /** Polite live-region text when the multi-selection changes (selection mode only). */
  selected: (count: number) => string;
  untitled: string;
  loading: string;
}

export interface TreeEmpty {
  title: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  action?: ReactNode;
}

export interface TreeProps
  extends Omit<
    HTMLAttributes<HTMLDivElement>,
    "children" | "onSelect" | "onToggle" | "role" | "aria-busy" | "dangerouslySetInnerHTML"
  > {
  /** Accessible name of the tree (required: a tree without a name is unusable with a screen reader). */
  "aria-label": string;
  /** Visible rows in display order. */
  nodes: readonly TreeNode[];
  /** Expand or collapse intent (chevron click, ArrowLeft/ArrowRight). */
  onToggle: (id: string) => void;
  /** Select or open intent (row click, Enter, Space). */
  onSelect: (id: string) => void;
  /**
   * Move intent. Return the mutation's promise: it must settle. A rejection is swallowed after clearing the
   * drag and busy state; show it by passing `error`. Without it rows have no drag handle and no Alt+Arrow moves.
   */
  onMove?: (move: TreeMove) => void | Promise<unknown>;
  /** Forbidden-drop predicate (own subtree, depth limits...). Default: anything but the node itself. */
  canDrop?: (dragId: string, targetId: string, mode: TreeDropMode) => boolean;
  /**
   * Canonical link of a row (a string renders the label as a real `<a href>`; `undefined`/`null` keeps the plain
   * label). A plain click selects in-app (no reload); Cmd/Ctrl/Shift/Alt and middle clicks keep the browser default.
   * The caller returns nothing for an unsafe path, and the row ignores any href that is not an in-app absolute path (starts with a single `/`); disabled rows never render a link.
   */
  getHref?: (node: TreeNode) => string | null | undefined;
  /** Trailing row actions (a `RowMenu` trigger, an add button). Shown on hover and focus, always on touch. */
  renderActions?: (node: TreeNode) => ReactNode;
  /**
   * `tree` (default): nested rows that expand in place. `drill`: one level at a time; folder rows carry no
   * `aria-expanded` and no chevron, and going in (click, ArrowRight, Enter, Space) calls `onToggle(id)` for a
   * folder and `onSelect(id)` for a leaf. ArrowLeft and Backspace call `onBack` (never move focus to a parent).
   */
  mode?: "tree" | "drill";
  /** Drill mode: go up one level (ArrowLeft, Backspace). Called once per key press, also on a depth-0 row. */
  onBack?: () => void;
  /** Drill mode: go to the root (Cmd/Ctrl+ArrowUp). */
  onRoot?: () => void;
  /** Wrap labels to at most two lines (full title stays the accessible name and tooltip); rows get the 52 height. */
  wrapLabel?: boolean;
  /**
   * Row look (default `default`). The KB looks draw a folder (`hasChildren`) with a chevron and the `folderopen`
   * glyph, a page with a chevron-width spacer and the `docs` glyph (a node `icon` replaces the glyph), a bold
   * depth-0 title, an optional `description` line, and a 1 px gap between rows. Titles are one line with
   * ellipsis and the native tooltip (D-27). Mode `tree` only; keys and ARIA are unchanged.
   */
  variant?: TreeVariant;
  /**
   * KB looks only (ALY-253.3 fidelity): the row controls take no width, so a row at rest is the board's row and the
   * title keeps the whole width. The drag handle sits in the indent before the chevron; on the `kb` look the checkbox
   * covers the row's glyph (shown while the selection is non-empty, otherwise on hover or focus within the row) and
   * the actions overlay the right edge on the raised background; `kb-touch` keeps both in flow. Default `false`.
   */
  quietControls?: boolean;
  /** Rows are 32 (compact) or 40 (comfortable); coarse pointers always get 52. */
  density?: "compact" | "comfortable";
  /** Row count above which rows are virtualized (default 100, same as List). */
  virtualizeAbove?: number;
  /**
   * A bounded scroll container that holds this tree (and maybe others): virtualization windows against it instead
   * of the tree's own element, which then grows with its rows (ALY-253.3, NFR-03: several space trees in one
   * scrolling pane). Give it `position: relative` so the tree's offset inside it can be measured.
   */
  scrollParent?: HTMLElement | null;
  overscan?: number;
  loading?: boolean;
  /** Caller's `toUserError` result: ErrorState with Retry when there are no nodes, inline above them otherwise. */
  error?: UserError;
  onRetry?: () => void;
  /** Shown instead of the tree when there are no nodes (EmptyState). */
  empty?: TreeEmpty;
  labels?: Partial<TreeLabels>;
  /**
   * Multi-selection (ALY-161.1). Passing it turns selection mode on: `aria-multiselectable`, a visual checkbox
   * column, `aria-selected` = checked and `aria-current="page"` for the node marked `selected`. Shift click
   * (range, by node id), Cmd/Ctrl click, Space and Shift+ArrowUp/Down request a new set; Esc clears; Enter and a
   * plain click still open. Without it the Tree is unchanged. The caller clamps the size.
   */
  selection?: readonly string[];
  /** The requested set of checked ids, in visible-list order. */
  onSelectionChange?: (ids: string[]) => void;
}
