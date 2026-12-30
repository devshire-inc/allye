import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactElement } from "react";

import type { Editor } from "@tiptap/core";

import { cn } from "@v2/ui/cn";

import { dockStrings as t } from "./dock-strings";
import {
  TABLE_PICKER_CELL_CLASS,
  TABLE_PICKER_CELL_IN_RANGE_CLASS,
  TABLE_PICKER_CLASS,
  TABLE_PICKER_GRID_CLASS,
  TABLE_PICKER_READOUT_CLASS,
  TABLE_PICKER_ROW_CLASS,
} from "./menu-classes";
import {
  DEFAULT_TABLE_SIZE,
  TABLE_SIZE_MAX,
  TABLE_SIZE_MIN,
  clampTableSize,
  getTableSizeRequester,
  setTableSizeRequester,
  type TableSize,
  type TableSizeRequest,
} from "./table-commands";
import { visibleViewport, type VisibleBox } from "./use-keyboard-inset";

// TableSizePicker (ALY-137.3; AC-03, D-05, NFR-02, NFR-03): the size picker of the Table insert, for ONE editable editor.
// It registers itself with `setTableSizeRequester`, so every Table entry reaches it through the same path: the slash
// item, the dock's Insert > Table and the palette's Table entry (both run the slash item). Mounted by `EditorMenus` (the
// lazy editor chunk only); without it (a custom `menus` slot) the Table entries insert 3 x 3 at once.
//
// Rules (proved in __tests__/menus-table.test.tsx):
//  - A `role="grid"` of 6 x 6 cells (rows x columns, 1 to 6 each) with a roving tabindex; it opens on the request's
//    size (3 x 3, so the slash item's Enter at once still inserts 3 x 3). Arrows change the size (clamped), Home / End
//    the columns (with Ctrl the rows too), the pointer previews a size; Enter, Space or a click inserts it, with a
//    header row, and gives the focus back to the editor. A polite readout says "R x C".
//  - Esc (also Tab, and a focus that leaves) closes without inserting and returns the focus to the editor; an outside
//    press closes it where the person clicked. It closes when the editor becomes read-only or is destroyed.
//  - Placed below the caret, else above it, else clamped, always fully inside the VISIBLE area: the visual viewport
//    (`visibleViewport`, the measure of the accessory bar's keyboard inset: never under a phone's soft keyboard or off
//    a scrolled iOS page) ending at a visible accessory bar; re-placed on visualViewport resize and scroll while open.
//  - Not a Radix layer (the ALY-136 lesson: a dismissable layer swallows Esc and keeps a Dialog hosting the editor from
//    closing, or closes it): a fixed element inline in the editor root, Esc handled by a window capture listener that
//    runs before any Radix layer and before the editor root's `onEscape`.

const SIZES: readonly number[] = Array.from({ length: TABLE_SIZE_MAX - TABLE_SIZE_MIN + 1 }, (_, index) => TABLE_SIZE_MIN + index);

const cellKey = (size: TableSize) => `${size.rows}x${size.cols}`;

/** Gap between the picker and the caret or the edge of the visible area. */
const MARGIN = 8;

/** The phone accessory bar of the same editor (EditorDock `variant="accessory"`), a sibling in the editor root. */
const ACCESSORY_SELECTOR = '[data-ay-editor-dock="accessory"]';

/** The visible area (the visual viewport: not under the soft keyboard), ending at the top of a visible accessory bar. */
function visibleArea(bar: HTMLElement | null): VisibleBox {
  const area = visibleViewport();
  const barTop = bar?.getBoundingClientRect().top;
  if (barTop !== undefined && barTop > area.top && barTop < area.bottom) area.bottom = barTop;
  return area;
}

/** Below the caret when it fits, else above it, else clamped: always fully inside `area` (its top wins when too tall). */
function placeBeside(caret: { top: number; bottom: number; left: number }, size: { width: number; height: number }, area: VisibleBox): { top: number; left: number } {
  const below = caret.bottom + MARGIN;
  const above = caret.top - MARGIN - size.height;
  let top: number;
  if (below + size.height <= area.bottom - MARGIN) top = below;
  else if (above >= area.top + MARGIN) top = above;
  else top = Math.max(area.top + MARGIN, area.bottom - MARGIN - size.height);
  const left = Math.max(area.left + MARGIN, Math.min(caret.left, area.right - MARGIN - size.width));
  return { top, left };
}

export interface TableSizePickerProps {
  editor: Editor | null;
}

