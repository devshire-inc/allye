import { Extension, type CommandProps, type Editor } from "@tiptap/core";
import type { Node as ProseNode, NodeType } from "@tiptap/pm/model";
import { NodeSelection, Plugin, PluginKey, Selection, TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import { CellSelection, TableMap, addColumn, addRow, findTable, type FindNodeResult, type TableRect } from "@tiptap/pm/tables";
import type { EditorView } from "@tiptap/pm/view";

import { runKbTableCommand } from "@/components/kb/editor/block-ops";
import { kbSlashKey } from "@/components/kb/editor/slash-utils";

// Table commands and keys of the v2 editor (ALY-137.2; AC-03, AC-04, AC-05, BR-03, BR-04, BR-06, D-05, D-06, D-07).
// v2-owned (D-06): headless, no React, no strings. The dock, the palette and the size picker (ALY-137.3) call:
//  - `insertTableOfSize(editor, rows, cols)`: a header row plus body rows, each size clamped to 1..6
//    (`clampTableSize`), the caret in the first cell and a paragraph right after the table.
//  - `tableCommandAvailability` / `canRunTableCommand` / `runTableCommand` for the row and column commands; the first
//    row is the Markdown header row (BR-03): it is never deleted and no row goes above it. The deletes go through
//    `runKbTableCommand` (block-ops), which offers the Undo notice.
//  - `getColumnAlign` (for `aria-pressed`) and `setColumnAlign`: the `kbAlign` attribute of EVERY cell of the column;
//    the header cell is the stored source (BR-04), written by the adapter as the delimiter row.
//  - `setTableSizeRequester(editor, fn)`: the slash Table item asks the registered picker for a size; without one it
//    inserts 3 x 3 at once (AC-03).
// `TableKeys` (both presets, via `baseMenuExtensions`): Tab / Shift+Tab move between cells, Tab in the last cell adds a
// row only when that row is not empty (D-07), and Esc, Ctrl+Enter, ArrowDown in the last row or Tab from an empty last
// row leave the table into the paragraph after it, which is created when missing (BR-06: never a keyboard trap).

export const TABLE_SIZE_MIN = 1;
export const TABLE_SIZE_MAX = 6;

export interface TableSize {
  rows: number;
  cols: number;
}

/** The size the slash Table item inserts at once (AC-03), and the picker's starting size. */
export const DEFAULT_TABLE_SIZE: Readonly<TableSize> = Object.freeze({ rows: 3, cols: 3 });

/** A table dimension as a whole number from 1 to 6 (D-05); not a number gives 1. */
export function clampTableSize(value: number): number {
  if (Number.isNaN(value)) return TABLE_SIZE_MIN;
  return Math.min(TABLE_SIZE_MAX, Math.max(TABLE_SIZE_MIN, Math.trunc(value)));
}

const CELL_TYPES = new Set(["tableCell", "tableHeader"]);

/** The table holding the selection: its cells, a cell selection, or the table itself selected as a node. */
function tableOf(state: EditorState): FindNodeResult | null {
  const { selection } = state;
  if (selection instanceof NodeSelection && selection.node.type.spec.tableRole === "table") {
    return { node: selection.node, pos: selection.from, start: selection.from + 1, depth: selection.$from.depth + 1 };
  }
  return findTable(selection instanceof CellSelection ? selection.$headCell : selection.$head);
}

/** The position before the cell holding the selection head; null when the selection is not in a cell. */
function headCellPos(state: EditorState): number | null {
  const { selection } = state;
  if (selection instanceof CellSelection) return selection.$headCell.pos;
  const { $head } = selection;
  for (let depth = $head.depth; depth > 0; depth -= 1) {
    if (CELL_TYPES.has($head.node(depth).type.name)) return $head.before(depth);
  }
  return null;
}

/** The rectangle of the selected cells (prosemirror-tables), or null when the selection is not in a cell. */
function cellRect(state: EditorState): TableRect | null {
  const cell = headCellPos(state);
  const table = cell === null ? null : findTable(state.doc.resolve(cell));
  if (cell === null || !table) return null;
  const map = TableMap.get(table.node);
  const anchor = state.selection instanceof CellSelection ? state.selection.$anchorCell.pos : cell;
  const rect = map.rectBetween(anchor - table.start, cell - table.start);
  return { ...rect, map, tableStart: table.start, table: table.node };
}

// ---- alignment (BR-04) ------------------------------------------------------------------------------------------------

export type ColumnAlign = "left" | "center" | "right" | "none";
type KbAlign = "left" | "center" | "right" | null;

const toKbAlign = (align: ColumnAlign): KbAlign => (align === "none" ? null : align);
const fromKbAlign = (value: unknown): ColumnAlign => (value === "left" || value === "center" || value === "right" ? value : "none");

/** Cell attributes with the alignment set; the stock `align` attribute of the cell, when the schema has it, mirrors it. */
function alignedAttrs(cell: ProseNode, align: KbAlign): Record<string, unknown> {
  return { ...cell.attrs, kbAlign: align, ...("align" in cell.attrs ? { align } : {}) };
}

/** Sets the cell at `pos` (document position) to `align`, and to `type` when given; no step when nothing changes. */
function setCell(tr: Transaction, pos: number, align: KbAlign, type?: NodeType): void {
  const cell = tr.doc.nodeAt(pos);
  if (!cell) return;
  const nextType = type ?? cell.type;
  if (nextType === cell.type && (cell.attrs.kbAlign ?? null) === align && (!("align" in cell.attrs) || (cell.attrs.align ?? null) === align)) return;
  tr.setNodeMarkup(pos, nextType, alignedAttrs(cell, align));
}

/** The table node starting at `tableStart` in the transaction's document, with its map. */
function tableIn(tr: Transaction, tableStart: number): { table: ProseNode; map: TableMap } | null {
  const table = tr.doc.nodeAt(tableStart - 1);
  return table ? { table, map: TableMap.get(table) } : null;
}

/** The alignment of column `col`: its header cell's (BR-04). */
function headerAlign(table: ProseNode, map: TableMap, col: number): KbAlign {
  const header = table.nodeAt(map.map[col]);
  return header?.attrs.kbAlign === "left" || header?.attrs.kbAlign === "center" || header?.attrs.kbAlign === "right" ? header.attrs.kbAlign : null;
}

/** Gives the cells that START in row `row` the alignment of their column (a new row). */
function alignRow(tr: Transaction, tableStart: number, row: number): void {
  const found = tableIn(tr, tableStart);
  if (!found) return;
  const { table, map } = found;
  for (let col = 0; col < map.width; col += 1) {
    const pos = map.map[row * map.width + col];
    const rect = map.findCell(pos);
    if (rect.top !== row || rect.left !== col) continue;
    setCell(tr, tableStart + pos, headerAlign(table, map, col));
  }
}

/**
 * Gives the cells of the new column `col` the alignment of `neighbour` and keeps the first row a header row: a column
 * added to a table that has only a header row would otherwise get a body cell there (prosemirror-tables types a new
 * cell after a header COLUMN as a body cell), and a first row that is not all header cells is flattened (ALY-143).
 */
function alignNewColumn(tr: Transaction, tableStart: number, col: number, neighbour: number): void {
  const found = tableIn(tr, tableStart);
  if (!found) return;
  const { table, map } = found;
  const align = headerAlign(table, map, neighbour);
  const header = table.type.schema.nodes.tableHeader;
  for (let row = 0; row < map.height; row += 1) {
    const pos = map.map[row * map.width + col];
    const rect = map.findCell(pos);
    // A cell spanning into the new column was widened, not added: it keeps its own alignment.
    if (rect.left !== col || rect.top !== row) continue;
    setCell(tr, tableStart + pos, align, row === 0 && header ? header : undefined);
  }
}

/** The alignment of the column of the selection head (its header cell); null when the selection is not in a cell. */
export function getColumnAlign(editor: Editor): ColumnAlign | null {
  const cell = headCellPos(editor.state);
  const table = cell === null ? null : findTable(editor.state.doc.resolve(cell));
  if (cell === null || !table) return null;
  const map = TableMap.get(table.node);
  return fromKbAlign(headerAlign(table.node, map, map.findCell(cell - table.start).left));
}

/** True when `setColumnAlign` can run: an editable editor with the selection in a cell. */
export function canSetColumnAlign(editor: Editor): boolean {
  return editor.isEditable && cellRect(editor.state) !== null;
}

/** Writes `align` on every cell of the selected column(s), header cell included (BR-04); one undo step. */
export function setColumnAlign(editor: Editor, align: ColumnAlign): boolean {
  if (!editor.isEditable) return false;
  const rect = cellRect(editor.state);
  if (!rect) return false;
  const { map, tableStart } = rect;
  const tr = editor.state.tr;
  const value = toKbAlign(align);
  const done = new Set<number>();
  for (let col = rect.left; col < rect.right; col += 1) {
    for (let row = 0; row < map.height; row += 1) {
      const pos = map.map[row * map.width + col];
      if (done.has(pos)) continue;
      done.add(pos);
      setCell(tr, tableStart + pos, value);
    }
  }
  if (tr.docChanged) editor.view.dispatch(tr);
  return true;
}

// ---- rows and columns (AC-04, BR-03) -----------------------------------------------------------------------------------

export type TableEditCommand = "addRowBefore" | "addRowAfter" | "addColumnBefore" | "addColumnAfter" | "deleteRow" | "deleteColumn" | "deleteTable";

/** The row and column commands, in the order a toolbar lists them. */
export const TABLE_EDIT_COMMANDS: readonly TableEditCommand[] = Object.freeze([
  "addRowBefore",
  "addRowAfter",
  "addColumnBefore",
  "addColumnAfter",
  "deleteRow",
  "deleteColumn",
  "deleteTable",
]);

/**
 * Why a command is not available: `headerRow` (the first row is the Markdown header row: it is never deleted and no
 * row goes above it, BR-03; a table with only a header row has no row to delete), `onlyColumn` (a table keeps at least
 * one column), `notInTable`, `readOnly`. The caller turns it into its own text.
 */
export type TableBlockReason = "readOnly" | "notInTable" | "headerRow" | "onlyColumn";

export type TableAvailability = { enabled: true } | { enabled: false; reason: TableBlockReason };

const AVAILABLE: TableAvailability = Object.freeze({ enabled: true });
const blocked = (reason: TableBlockReason): TableAvailability => ({ enabled: false, reason });

export function tableCommandAvailability(editor: Editor, command: TableEditCommand): TableAvailability {
  if (!editor.isEditable) return blocked("readOnly");
  if (command === "deleteTable") return tableOf(editor.state) ? AVAILABLE : blocked("notInTable");
  const rect = cellRect(editor.state);
  if (!rect) return blocked("notInTable");
  if ((command === "deleteRow" || command === "addRowBefore") && rect.top === 0) return blocked("headerRow");
  if (command === "deleteColumn" && rect.left === 0 && rect.right === rect.map.width) return blocked("onlyColumn");
  return AVAILABLE;
}

export function canRunTableCommand(editor: Editor, command: TableEditCommand): boolean {
  return tableCommandAvailability(editor, command).enabled;
}

/** Runs a row or column command on the selected cells (the deletes offer an Undo notice); false when not available. */
export function runTableCommand(editor: Editor, command: TableEditCommand): boolean {
  if (!canRunTableCommand(editor, command)) return false;
  if (command === "deleteRow" || command === "deleteColumn" || command === "deleteTable") {
    const table = tableOf(editor.state);
    return table ? runKbTableCommand(editor, table.pos, command) : false;
  }
  return editor
    .chain()
    .focus()
    .command(({ tr, state }) => {
      const rect = cellRect(state);
      if (!rect) return false;
      if (command === "addRowBefore" || command === "addRowAfter") {
        const row = command === "addRowBefore" ? rect.top : rect.bottom;
        addRow(tr, rect, row);
        alignRow(tr, rect.tableStart, row);
      } else {
        const col = command === "addColumnBefore" ? rect.left : rect.right;
        addColumn(tr, rect, col);
        alignNewColumn(tr, rect.tableStart, col, command === "addColumnBefore" ? col + 1 : col - 1);
      }
      tr.scrollIntoView();
      return true;
    })
    .run();
}

// ---- insert (AC-03) ---------------------------------------------------------------------------------------------------

/** Puts an empty paragraph at `pos` (just after a table) unless a paragraph is already there; false when it cannot. */
function ensureParagraphAt(tr: Transaction, pos: number): boolean {
  const $pos = tr.doc.resolve(pos);
  const paragraph = tr.doc.type.schema.nodes.paragraph;
  if ($pos.nodeAfter?.type === paragraph) return true;
  if (!$pos.parent.canReplaceWith($pos.index(), $pos.index(), paragraph)) return false;
  tr.insert(pos, paragraph.create());
  return true;
}

/** The command of `insertTableOfSize`, for a chain (the slash item removes its `/table` text in the same step). */
export function insertTableCommand(rows: number, cols: number) {
  return ({ tr, dispatch, commands, editor }: CommandProps): boolean => {
    if (!editor.schema.nodes.table || findTable(tr.selection.$head)) return false;
    if (!dispatch) return true;
    if (!commands.insertTable({ rows: clampTableSize(rows), cols: clampTableSize(cols), withHeaderRow: true })) return false;
    const table = findTable(tr.selection.$head);
    if (table) ensureParagraphAt(tr, table.pos + table.node.nodeSize);
    return true;
  };
}

/**
 * Inserts a table of `rows` rows (the header row included) and `cols` columns at the selection, each clamped to 1..6;
 * the caret goes into the first header cell and a paragraph follows the table (AC-03, AC-05). Never inside a cell.
 */
export function insertTableOfSize(editor: Editor, rows: number, cols: number): boolean {
  if (!editor.isEditable) return false;
  return editor.chain().focus().command(insertTableCommand(rows, cols)).run();
}

/** What the slash Table item hands to a size picker: the starting size and the insert to call with the chosen one. */
export interface TableSizeRequest {
  editor: Editor;
  initial: TableSize;
  insert: (size: TableSize) => boolean;
}

export type TableSizeRequester = (request: TableSizeRequest) => void;

const sizeRequesters = new WeakMap<Editor, TableSizeRequester>();

/** Registers (or clears, with null) the size picker the slash Table item opens for this editor (ALY-137.3). */
export function setTableSizeRequester(editor: Editor, requester: TableSizeRequester | null): void {
  if (requester) sizeRequesters.set(editor, requester);
  else sizeRequesters.delete(editor);
}

export function getTableSizeRequester(editor: Editor): TableSizeRequester | undefined {
  return sizeRequesters.get(editor);
}

// ---- keys (AC-05, BR-06, D-07) ----------------------------------------------------------------------------------------

/** Moves the caret into the paragraph right after the table, creating it when another block (or nothing) is there. */
function exitTable(view: EditorView, table: FindNodeResult): boolean {
  const after = table.pos + table.node.nodeSize;
  const tr = view.state.tr;
  if (ensureParagraphAt(tr, after)) tr.setSelection(TextSelection.create(tr.doc, after + 1));
  else tr.setSelection(Selection.near(tr.doc.resolve(after), 1));
  view.dispatch(tr.scrollIntoView());
  return true;
}

/** ArrowDown out of the last row: into the block after the table, a new paragraph when there is none. */
function exitTableDown(view: EditorView, table: FindNodeResult): boolean {
  const after = table.pos + table.node.nodeSize;
  if (view.state.doc.resolve(after).nodeAfter) {
    view.dispatch(view.state.tr.setSelection(Selection.near(view.state.doc.resolve(after), 1)).scrollIntoView());
    return true;
  }
  return exitTable(view, table);
}

/** The whole text of a cell selected, as the stock Tab does. */
function selectCell(tr: Transaction, cellPos: number): Transaction {
  const cell = tr.doc.nodeAt(cellPos);
  if (!cell) return tr;
  return tr.setSelection(TextSelection.between(tr.doc.resolve(cellPos), tr.doc.resolve(cellPos + cell.nodeSize)));
}

/** A row holds nothing: no text other than spaces and no inline atom (a raw Markdown span, an image). */
function rowIsEmpty(row: ProseNode): boolean {
  let empty = true;
  row.descendants((node) => {
    if ((node.isText && (node.text ?? "").trim() !== "") || (node.isInline && node.isAtom && node.type.name !== "hardBreak")) empty = false;
    return empty;
  });
  return empty;
}

/** Tab (forward) or Shift+Tab (back) from the cell holding the selection. */
function tabCell(view: EditorView, dir: 1 | -1): boolean {
  const { state } = view;
  const cell = headCellPos(state);
  const table = cell === null ? null : findTable(state.doc.resolve(cell));
  if (cell === null || !table) return false;
  const map = TableMap.get(table.node);
  const cells = map.cellsInRect({ left: 0, top: 0, right: map.width, bottom: map.height });
  const index = cells.indexOf(cell - table.start);
  const next = cells[index + dir];
  if (next !== undefined) {
    view.dispatch(selectCell(state.tr, table.start + next).scrollIntoView());
    return true;
  }
  // Shift+Tab in the first cell: the browser moves the focus on (stock behaviour).
  if (dir < 0) return false;
  const row = map.findCell(cell - table.start).top;
  if (rowIsEmpty(table.node.child(row))) return exitTable(view, table);
  const tr = state.tr;
  addRow(tr, { map, tableStart: table.start, table: table.node, left: 0, top: 0, right: map.width, bottom: map.height }, map.height);
  alignRow(tr, table.start, map.height);
  const grown = tableIn(tr, table.start);
  if (!grown) return false;
  view.dispatch(selectCell(tr, table.start + grown.map.map[map.height * grown.map.width]).scrollIntoView());
  return true;
}

type TableKeyAction = "next" | "previous" | "exit" | "exitDown";

/** What a key does in a table, or null when it is not the table's (IME, read-only, an open menu, outside a table). */
function tableKeyAction(view: EditorView, event: KeyboardEvent): TableKeyAction | null {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || view.composing || !view.editable) return null;
  if (kbSlashKey.getState(view.state)?.open) return null;
  const { key, shiftKey, altKey, ctrlKey, metaKey } = event;
  const { selection } = view.state;
  if (headCellPos(view.state) === null) return null;
  if (key === "Tab" && !altKey && !ctrlKey && !metaKey) return shiftKey ? "previous" : "next";
  // Esc with text selected in a cell is the bubble menu's (it collapses the selection; the next Esc leaves the table).
  if (key === "Escape" && !shiftKey && !altKey && !ctrlKey && !metaKey) return selection instanceof CellSelection || selection.empty ? "exit" : null;
  if (key === "Enter" && ctrlKey && !shiftKey && !altKey && !metaKey) return "exit";
  if (key === "ArrowDown" && !shiftKey && !altKey && !ctrlKey && !metaKey && selection instanceof TextSelection && selection.empty) {
    const rect = cellRect(view.state);
    if (rect && rect.bottom === rect.map.height && view.endOfTextblock("down")) return "exitDown";
  }
  return null;
}

