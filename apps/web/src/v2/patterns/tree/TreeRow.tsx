import { useDraggable, useDroppable } from "@dnd-kit/core";
import { useCallback, useRef, type FocusEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";

import { PixelIcon } from "@v2/assets/icons/PixelIcon";
import { Checkbox } from "@v2/ui/Checkbox";
import { cn } from "@v2/ui/cn";
import { ROW_HEIGHT_CLASS, type RowHeight, type VirtualRowProps } from "@v2/ui/use-virtual-rows";

import { indentClass, treeChevronVariants, treeRowVariants } from "./row";
import type { TreeLabels, TreeNode, TreeVariant } from "./types";

// One treeitem (ALY-73.19). The row is the focusable, roving element; the chevron and the drag handle are
// pointer-only (aria-hidden): the keyboard toggles with ArrowLeft/Right and moves with Alt+Arrow. Controls
// inside `actions` keep their own keys (the Tree ignores events that do not target the row itself).

const HANDLE_ICON = 12;
const CHEVRON_ICON = 8;
const STAR_ICON = 10;
// KB looks: board chevron 9 and glyph 13 snap down to the PixelIcon steps 8 and 12 (as the default chevron).
const KB_CHEVRON_ICON = 8;
const KB_GLYPH_ICON = 12;

// Hover/focus reveal of the row controls (and always on a coarse pointer, where nothing hovers).
const REVEAL = "opacity-0 coarse:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100";

// eslint-disable-next-line no-control-regex
const IN_APP_HREF = /^(?:\/|#\/)(?![/\\])[^\\\u0000-\u001f\u007f]*$/;

export type RowDrop = "none" | "before" | "after" | "inside" | "forbidden";

export interface TreeRowProps {
  node: TreeNode;
  label: string;
  index: number;
  level: number;
  setSize: number;
  position: number;
  rowHeight: RowHeight;
  virtualized: boolean;
  /** Drill mode: no `aria-expanded`, no chevron; a click goes in (folder) or selects (leaf). */
  drill?: boolean;
  /** Two-line clamp instead of a single truncated line. */
  wrapLabel?: boolean;
  /** Row look (ALY-253.1). */
  variant?: TreeVariant;
  /** KB looks: the handle, checkbox and actions take no width (`TreeProps.quietControls`). */
  quiet?: boolean;
  drop: RowDrop;
  dragging: boolean;
  canDrag: boolean;
  labels: TreeLabels;
  /** Real link for the label (caller-validated); ignored on a disabled row. */
  href?: string;
  actions?: ReactNode;
  /** Selection mode: `checked` is the row's check state; a modified click selects instead of opening. */
  selectionMode?: boolean;
  checked?: boolean;
  /** Some row of the tree is checked: quiet checkboxes stay visible. */
  selectionActive?: boolean;
  onCheck?: (id: string) => void;
  onRange?: (id: string) => void;
  virtualProps: VirtualRowProps;
  onSelect: (id: string) => void;
  onToggle: (id: string) => void;
  /** Drill-aware row activation (folder: go in, leaf: select). */
  onActivate?: (node: TreeNode) => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>, index: number) => void;
  onFocusRow: (event: FocusEvent<HTMLElement>, index: number, tabIndex: number | undefined) => void;
}

export function TreeRow({
  node,
  label,
  index,
  level,
  setSize,
  position,
  rowHeight,
  virtualized,
  drill = false,
  wrapLabel = false,
  variant = "default",
  quiet: quietProp = false,
  drop,
  dragging,
  canDrag,
  labels,
  href: hrefProp,
  actions,
  selectionMode = false,
  checked = false,
  selectionActive = false,
  onCheck,
  onRange,
  virtualProps,
  onSelect,
  onToggle,
  onActivate,
  onKeyDown,
  onFocusRow,
}: TreeRowProps) {
  const { setNodeRef: setDragNode, setActivatorNodeRef, listeners } = useDraggable({ id: node.id, disabled: !canDrag });
  const { setNodeRef: setDropNode } = useDroppable({ id: node.id });
  const { ref: virtualRef, style, tabIndex, "data-v2-row": rowIndex } = virtualProps;

  // A stable ref per row index: dnd-kit measures on every ref change, the virtual hook needs the index.
  const virtualRefLatest = useRef(virtualRef);
  virtualRefLatest.current = virtualRef;
  const setRefs = useCallback(
    (el: HTMLDivElement | null) => {
      virtualRefLatest.current(el);
      setDragNode(el);
      setDropNode(el);
    },
    // `index` re-registers the element when the row's position changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [index, setDragNode, setDropNode],
  );

  const disabled = node.disabled === true;
  // A node that opts out of the checkbox behaves as outside selection mode for clicks.
  const checkable = selectionMode && node.selectable !== false;
  const anchorRef = useRef<HTMLAnchorElement | null>(null);
  // Only in-app paths become links: `/path` (browser router) or `#/path` (hash router); `//host`, `scheme:`,
  // backslashes and control characters are ignored.
  const href = !disabled && hrefProp !== undefined && IN_APP_HREF.test(hrefProp) ? hrefProp : undefined;
  const expandable = node.hasChildren;
  const onClick = (event: MouseEvent<HTMLElement>) => {
    if (event.defaultPrevented || disabled) return;
    if (checkable) {
      const onBox = (event.target as HTMLElement).closest("[data-tree-check]") !== null;
      const plain = event.button === 0 && !event.altKey;
      if (onBox || (plain && (event.metaKey || event.ctrlKey))) {
        event.preventDefault();
        onCheck?.(node.id);
        return;
      }
      if (plain && event.shiftKey) {
        event.preventDefault();
        onRange?.(node.id);
        return;
      }
    }
    if (href !== undefined && (event.target as HTMLElement).closest("a") === anchorRef.current) {
      // Modified and non-primary clicks keep the browser default (new tab, no select).
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
    }
    if (drill && onActivate) onActivate(node);
    else onSelect(node.id);
  };
  const kb = variant !== "default";
  const quiet = kb && quietProp;
  const overlayActions = quiet && variant === "kb";
  // The checkbox covers the glyph on the `kb` look only: on `kb-touch` (coarse, always shown) it keeps its column.
  const overlayCheck = quiet && variant === "kb";
  const selectedLook = node.selected === true || checked;
  // KB looks: tight line height (board 1.3) so a titled row with a subtitle fits the 32 px virtual slot.
  const labelClass = cn("min-w-0 flex-1 text-left", wrapLabel ? "line-clamp-2 break-words" : "truncate", kb && "leading-tight");
  // The subtitle and the markers' label are the row's description (no generated ids: renders stay identical);
  // the name stays the title.
  const description = [kb ? node.description : undefined, node.markers ? node.markersLabel : undefined]
    .filter((part): part is string => typeof part === "string" && part !== "")
    .join(", ");
  const labelNode =
    href !== undefined ? (
      <a
        ref={anchorRef}
        href={href}
        tabIndex={-1}
        onMouseDown={(event) => {
          // A primary press must not park focus on the tabindex -1 anchor: the row stays the roving tab stop.
          if (event.button !== 0) return;
          event.preventDefault();
          (event.currentTarget.closest('[role="treeitem"]') as HTMLElement | null)?.focus();
        }} dir="auto" className={labelClass}
      >
        {label}
      </a>
    ) : (
      <span dir="auto" className={labelClass}>{label}</span>
    );
  const markers = node.markers ? (
    <span data-tree-markers="" className="flex shrink-0 items-center gap-ay-4">
      {node.markers}
    </span>
  ) : null;
  const badge =
    node.badge !== undefined && node.badge !== "" ? (
      <span className="shrink-0 font-mono text-ay-2xs text-ay-m">{node.badge}</span>
    ) : null;
  const toggle = (event: MouseEvent<HTMLElement>) => {
    event.stopPropagation();
    if (expandable && !disabled) onToggle(node.id);
  };
  const handle = (className: string) => (
    <span
      ref={setActivatorNodeRef}
      data-testid="tree-handle"
      aria-hidden="true"
      title={labels.dragHandle(label)}
      {...listeners}
      onClick={(event) => event.stopPropagation()}
      className={cn(className, "cursor-grab touch-none text-ay-m")}
    >
      <PixelIcon name="draghandle" size={HANDLE_ICON} />
    </span>
  );
  // KB looks: the chevron (or the leaf spacer of the same width) and the leading glyph or icon.
  const kbLook = variant === "default" ? undefined : variant;
  const chevron = expandable ? (
    <span data-testid="tree-chevron" aria-hidden="true" onClick={toggle} className={treeChevronVariants({ look: kbLook })}>
      <PixelIcon name={node.expanded ? "chevrondown" : "chevronright"} size={KB_CHEVRON_ICON} />
    </span>
  ) : (
    <span data-testid="tree-spacer" aria-hidden="true" className={treeChevronVariants({ look: kbLook })} />
  );
  const lead = node.icon ? (
    <span aria-hidden="true" className="flex shrink-0">
      {node.icon}
    </span>
  ) : (
    <span
      data-tree-glyph=""
      aria-hidden="true"
      className={cn("flex shrink-0", selectedLook ? "text-ay-a" : expandable ? "text-ay-t2" : "text-ay-m")}
    >
      <PixelIcon name={expandable ? "folderopen" : "docs"} size={KB_GLYPH_ICON} />
    </span>
  );

  return (
    <div
      ref={setRefs}
      role="treeitem"
      aria-label={label}
      aria-description={description === "" ? undefined : description}
      aria-level={level}
      aria-setsize={setSize}
      aria-posinset={position}
      aria-expanded={expandable && !drill ? node.expanded : undefined}
      aria-selected={selectionMode ? checked : node.selected === true}
      aria-current={selectionMode && node.selected === true ? "page" : undefined}
      aria-disabled={disabled ? true : undefined}
      tabIndex={tabIndex}
      title={node.title ?? label}
      data-v2-row={rowIndex}
      data-node-id={node.id}
      data-favourite={node.favourite ? "true" : undefined}
      data-drop={drop === "none" ? undefined : drop}
      data-dragging={dragging ? "true" : undefined}
      style={style}
      onClick={onClick}
      onFocus={(event) => onFocusRow(event, index, tabIndex)}
      onKeyDown={(event) => onKeyDown(event, index)}
      data-kind={kb ? (expandable ? "folder" : "page") : undefined}
      className={cn(
        treeRowVariants({
          look: variant,
          tone: selectedLook ? "selected" : "default",
          weight: kb && level === 1 ? "strong" : "regular",
          drop,
          motion: dragging ? "dragging" : "idle",
          availability: disabled ? "disabled" : "enabled",
          placement: virtualized ? "virtual" : "flow",
        }),
        kb && !virtualized ? "" : ROW_HEIGHT_CLASS[rowHeight],
        indentClass(level - 1, variant),
      )}
    >
      {canDrag && !quiet ? handle(cn("-ml-ay-4 flex w-ay-12 shrink-0", REVEAL)) : null}
      {checkable && !overlayCheck ? (
        <span data-testid="tree-check" data-tree-check="" aria-hidden="true" className="flex shrink-0">
          <Checkbox tabIndex={-1} aria-hidden="true" checked={checked} disabled={disabled} />
        </span>
      ) : null}
      {kb ? (
        <>
          {quiet ? (
            // Quiet: the handle hangs in the indent before the chevron (no width of its own).
            <span className="relative flex shrink-0">
              {canDrag ? handle(cn("absolute inset-y-0 right-full flex w-ay-12 items-center", REVEAL)) : null}
              {chevron}
            </span>
          ) : (
            chevron
          )}
          <span className="flex min-w-0 flex-1 items-center gap-ay-8 px-ay-4">
            {overlayCheck && checkable ? (
              // Quiet: the checkbox covers the glyph (no column of its own); always shown while something is checked.
              <span className="relative flex shrink-0">
                {lead}
                <span
                  data-testid="tree-check"
                  data-tree-check=""
                  data-reveal={selectionActive ? "always" : "hover"}
                  aria-hidden="true"
                  className={cn(
                    "absolute left-1/2 top-1/2 flex -translate-x-1/2 -translate-y-1/2",
                    selectionActive ? "" : REVEAL,
                  )}
                >
                  <Checkbox tabIndex={-1} aria-hidden="true" checked={checked} disabled={disabled} />
                </span>
              </span>
            ) : (
              lead
            )}
            {node.description ? (
              <span className="flex min-w-0 flex-1 flex-col">
                {labelNode}
                <span dir="auto" className="truncate font-mono text-ay-2xs font-normal leading-tight text-ay-m">
                  {node.description}
                </span>
              </span>
            ) : (
              labelNode
            )}
            {markers}
            {badge}
          </span>
        </>
      ) : (
        <>
          {drill ? null : (
          <span
            data-testid="tree-chevron"
            aria-hidden="true"
            onClick={toggle}
            className={cn(
              "flex w-ay-10 shrink-0 text-ay-m",
              expandable ? "" : "invisible",
              node.expanded ? "rotate-90" : "",
            )}
          >
            <PixelIcon name="chevronright" size={CHEVRON_ICON} />
          </span>
          )}
          {node.icon ? (
            <span aria-hidden="true" className="flex shrink-0 text-ay-m">
              {node.icon}
            </span>
          ) : null}
          {labelNode}
          {markers}
          {badge}
        </>
      )}
      {node.favourite ? (
        <span aria-hidden="true" className="flex shrink-0 text-ay-warn">
          <PixelIcon name="star" size={STAR_ICON} />
        </span>
      ) : null}
      {actions && overlayActions ? (
        // Quiet `kb` look: over the right edge on the row's own surface (hover, or the selected fill, which stays
        // on hover), so the title keeps the row width.
        <span
          data-tree-actions=""
          className={cn(
            "absolute right-ay-2 top-1/2 flex -translate-y-1/2 items-center gap-ay-4 rounded-ay-8 px-ay-2",
            selectedLook ? "bg-ay-as" : "bg-ay-r",
            REVEAL,
          )}
        >
          {actions}
        </span>
      ) : actions ? (
        <span className={cn("flex shrink-0 items-center gap-ay-4", REVEAL)}>{actions}</span>
      ) : null}
    </div>
  );
}