export function TableSizePicker({ editor }: TableSizePickerProps): ReactElement | null {
  const uid = useId();
  const [request, setRequest] = useState<TableSizeRequest | null>(null);
  const [size, setSize] = useState<TableSize>(DEFAULT_TABLE_SIZE);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const sizeRef = useRef(size);
  sizeRef.current = size;

  // The one requester of this editor: the slash, dock and palette Table entries ask it for a size.
  useEffect(() => {
    if (!editor) return undefined;
    const requester = (next: TableSizeRequest) => {
      if (next.editor.isDestroyed || !next.editor.isEditable) return;
      const initial = { rows: clampTableSize(next.initial.rows), cols: clampTableSize(next.initial.cols) };
      sizeRef.current = initial;
      setSize(initial);
      setRequest(next);
    };
    setTableSizeRequester(editor, requester);
    return () => {
      if (getTableSizeRequester(editor) === requester) setTableSizeRequester(editor, null);
    };
  }, [editor]);

  /** Closes without inserting; `focusEditor` gives the focus back to the editor (Esc, Tab), not an outside press. */
  const close = useCallback(
    (focusEditor: boolean) => {
      setRequest(null);
      if (focusEditor && editor && !editor.isDestroyed) editor.view.focus();
    },
    [editor],
  );
  const closeRef = useRef(close);
  closeRef.current = close;

  const focusCell = (next: TableSize) => {
    gridRef.current?.querySelector<HTMLElement>(`[data-ay-table-size="${cellKey(next)}"]`)?.focus({ preventScroll: true });
  };

  // On open: the focus goes to the chosen cell (the request's size).
  useLayoutEffect(() => {
    if (request) focusCell(sizeRef.current);
  }, [request]);

  // Esc from inside the picker; an outside press; the editor going read-only or away.
  useEffect(() => {
    if (!request || !editor) return undefined;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      if (!rootRef.current?.contains(event.target as Node | null)) return;
      event.preventDefault();
      event.stopPropagation();
      closeRef.current(true);
    };
    const onDown = (event: Event) => {
      if (!rootRef.current?.contains(event.target as Node | null)) closeRef.current(false);
    };
    const onUpdate = () => {
      if (editor.isDestroyed || !editor.isEditable) setRequest(null);
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onDown, true);
    editor.on("update", onUpdate);
    editor.on("transaction", onUpdate);
    editor.on("destroy", onUpdate);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onDown, true);
      editor.off("update", onUpdate);
      editor.off("transaction", onUpdate);
      editor.off("destroy", onUpdate);
    };
  }, [request, editor]);

  // Placement beside the caret, inside the VISIBLE area (a layout read; jsdom has none: guarded), and again whenever the
  // visual viewport moves while open (the soft keyboard opening or closing, an iOS page scroll, a rotation).
  useLayoutEffect(() => {
    if (!request || !editor) return undefined;
    const place = () => {
      const el = rootRef.current;
      if (!el || editor.isDestroyed) return;
      let caret: { top: number; bottom: number; left: number };
      try {
        caret = editor.view.coordsAtPos(editor.state.selection.head);
      } catch {
        return; // No layout: the fixed element keeps its place.
      }
      if (![caret.top, caret.bottom, caret.left].every(Number.isFinite)) return;
      const bar = el.parentElement?.querySelector<HTMLElement>(ACCESSORY_SELECTOR) ?? null;
      const { top, left } = placeBeside(caret, { width: el.offsetWidth, height: el.offsetHeight }, visibleArea(bar));
      el.style.top = `${top}px`;
      el.style.left = `${left}px`;
    };
    place();
    const vv = window.visualViewport;
    vv?.addEventListener("resize", place);
    vv?.addEventListener("scroll", place);
    window.addEventListener("resize", place);
    return () => {
      vv?.removeEventListener("resize", place);
      vv?.removeEventListener("scroll", place);
      window.removeEventListener("resize", place);
    };
  }, [request, editor]);

  if (!request || !editor || editor.isDestroyed) return null;

  const choose = (next: TableSize) => {
    sizeRef.current = next;
    setSize(next);
    focusCell(next);
  };

  const insert = (chosen: TableSize) => {
    setRequest(null);
    request.insert(chosen);
    if (!editor.isDestroyed) editor.view.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const current = sizeRef.current;
    let { rows, cols } = current;
    switch (event.key) {
      case "ArrowUp":
        rows -= 1;
        break;
      case "ArrowDown":
        rows += 1;
        break;
      case "ArrowLeft":
        cols -= 1;
        break;
      case "ArrowRight":
        cols += 1;
        break;
      case "Home":
        cols = TABLE_SIZE_MIN;
        if (event.ctrlKey || event.metaKey) rows = TABLE_SIZE_MIN;
        break;
      case "End":
        cols = TABLE_SIZE_MAX;
        if (event.ctrlKey || event.metaKey) rows = TABLE_SIZE_MAX;
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        event.stopPropagation();
        insert(current);
        return;
      case "Tab":
        event.preventDefault();
        close(true);
        return;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    choose({ rows: clampTableSize(rows), cols: clampTableSize(cols) });
  };

  const hintId = `${uid}-hint`;

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-label={t.tablePicker.label}
      data-ay-table-picker=""
      // The focus moved somewhere outside (a pointer-less move such as a screen reader): never left stranded open.
      onBlur={(event) => {
        const next = event.relatedTarget as Node | null;
        if (next && !event.currentTarget.contains(next)) close(false);
      }}
      style={{ position: "fixed", top: 0, left: 0 }}
      className={TABLE_PICKER_CLASS}
    >
      <div ref={gridRef} role="grid" aria-label={t.tablePicker.gridLabel} aria-describedby={hintId} onKeyDown={onKeyDown} className={TABLE_PICKER_GRID_CLASS}>
        {SIZES.map((rows) => (
          <div key={rows} role="row" className={TABLE_PICKER_ROW_CLASS}>
            {SIZES.map((cols) => {
              const active = rows === size.rows && cols === size.cols;
              return (
                <div key={cols} role="gridcell" aria-selected={active}>
                  <button
                    type="button"
                    tabIndex={active ? 0 : -1}
                    aria-label={t.tablePicker.size(rows, cols)}
                    data-ay-table-size={cellKey({ rows, cols })}
                    onMouseEnter={() => choose({ rows, cols })}
                    onClick={() => insert({ rows, cols })}
                    className={cn(TABLE_PICKER_CELL_CLASS, rows <= size.rows && cols <= size.cols && TABLE_PICKER_CELL_IN_RANGE_CLASS)}
                  />
                </div>
              );
            })}
          </div>
        ))}
      </div>
      <div role="status" aria-live="polite" aria-atomic="true" className={TABLE_PICKER_READOUT_CLASS}>
        {t.tablePicker.size(size.rows, size.cols)}
      </div>
      <span id={hintId} hidden>
        {t.tablePicker.hint}
      </span>
    </div>
  );
}