/**
 * True when Esc leaves the table (the caret in a cell of an editable editor, nothing else took the key): the Editor
 * then lets the table have it before its `onEscape`, so the next Esc, outside the table, is the screen's.
 */
export function isTableEscape(view: EditorView, event: KeyboardEvent): boolean {
  return event.key === "Escape" && tableKeyAction(view, event) === "exit";
}

function handleTableKey(view: EditorView, event: KeyboardEvent): boolean {
  const action = tableKeyAction(view, event);
  if (action === null) return false;
  if (action === "next" || action === "previous") return tabCell(view, action === "next" ? 1 : -1);
  const table = tableOf(view.state);
  if (!table) return false;
  return action === "exitDown" ? exitTableDown(view, table) : exitTable(view, table);
}

/**
 * The table keys of both presets (AC-05, D-07). Default priority, registered with the menus: it runs before the stock
 * Table keymap (Tab), the HardBreak keymap (Ctrl+Enter) and the table arrow handling, and after every menu plugin
 * registered later (a picker, the Editor's own `extensions`), which keeps its keys while its popup is open. Enter is
 * not handled here: the base preset's Enter is `BaseTableCellKeys`, the kb preset's stays the stock one (AC-01).
 */
export const TableKeys = Extension.create({
  name: "v2TableKeys",

  addProseMirrorPlugins() {
    return [new Plugin({ key: new PluginKey("v2TableKeys"), props: { handleKeyDown: handleTableKey } })];
  },
});
