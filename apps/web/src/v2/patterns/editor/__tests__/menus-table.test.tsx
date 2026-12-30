import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { Extension, type JSONContent } from "@tiptap/core";
import { Plugin, TextSelection } from "@tiptap/pm/state";
import { CellSelection } from "@tiptap/pm/tables";
import { Editor } from "@tiptap/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { kbSlashKey } from "@/components/kb/editor/slash-utils";
import { kbStrings } from "@/lib/kb-strings";

import {
  DEFAULT_TABLE_SIZE,
  TABLE_EDIT_COMMANDS,
  TABLE_SIZE_MAX,
  TABLE_SIZE_MIN,
  baseMenuExtensions,
  canRunTableCommand,
  clampTableSize,
  getColumnAlign,
  insertTableOfSize,
  isTableEscape,
  runTableCommand,
  setColumnAlign,
  setTableSizeRequester,
  tableCommandAvailability,
  type ColumnAlign,
  type TableSizeRequest,
} from "../menus";
import { EditorDock } from "../menus/EditorDock";
import { dockStrings as t } from "../menus/dock-strings";
import { extensionsForPreset } from "../presets/registry";
import { getEditorMarkdown } from "../schema/stable-markdown";

import { mountEditor } from "./editor-harness";
import { installIntersectionObserver } from "./kb-harness";

// Table commands and keys of the v2 editor (ALY-137.2; AC-03, AC-04, AC-05, BR-03, BR-04, BR-06, D-05, D-06, D-07),
// through real editors of both presets: the size clamp and the insert, row and column commands (the header row is
// never deleted), column alignment stored in the delimiter row, and Tab / Shift+Tab / Esc / Ctrl+Enter / ArrowDown
// with a paragraph always after the table, so a keyboard user is never trapped in it.

const hoisted = vi.hoisted(() => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() }, toastFn: vi.fn() }));
vi.mock("sonner", async (original) => ({ ...(await original<typeof import("sonner")>()), toast: Object.assign(hoisted.toastFn, hoisted.toast) }));
vi.mock("mermaid", () => ({ default: { initialize: vi.fn(), render: vi.fn() } }));

const TABLE = "| h1 | h2 |\n| --- | --- |\n| a | b |\n| c | d |\n";
const deleted = kbStrings.menus.blockMenu.deleted;

const editors: Editor[] = [];
beforeEach(() => {
  installIntersectionObserver();
  hoisted.toastFn.mockClear();
  hoisted.toast.info.mockClear();
});
afterEach(() => {
  editors.splice(0).forEach((editor) => editor.destroy());
  cleanup();
  vi.unstubAllGlobals();
});

function make(preset: "base" | "kb", content: string | JSONContent = TABLE, editable = true, extra: Extension[] = []): Editor {
  const editor = new Editor({ extensions: [...extensionsForPreset(preset, {}), ...extra], content, editable, element: document.createElement("div") });
  editors.push(editor);
  return editor;
}
const base = (content: string | JSONContent = TABLE, editable = true) => make("base", content, editable);
const md = (editor: Editor) => getEditorMarkdown(editor);
const topTypes = (editor: Editor) => editor.state.doc.content.content.map((node) => node.type.name);

function tableAt(editor: Editor, index = 0): { node: NonNullable<ReturnType<Editor["state"]["doc"]["nodeAt"]>>; pos: number } {
  const found: number[] = [];
  editor.state.doc.descendants((node, at) => {
    if (node.type.name === "table") found.push(at);
    return node.type.name !== "table";
  });
  const pos = found[index] ?? -1;
  const node = editor.state.doc.nodeAt(pos);
  if (!node) throw new Error("no table");
  return { node, pos };
}

/** Position before the cell [row, col] of the first table. */
function cellPos(editor: Editor, row: number, col: number): number {
  const { node: table, pos: tablePos } = tableAt(editor);
  let pos = tablePos + 1;
  for (let r = 0; r < row; r += 1) pos += table.child(r).nodeSize;
  pos += 1;
  for (let c = 0; c < col; c += 1) pos += table.child(row).child(c).nodeSize;
  return pos;
}

/** The text position at the end (or start) of the paragraph of cell [row, col]. */
function inCell(editor: Editor, row: number, col: number, at: "start" | "end" = "end"): number {
  const pos = cellPos(editor, row, col);
  const cell = tableAt(editor).node.child(row).child(col);
  return at === "start" ? pos + 2 : pos + 2 + (cell.firstChild?.content.size ?? 0);
}

/** [row, col] of the cell holding the selection head, or null outside a table. */
function caretCell(editor: Editor): [number, number] | null {
  const { $head } = editor.state.selection;
  for (let depth = $head.depth; depth > 1; depth -= 1) {
    const name = $head.node(depth).type.name;
    if (name === "tableCell" || name === "tableHeader") return [$head.index(depth - 2), $head.index(depth - 1)];
  }
  return null;
}

const rows = (editor: Editor) => tableAt(editor).node.childCount;
const cols = (editor: Editor) => tableAt(editor).node.firstChild!.childCount;
const cellTypes = (editor: Editor) => tableAt(editor).node.content.content.map((row) => row.content.content.map((cell) => cell.type.name));
const columnAligns = (editor: Editor, col: number) => tableAt(editor).node.content.content.map((row) => row.child(col).attrs.kbAlign as string | null);

function press(editor: Editor, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  editor.view.dom.dispatchEvent(event);
  return event;
}

function typeThroughRules(editor: Editor, text: string): void {
  for (const ch of text) {
    const { from, to } = editor.state.selection;
    const handled = editor.view.someProp("handleTextInput", (f) => f(editor.view, from, to, ch, () => editor.state.tr.insertText(ch, from, to)));
    if (!handled) editor.view.dispatch(editor.state.tr.insertText(ch, from, to));
  }
}

/** The caret is in a top-level paragraph right after the first table (out of the table, not trapped). */
function caretRightAfterTable(editor: Editor): boolean {
  const { node, pos } = tableAt(editor);
  const { $head } = editor.state.selection;
  return caretCell(editor) === null && $head.parent.type.name === "paragraph" && $head.before() === pos + node.nodeSize;
}

// ---- size (D-05) ------------------------------------------------------------------------------------------------------

describe("clampTableSize (D-05)", () => {
  it("keeps a size within 1 to 6, whole numbers only", () => {
    expect([TABLE_SIZE_MIN, TABLE_SIZE_MAX]).toEqual([1, 6]);
    expect([0, 1, 3, 6, 7, -4, 2.9, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY].map(clampTableSize)).toEqual([1, 1, 3, 6, 6, 1, 2, 1, 6, 1]);
    expect(DEFAULT_TABLE_SIZE).toEqual({ rows: 3, cols: 3 });
  });
});

// ---- insert (AC-03) ---------------------------------------------------------------------------------------------------

describe("insertTableOfSize (AC-03)", () => {
  it.each([
    [1, 1],
    [4, 5],
    [6, 6],
    [2, 3],
  ])("inserts %i x %i with a header row, the caret in its first cell and a paragraph after it", (r, c) => {
    const editor = base("");
    expect(insertTableOfSize(editor, r, c)).toBe(true);
    expect(rows(editor)).toBe(r);
    expect(cols(editor)).toBe(c);
    expect(cellTypes(editor)[0].every((type) => type === "tableHeader")).toBe(true);
    expect(cellTypes(editor).slice(1).flat().every((type) => type === "tableCell")).toBe(true);
    expect(caretCell(editor)).toEqual([0, 0]);
    expect(topTypes(editor)).toEqual(["table", "paragraph"]);
  });

  it("writes an empty GFM table (header row, delimiter row, body rows)", () => {
    const editor = base("");
    insertTableOfSize(editor, 2, 3);
    expect(md(editor)).toBe("|  |  |  |\n| --- | --- | --- |\n|  |  |  |\n");
  });

  it("clamps the size to 1..6", () => {
    const editor = base("");
    insertTableOfSize(editor, 0, 9);
    expect([rows(editor), cols(editor)]).toEqual([1, 6]);
  });

  it("puts a paragraph between the table and the block after it (a heading)", () => {
    const editor = base("Intro\n\n## Next\n");
    editor.commands.setTextSelection(6);
    editor.commands.splitBlock();
    insertTableOfSize(editor, 2, 2);
    expect(topTypes(editor)).toEqual(["paragraph", "table", "paragraph", "heading", "paragraph"]);
    expect(md(editor)).toBe("Intro\n\n|  |  |\n| --- | --- |\n|  |  |\n\n## Next\n");
  });

  it("is one undo step", () => {
    const editor = base("");
    insertTableOfSize(editor, 2, 2);
    editor.commands.undo();
    expect(topTypes(editor)).toEqual(["paragraph"]);
  });

  it("never nests a table in a cell and does nothing in a read-only editor", () => {
    const editor = base();
    editor.commands.setTextSelection(inCell(editor, 1, 0));
    expect(insertTableOfSize(editor, 2, 2)).toBe(false);
    expect(md(editor)).toBe(TABLE);
    const readOnly = base("", false);
    expect(insertTableOfSize(readOnly, 2, 2)).toBe(false);
    expect(topTypes(readOnly)).toEqual(["paragraph"]);
  });
});

describe("the slash Table item (AC-03)", () => {
  function slashTable(editor: Editor) {
    editor.commands.focus("end");
    typeThroughRules(editor, "/table");
    expect(kbSlashKey.getState(editor.state)?.open).toBe(true);
    press(editor, { key: "Enter", keyCode: 13 });
  }

  it("Enter at once inserts 3 x 3 with a header row and a paragraph after it", () => {
    const editor = base("");
    slashTable(editor);
    expect([rows(editor), cols(editor)]).toEqual([3, 3]);
    expect(cellTypes(editor)[0]).toEqual(["tableHeader", "tableHeader", "tableHeader"]);
    expect(topTypes(editor)).toEqual(["table", "paragraph"]);
    expect(editor.state.doc.textContent).toBe("");
  });

  it("a table inserted right before a heading gets a paragraph after it", () => {
    const editor = base("## Next\n");
    editor.commands.setTextSelection(1);
    editor.commands.splitBlock();
    editor.commands.setTextSelection(1);
    editor.commands.setParagraph();
    typeThroughRules(editor, "/table");
    press(editor, { key: "Enter", keyCode: 13 });
    expect(topTypes(editor).slice(0, 3)).toEqual(["table", "paragraph", "heading"]);
  });

  it("asks a registered size picker instead (the /table text is removed, nothing is inserted until it answers)", () => {
    const editor = base("");
    const requests: TableSizeRequest[] = [];
    setTableSizeRequester(editor, (request) => requests.push(request));
    slashTable(editor);
    expect(requests).toHaveLength(1);
    expect(requests[0].initial).toEqual({ rows: 3, cols: 3 });
    expect(topTypes(editor)).toEqual(["paragraph"]);
    expect(editor.state.doc.textContent).toBe("");
    expect(requests[0].insert({ rows: 2, cols: 4 })).toBe(true);
    expect([rows(editor), cols(editor)]).toEqual([2, 4]);
    setTableSizeRequester(editor, null);
    editor.commands.setContent("", { emitUpdate: false });
    slashTable(editor);
    expect([rows(editor), cols(editor)]).toEqual([3, 3]);
  });
});

// ---- rows and columns (AC-04, BR-03) ----------------------------------------------------------------------------------

describe("row and column commands (AC-04, BR-03)", () => {
  it("lists the commands the dock offers", () => {
    expect([...TABLE_EDIT_COMMANDS]).toEqual(["addRowBefore", "addRowAfter", "addColumnBefore", "addColumnAfter", "deleteRow", "deleteColumn", "deleteTable"]);
  });

  it("insert row above and below a body row: body cells, the caret stays in its cell", () => {
    const editor = base();
    editor.commands.setTextSelection(inCell(editor, 1, 1));
    expect(runTableCommand(editor, "addRowBefore")).toBe(true);
    expect(caretCell(editor)).toEqual([2, 1]);
    expect(runTableCommand(editor, "addRowAfter")).toBe(true);
    expect(md(editor)).toBe("| h1 | h2 |\n| --- | --- |\n|  |  |\n| a | b |\n|  |  |\n| c | d |\n");
  });

  it("insert row below the header row adds a body row; insert row above it is refused (the first row is the header)", () => {
    const editor = base();
    editor.commands.setTextSelection(inCell(editor, 0, 0));
    expect(tableCommandAvailability(editor, "addRowBefore")).toEqual({ enabled: false, reason: "headerRow" });
    expect(runTableCommand(editor, "addRowBefore")).toBe(false);
    expect(md(editor)).toBe(TABLE);
    expect(runTableCommand(editor, "addRowAfter")).toBe(true);
    expect(cellTypes(editor)[1]).toEqual(["tableCell", "tableCell"]);
    expect(md(editor)).toBe("| h1 | h2 |\n| --- | --- |\n|  |  |\n| a | b |\n| c | d |\n");
  });

  it("insert column left and right: a header cell in the first row, body cells below", () => {
    const editor = base();
    editor.commands.setTextSelection(inCell(editor, 1, 0));
    expect(runTableCommand(editor, "addColumnBefore")).toBe(true);
    expect(runTableCommand(editor, "addColumnAfter")).toBe(true);
    expect(cellTypes(editor)[0]).toEqual(["tableHeader", "tableHeader", "tableHeader", "tableHeader"]);
    expect(md(editor)).toBe("|  | h1 |  | h2 |\n| --- | --- | --- | --- |\n|  | a |  | b |\n|  | c |  | d |\n");
  });

  it("a column added to a table with only a header row stays a header cell (the table stays simple, no flatten)", () => {
    for (const [command, col, expected] of [
      ["addColumnBefore", 0, "|  | h1 | h2 |\n| --- | --- | --- |\n"],
      ["addColumnAfter", 1, "| h1 | h2 |  |\n| --- | --- | --- |\n"],
    ] as const) {
      const editor = base("| h1 | h2 |\n| --- | --- |\n");
      editor.commands.setTextSelection(inCell(editor, 0, col));
      expect(runTableCommand(editor, command)).toBe(true);
      expect(cellTypes(editor)).toEqual([["tableHeader", "tableHeader", "tableHeader"]]);
      expect(md(editor)).toBe(expected);
    }
    expect(hoisted.toast.info).not.toHaveBeenCalled();
  });

  it("an inserted column inherits the alignment of the column it was inserted from", () => {
    const editor = base("| h1 | h2 |\n| :-: | --: |\n| a | b |\n");
    editor.commands.setTextSelection(inCell(editor, 1, 0));
    runTableCommand(editor, "addColumnAfter");
    expect(columnAligns(editor, 1)).toEqual(["center", "center"]);
    editor.commands.setTextSelection(inCell(editor, 1, 2));
    runTableCommand(editor, "addColumnBefore");
    expect(columnAligns(editor, 2)).toEqual(["right", "right"]);
    expect(md(editor)).toBe("| h1 |  |  | h2 |\n| :-: | :-: | --: | --: |\n| a |  |  | b |\n");
  });

  it("an inserted row takes the alignment of each column", () => {
    const editor = base("| h1 | h2 |\n| :-- | --: |\n| a | b |\n");
    editor.commands.setTextSelection(inCell(editor, 1, 0));
    runTableCommand(editor, "addRowAfter");
    expect(tableAt(editor).node.child(2).content.content.map((cell) => cell.attrs.kbAlign)).toEqual(["left", "right"]);
  });

  it("delete row: never the header row, disabled for a table with only a header row", () => {
    const editor = base();
    editor.commands.setTextSelection(inCell(editor, 0, 1));
    expect(tableCommandAvailability(editor, "deleteRow")).toEqual({ enabled: false, reason: "headerRow" });
    expect(runTableCommand(editor, "deleteRow")).toBe(false);
    expect(md(editor)).toBe(TABLE);
    const headerOnly = base("| h1 | h2 |\n| --- | --- |\n");
    headerOnly.commands.setTextSelection(inCell(headerOnly, 0, 0));
    expect(canRunTableCommand(headerOnly, "deleteRow")).toBe(false);
    expect(runTableCommand(headerOnly, "deleteRow")).toBe(false);
    expect(rows(headerOnly)).toBe(1);
  });

  it("delete row of a cell selection that reaches the header row is refused", () => {
    const editor = base();
    editor.view.dispatch(editor.state.tr.setSelection(CellSelection.create(editor.state.doc, cellPos(editor, 2, 0), cellPos(editor, 0, 0))));
    expect(canRunTableCommand(editor, "deleteRow")).toBe(false);
    expect(runTableCommand(editor, "deleteRow")).toBe(false);
    expect(rows(editor)).toBe(3);
  });

  it("delete row of a body row removes it with an Undo notice", () => {
    const editor = base();
    editor.commands.setTextSelection(inCell(editor, 1, 0));
    expect(runTableCommand(editor, "deleteRow")).toBe(true);
    expect(md(editor)).toBe("| h1 | h2 |\n| --- | --- |\n| c | d |\n");
    expect(hoisted.toastFn).toHaveBeenCalledWith(deleted.row, expect.objectContaining({ action: expect.anything() }));
  });

  it("delete column, never the only column", () => {
    const editor = base();
    editor.commands.setTextSelection(inCell(editor, 1, 1));
    expect(runTableCommand(editor, "deleteColumn")).toBe(true);
    expect(md(editor)).toBe("| h1 |\n| --- |\n| a |\n| c |\n");
    editor.commands.setTextSelection(inCell(editor, 1, 0));
    expect(tableCommandAvailability(editor, "deleteColumn")).toEqual({ enabled: false, reason: "onlyColumn" });
    expect(runTableCommand(editor, "deleteColumn")).toBe(false);
    expect(cols(editor)).toBe(1);
  });

  it("delete table removes it in one undoable step and offers Undo", () => {
    const editor = base(`Intro\n\n${TABLE}`);
    editor.commands.setTextSelection(inCell(editor, 2, 1));
    expect(runTableCommand(editor, "deleteTable")).toBe(true);
    expect(topTypes(editor)).not.toContain("table");
    const [message, options] = hoisted.toastFn.mock.calls.at(-1) as [string, { action: { label: string; onClick: () => void } }];
    expect(message).toBe(deleted.table);
    expect(options.action.label).toBe(kbStrings.menus.blockMenu.undo);
    options.action.onClick();
    expect(md(editor)).toBe(`Intro\n\n${TABLE}`);
  });

  it("every command is refused outside a table and in a read-only editor, with the reason", () => {
    const outside = base("Intro\n");
    outside.commands.setTextSelection(2);
    const readOnly = base(TABLE, false);
    readOnly.commands.setTextSelection(inCell(readOnly, 1, 0));
    for (const command of TABLE_EDIT_COMMANDS) {
      expect(tableCommandAvailability(outside, command)).toEqual({ enabled: false, reason: "notInTable" });
      expect(runTableCommand(outside, command)).toBe(false);
      expect(tableCommandAvailability(readOnly, command)).toEqual({ enabled: false, reason: "readOnly" });
      expect(runTableCommand(readOnly, command)).toBe(false);
    }
    expect(md(readOnly)).toBe(TABLE);
  });
});

// ---- alignment (AC-04, BR-04) -----------------------------------------------------------------------------------------

describe("column alignment (AC-04, BR-04)", () => {
  it("writes the alignment on every cell of the column and reads it back from the header cell", () => {
    const editor = base();
    editor.commands.setTextSelection(inCell(editor, 2, 1));
    expect(getColumnAlign(editor)).toBe("none");
    expect(setColumnAlign(editor, "center")).toBe(true);
    expect(columnAligns(editor, 1)).toEqual(["center", "center", "center"]);
    expect(columnAligns(editor, 0)).toEqual([null, null, null]);
    expect(getColumnAlign(editor)).toBe("center");
    expect(setColumnAlign(editor, "none")).toBe(true);
    expect(columnAligns(editor, 1)).toEqual([null, null, null]);
  });

  it.each([
    ["left", ":--"],
    ["center", ":-:"],
    ["right", "--:"],
    ["none", "---"],
  ] as const)("%s is stored as %s in the delimiter row and round-trips", (align: ColumnAlign, delimiter) => {
    const editor = base();
    editor.commands.setTextSelection(inCell(editor, 1, 0));
    setColumnAlign(editor, "right");
    setColumnAlign(editor, align);
    const markdown = md(editor);
    expect(markdown).toBe(`| h1 | h2 |\n| ${delimiter} | --- |\n| a | b |\n| c | d |\n`);
    const reloaded = base(markdown);
    reloaded.commands.setTextSelection(inCell(reloaded, 2, 0));
    expect(getColumnAlign(reloaded)).toBe(align);
    expect(md(reloaded)).toBe(markdown);
  });

  it("the header cell is the stored source when the cells of a column disagree", () => {
    const cell = (type: string, text: string, kbAlign: string | null) => ({ type, attrs: { kbAlign }, content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
    const editor = base({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            { type: "tableRow", content: [cell("tableHeader", "h", "right")] },
            { type: "tableRow", content: [cell("tableCell", "a", "left")] },
          ],
        },
      ],
    });
    editor.commands.setTextSelection(inCell(editor, 1, 0));
    expect(getColumnAlign(editor)).toBe("right");
    expect(md(editor)).toBe("| h |\n| --: |\n| a |\n");
  });

  it("is one undo step and refused outside a table or in a read-only editor", () => {
    const editor = base();
    editor.commands.setTextSelection(inCell(editor, 1, 0));
    setColumnAlign(editor, "left");
    editor.commands.undo();
    expect(md(editor)).toBe(TABLE);
    const outside = base("Intro\n");
    expect(getColumnAlign(outside)).toBeNull();
    expect(setColumnAlign(outside, "left")).toBe(false);
    const readOnly = base(TABLE, false);
    readOnly.commands.setTextSelection(inCell(readOnly, 1, 0));
    expect(setColumnAlign(readOnly, "left")).toBe(false);
    expect(md(readOnly)).toBe(TABLE);
  });
});

// ---- keys (AC-05, BR-06, D-07) ----------------------------------------------------------------------------------------

describe.each(["base", "kb"] as const)("Tab and Shift+Tab in the %s preset (AC-05, D-07)", (preset) => {
  it("Tab moves to the next cell, across rows; Shift+Tab moves back; the table is unchanged", () => {
    const editor = make(preset);
    editor.commands.setTextSelection(inCell(editor, 0, 0));
    expect(press(editor, { key: "Tab", keyCode: 9 }).defaultPrevented).toBe(true);
    expect(caretCell(editor)).toEqual([0, 1]);
    press(editor, { key: "Tab", keyCode: 9 });
    expect(caretCell(editor)).toEqual([1, 0]);
    press(editor, { key: "Tab", keyCode: 9, shiftKey: true });
    expect(caretCell(editor)).toEqual([0, 1]);
    expect(md(editor)).toBe(TABLE);
  });

  it("Tab in the last cell of a row that is not empty adds a row and moves into its first cell", () => {
    const editor = make(preset, "| h1 | h2 |\n| :-: | --- |\n| a | b |\n");
    editor.commands.setTextSelection(inCell(editor, 1, 1));
    press(editor, { key: "Tab", keyCode: 9 });
    expect(rows(editor)).toBe(3);
    expect(caretCell(editor)).toEqual([2, 0]);
    expect(columnAligns(editor, 0)).toEqual(["center", "center", "center"]);
    expect(md(editor)).toBe("| h1 | h2 |\n| :-: | --- |\n| a | b |\n|  |  |\n");
  });

  it("Tab in the last cell of an empty row adds no row: it leaves the table (no run of empty rows)", () => {
    const editor = make(preset, "| h1 | h2 |\n| --- | --- |\n| a | b |\n");
    editor.commands.setTextSelection(inCell(editor, 1, 1));
    press(editor, { key: "Tab", keyCode: 9 });
    press(editor, { key: "Tab", keyCode: 9 });
    expect(caretCell(editor)).toEqual([2, 1]);
    press(editor, { key: "Tab", keyCode: 9 });
    expect(rows(editor)).toBe(3);
    expect(caretRightAfterTable(editor)).toBe(true);
  });

  it("a header row alone counts: Tab from the last header cell with text adds the first body row", () => {
    const editor = make(preset, "| h1 | h2 |\n| --- | --- |\n");
    editor.commands.setTextSelection(inCell(editor, 0, 1));
    press(editor, { key: "Tab", keyCode: 9 });
    expect(cellTypes(editor)).toEqual([
      ["tableHeader", "tableHeader"],
      ["tableCell", "tableCell"],
    ]);
    expect(caretCell(editor)).toEqual([1, 0]);
  });

  it("Shift+Tab in the first cell is left to the browser (focus moves on, nothing changes)", () => {
    const editor = make(preset);
    editor.commands.setTextSelection(inCell(editor, 0, 0));
    expect(press(editor, { key: "Tab", keyCode: 9, shiftKey: true }).defaultPrevented).toBe(false);
    expect(caretCell(editor)).toEqual([0, 0]);
    expect(md(editor)).toBe(TABLE);
  });
});

describe.each(["base", "kb"] as const)("leaving a table in the %s preset: never a keyboard trap (AC-05, BR-06)", (preset) => {
  const ONLY_TABLE = "| h1 | h2 |\n| --- | --- |\n| a | b |\n";

  it.each([
    ["Escape", { key: "Escape", keyCode: 27 }],
    ["Ctrl+Enter", { key: "Enter", keyCode: 13, ctrlKey: true }],
    ["ArrowDown in the last row", { key: "ArrowDown", keyCode: 40 }],
    ["Tab in the last cell of an empty row", { key: "Tab", keyCode: 9 }],
  ])("%s leaves a table with nothing after it into a new paragraph, where typing goes (the trap test)", (name, init) => {
    const content = name.startsWith("Tab") ? `${ONLY_TABLE}|  |  |\n` : ONLY_TABLE;
    const editor = make(preset, content);
    // The selection is set without the stock trailing paragraph, as a loaded document is before its first edit.
    const last = tableAt(editor).node.childCount - 1;
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, inCell(editor, last, name.startsWith("Tab") ? 1 : 0))).setMeta("skipTrailingNode", true));
    expect(topTypes(editor)).toEqual(["table"]);
    expect(press(editor, init).defaultPrevented).toBe(true);
    expect(topTypes(editor)).toEqual(["table", "paragraph"]);
    expect(caretRightAfterTable(editor)).toBe(true);
    typeThroughRules(editor, "x");
    expect(md(editor)).toBe(`${content}\nx\n`);
  });

  it("Esc and Ctrl+Enter leave from any cell, the header row included", () => {
    for (const init of [{ key: "Escape", keyCode: 27 }, { key: "Enter", keyCode: 13, ctrlKey: true }]) {
      const editor = make(preset);
      editor.commands.setTextSelection(inCell(editor, 0, 1));
      press(editor, init);
      expect(caretRightAfterTable(editor)).toBe(true);
      expect(md(editor)).toBe(TABLE);
    }
  });

  it("Ctrl+Enter never puts a line break in the cell", () => {
    const editor = make(preset);
    editor.commands.setTextSelection(inCell(editor, 1, 0));
    press(editor, { key: "Enter", keyCode: 13, ctrlKey: true });
    const types: string[] = [];
    tableAt(editor).node.descendants((node) => {
      types.push(node.type.name);
    });
    expect(types).not.toContain("hardBreak");
  });

  it("Esc with a heading after the table: an empty paragraph goes between them and the Markdown is unchanged", () => {
    const editor = make(preset, `${TABLE}\n## Next\n`);
    editor.commands.setTextSelection(inCell(editor, 1, 0));
    press(editor, { key: "Escape", keyCode: 27 });
    expect(caretRightAfterTable(editor)).toBe(true);
    expect(topTypes(editor).slice(0, 3)).toEqual(["table", "paragraph", "heading"]);
    expect(md(editor)).toBe(`${TABLE}\n## Next\n`);
  });

  it("ArrowDown in the last row with a heading after the table moves into the heading (nothing inserted)", () => {
    const editor = make(preset, `${TABLE}\n## Next\n`);
    editor.commands.setTextSelection(inCell(editor, 2, 1));
    press(editor, { key: "ArrowDown", keyCode: 40 });
    expect(editor.state.selection.$head.parent.type.name).toBe("heading");
    expect(topTypes(editor).slice(0, 2)).toEqual(["table", "heading"]);
  });

  it("ArrowDown above the last row stays in the table", () => {
    const editor = make(preset);
    editor.commands.setTextSelection(inCell(editor, 1, 0));
    press(editor, { key: "ArrowDown", keyCode: 40 });
    expect(caretCell(editor)).not.toBeNull();
  });

  it("an existing paragraph after the table is reused (no second one)", () => {
    const editor = make(preset, `${TABLE}\nAfter\n`);
    editor.commands.setTextSelection(inCell(editor, 1, 0));
    press(editor, { key: "Escape", keyCode: 27 });
    expect(caretRightAfterTable(editor)).toBe(true);
    expect(editor.state.selection.$head.parent.textContent).toBe("After");
    expect(md(editor)).toBe(`${TABLE}\nAfter\n`);
  });
});

describe("the table keys stand aside (IME, read-only, menus, other keys)", () => {
  const KEYS: Array<[string, KeyboardEventInit]> = [
    ["Tab", { key: "Tab", keyCode: 9 }],
    ["Escape", { key: "Escape", keyCode: 27 }],
    ["Ctrl+Enter", { key: "Enter", keyCode: 13, ctrlKey: true }],
    ["ArrowDown", { key: "ArrowDown", keyCode: 40 }],
  ];

  /** The table keys' own handler (the stock Table and HardBreak keymaps do not look at a composition). */
  const tableKeysHandler = (editor: Editor) => {
    const plugin = editor.state.plugins.find((candidate) => (candidate as unknown as { key: string }).key.startsWith("v2TableKeys$"));
    expect(plugin).toBeDefined();
    return (init: KeyboardEventInit) => plugin?.props.handleKeyDown?.call(plugin, editor.view, new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  };

  it.each(KEYS)("%s during an IME composition (isComposing, keyCode 229, a composing view) is refused and changes nothing", (_name, init) => {
    const editor = base();
    editor.commands.setTextSelection(inCell(editor, 2, 1));
    const handle = tableKeysHandler(editor);
    expect(handle({ ...init, isComposing: true })).toBe(false);
    expect(handle({ ...init, keyCode: 229 })).toBe(false);
    const view = editor.view as unknown as { input: { composing: boolean }; composing: boolean };
    view.input.composing = true;
    expect(view.composing).toBe(true);
    expect(handle(init)).toBe(false);
    view.input.composing = false;
    expect(caretCell(editor)).toEqual([2, 1]);
    expect(md(editor)).toBe(TABLE);
  });

  it.each(KEYS)("%s in a read-only editor is refused and changes nothing", (_name, init) => {
    const editor = base(TABLE, false);
    editor.commands.setTextSelection(inCell(editor, 2, 1));
    expect(tableKeysHandler(editor)(init)).toBe(false);
    press(editor, init);
    expect(caretCell(editor)).toEqual([2, 1]);
    expect(md(editor)).toBe(TABLE);
  });

  it("an Esc an open popup already took (Radix marks it handled at the document) does not leave the table", () => {
    const editor = base();
    editor.commands.setTextSelection(inCell(editor, 2, 1));
    const event = new KeyboardEvent("keydown", { key: "Escape", keyCode: 27, bubbles: true, cancelable: true });
    event.preventDefault();
    editor.view.dom.dispatchEvent(event);
    expect(caretCell(editor)).toEqual([2, 1]);
    expect(isTableEscape(editor.view, event)).toBe(false);
  });

  it("Esc with a text selection in a cell is left to the bubble menu", () => {
    const editor = base();
    editor.commands.setTextSelection({ from: inCell(editor, 2, 1, "start"), to: inCell(editor, 2, 1) });
    expect(isTableEscape(editor.view, new KeyboardEvent("keydown", { key: "Escape" }))).toBe(false);
  });

  it("a menu plugin registered after the editor's own (a picker) keeps Tab, Esc and ArrowDown while it is open", () => {
    const taken: string[] = [];
    const picker = Extension.create({
      name: "testCellPicker",
      addProseMirrorPlugins() {
        return [
          new Plugin({
            props: {
              handleKeyDown: (_view, event) => {
                taken.push(event.key);
                return true;
              },
            },
          }),
        ];
      },
    });
    const editor = make("base", TABLE, true, [picker]);
    editor.commands.setTextSelection(inCell(editor, 2, 1));
    for (const [, init] of KEYS) press(editor, init);
    expect(taken).toEqual(["Tab", "Escape", "Enter", "ArrowDown"]);
    expect(caretCell(editor)).toEqual([2, 1]);
  });

  it("Tab outside a table is not taken (the browser moves the focus)", () => {
    const editor = base("Intro\n");
    editor.commands.setTextSelection(2);
    expect(press(editor, { key: "Tab", keyCode: 9 }).defaultPrevented).toBe(false);
    expect(isTableEscape(editor.view, new KeyboardEvent("keydown", { key: "Escape" }))).toBe(false);
    press(editor, { key: "Escape", keyCode: 27 });
    expect(editor.state.selection.from).toBe(2);
    expect(md(editor)).toBe("Intro\n");
  });

  it("the kb preset's Enter in a cell is unchanged (refused by its guards, the caret stays)", () => {
    const editor = make("kb");
    editor.commands.setTextSelection(inCell(editor, 2, 1));
    press(editor, { key: "Enter", keyCode: 13 });
    expect(caretCell(editor)).toEqual([2, 1]);
    expect(md(editor)).toBe(TABLE);
  });

  it("the keys are registered once in both presets, with the menus", () => {
    expect(baseMenuExtensions().map((extension) => extension.name)).toContain("v2TableKeys");
    for (const preset of ["base", "kb"] as const) {
      expect(extensionsForPreset(preset, {}).filter((extension) => extension.name === "v2TableKeys")).toHaveLength(1);
    }
  });
});

describe("Esc in a table comes before the screen's Esc (Editor onEscape; AC-05)", () => {
  it("the first Esc leaves the table, the next one reaches onEscape", async () => {
    const onEscape = vi.fn();
    const { editor } = await mountEditor(TABLE, { mode: "uncontrolled", onEscape });
    act(() => {
      editor.commands.setTextSelection(inCell(editor as unknown as Editor, 1, 0));
    });
    expect(isTableEscape(editor.view, new KeyboardEvent("keydown", { key: "Escape" }))).toBe(true);
    act(() => {
      fireEvent.keyDown(editor.view.dom, { key: "Escape" });
    });
    expect(onEscape).not.toHaveBeenCalled();
    expect(caretRightAfterTable(editor as unknown as Editor)).toBe(true);
    expect(isTableEscape(editor.view, new KeyboardEvent("keydown", { key: "Escape" }))).toBe(false);
    act(() => {
      fireEvent.keyDown(editor.view.dom, { key: "Escape" });
    });
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it("a read-only table never takes Esc", async () => {
    const { editor } = await mountEditor(TABLE, { mode: "uncontrolled", onEscape: vi.fn(), readOnly: true });
    act(() => {
      editor.commands.setTextSelection(inCell(editor as unknown as Editor, 1, 0));
    });
    expect(isTableEscape(editor.view, new KeyboardEvent("keydown", { key: "Escape" }))).toBe(false);
  });
});

// ---- the size picker and the dock tools (ALY-137.3; AC-03, AC-04, D-03, D-05, NFR-02, NFR-03) -------------------------
// Mounted through the real v2 Editor (base preset), so the dock, the palette, the slash menu and the picker are wired as in
// the app. jsdom has no layout: placement and the 390 / 1852 px rendering are manual evidence.

type Mounted = Awaited<ReturnType<typeof mountEditor>>;
const mountUi = (value: string, props: Parameters<typeof mountEditor>[1] = {}): Promise<Mounted> => mountEditor(value, { preset: "base", ...props });

function placeUi(editor: Editor, make: (editor: Editor) => TextSelection | CellSelection) {
  act(() => {
    editor.view.focus();
    fireEvent.focus(editor.view.dom);
    editor.view.dispatch(editor.state.tr.setSelection(make(editor)));
  });
}
const caretInCell = (editor: Editor, row: number, col: number) => placeUi(editor, (e) => TextSelection.create(e.state.doc, inCell(e, row, col)));
const caretOnEmptyLine = (editor: Editor) => placeUi(editor, (e) => TextSelection.create(e.state.doc, 1));
const dock = () => screen.findByRole("toolbar", { name: t.toolbarLabel });
const dockNames = (bar: HTMLElement) => within(bar).queryAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent ?? "");
// `hidden: true`: a change made from the dock hides it until the typing debounce settles (useDockTick).
const dockButton = (bar: HTMLElement, name: string) => within(bar).getByRole("button", { name, hidden: true });
const pressUi = (element: HTMLElement) => {
  fireEvent.mouseDown(element);
  fireEvent.click(element);
};
const picker = () => screen.findByRole("dialog", { name: "Insert table" });
const queryPicker = () => screen.queryByRole("dialog", { name: "Insert table" });
const sizeCell = (dialog: HTMLElement, name: string) => within(dialog).getByRole("button", { name });
const keyOnFocus = (key: string) => {
  const target = document.activeElement as HTMLElement;
  fireEvent.keyDown(target, { key });
};

async function openPickerFromDock(editor: Editor): Promise<HTMLElement> {
  caretOnEmptyLine(editor);
  pressUi(dockButton(await dock(), t.insertItems.table));
  const dialog = await picker();
  await waitFor(() => expect(sizeCell(dialog, "3 x 3")).toHaveFocus());
  return dialog;
}

describe("the table size picker (AC-03, D-05, NFR-02)", () => {
  it("opens from the dock Insert > Table as a labelled 6 x 6 grid with 3 x 3 chosen and a polite R x C readout", async () => {
    const { editor } = await mountUi("");
    const dialog = await openPickerFromDock(editor);
    const grid = within(dialog).getByRole("grid", { name: "Table size (rows x columns)" });
    expect(within(grid).getAllByRole("row")).toHaveLength(6);
    expect(within(grid).getAllByRole("gridcell")).toHaveLength(36);
    expect(within(grid).getAllByRole("row").map((row) => within(row).getAllByRole("gridcell").length)).toEqual([6, 6, 6, 6, 6, 6]);
    expect(within(grid).getAllByRole("button").filter((b) => b.getAttribute("tabindex") === "0")).toEqual([sizeCell(dialog, "3 x 3")]);
    expect(grid).toHaveAccessibleDescription("Arrow keys change the size, Enter inserts the table, Esc cancels.");
    const readout = within(dialog).getByRole("status");
    expect(readout).toHaveAttribute("aria-live", "polite");
    expect(readout).toHaveTextContent(/^3 x 3$/);
    // Nothing is inserted until a size is chosen.
    expect(topTypes(editor)).toEqual(["paragraph"]);
  });

  it("arrows change the size within 1 to 6, the readout and the focus follow, and Enter inserts it with a header row", async () => {
    const { editor } = await mountUi("");
    const dialog = await openPickerFromDock(editor);
    const readout = within(dialog).getByRole("status");
    for (let i = 0; i < 4; i += 1) keyOnFocus("ArrowRight");
    expect(readout).toHaveTextContent(/^3 x 6$/);
    keyOnFocus("ArrowDown");
    expect(readout).toHaveTextContent(/^4 x 6$/);
    expect(sizeCell(dialog, "4 x 6")).toHaveFocus();
    expect(sizeCell(dialog, "4 x 6")).toHaveAttribute("tabindex", "0");
    expect(sizeCell(dialog, "3 x 3")).toHaveAttribute("tabindex", "-1");
    for (let i = 0; i < 5; i += 1) keyOnFocus("ArrowUp");
    expect(readout).toHaveTextContent(/^1 x 6$/);
    keyOnFocus("Home");
    expect(readout).toHaveTextContent(/^1 x 1$/);
    for (let i = 0; i < 3; i += 1) keyOnFocus("ArrowDown");
    keyOnFocus("End");
    expect(readout).toHaveTextContent(/^4 x 6$/);
    keyOnFocus("Enter");
    await waitFor(() => expect(queryPicker()).toBeNull());
    expect([rows(editor), cols(editor)]).toEqual([4, 6]);
    expect(cellTypes(editor)[0].every((type) => type === "tableHeader")).toBe(true);
    expect(md(editor)).toBe(`${"|  ".repeat(6)}|\n${"| --- ".repeat(6)}|\n${`${"|  ".repeat(6)}|\n`.repeat(3)}`);
    await waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
    expect(caretCell(editor)).toEqual([0, 0]);
  });

  it("Esc closes it without inserting and gives the focus back to the editor; the screen's onEscape never sees it", async () => {
    const onEscape = vi.fn();
    const { editor } = await mountUi("", { onEscape });
    await openPickerFromDock(editor);
    keyOnFocus("Escape");
    await waitFor(() => expect(queryPicker()).toBeNull());
    expect(document.activeElement).toBe(editor.view.dom);
    expect(onEscape).not.toHaveBeenCalled();
    expect(topTypes(editor)).toEqual(["paragraph"]);
  });

  it("the slash Table item opens it with 3 x 3 chosen: Enter at once inserts 3 x 3 (AC-03)", async () => {
    const { editor } = await mountUi("");
    caretOnEmptyLine(editor);
    act(() => typeThroughRules(editor, "/table"));
    expect(kbSlashKey.getState(editor.state)?.open).toBe(true);
    act(() => {
      press(editor, { key: "Enter", keyCode: 13 });
    });
    const dialog = await picker();
    expect(editor.state.doc.textContent).toBe("");
    await waitFor(() => expect(sizeCell(dialog, "3 x 3")).toHaveFocus());
    keyOnFocus("Enter");
    await waitFor(() => expect(queryPicker()).toBeNull());
    expect([rows(editor), cols(editor)]).toEqual([3, 3]);
    expect(cellTypes(editor)[0]).toEqual(["tableHeader", "tableHeader", "tableHeader"]);
    expect(topTypes(editor)).toEqual(["table", "paragraph"]);
  });

  it("the palette Table entry opens it; the pointer previews a size and a click inserts it", async () => {
    const { editor } = await mountUi("");
    caretOnEmptyLine(editor);
    act(() => {
      editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    const palette = screen.getByRole("dialog", { name: t.palette.label });
    const input = within(palette).getByRole("combobox");
    fireEvent.change(input, { target: { value: "table" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const dialog = await picker();
    fireEvent.mouseEnter(sizeCell(dialog, "2 x 4"));
    expect(within(dialog).getByRole("status")).toHaveTextContent(/^2 x 4$/);
    fireEvent.click(sizeCell(dialog, "2 x 4"));
    await waitFor(() => expect(queryPicker()).toBeNull());
    expect([rows(editor), cols(editor)]).toEqual([2, 4]);
  });

  it("Tab and an outside press close it without inserting; it closes when the editor becomes read-only", async () => {
    const { editor } = await mountUi("");
    await openPickerFromDock(editor);
    keyOnFocus("Tab");
    await waitFor(() => expect(queryPicker()).toBeNull());
    expect(document.activeElement).toBe(editor.view.dom);
    await openPickerFromDock(editor);
    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(queryPicker()).toBeNull());
    await openPickerFromDock(editor);
    act(() => editor.setEditable(false));
    await waitFor(() => expect(queryPicker()).toBeNull());
    expect(topTypes(editor)).toEqual(["paragraph"]);
  });

});

// Placement (correction round 1): the picker stays fully inside the VISIBLE area. On a phone the soft keyboard shrinks the
// visual viewport (and iOS scrolls it, offsetTop) and the accessory bar sits on the keyboard, so the layout viewport alone
// (innerHeight) would put the picker behind them. jsdom has no layout: the caret rectangle, the picker size and the
// viewport are stubbed. The picker is 280 x 300 here, 8 the margin.
describe("the table size picker stays inside the visible area (soft keyboard, accessory bar)", () => {
  type FakeViewport = EventTarget & { height: number; offsetTop: number; width: number; offsetLeft: number; scale: number };
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const stub = (key: string, value: unknown) => {
    if (!saved.has(key)) saved.set(key, Object.getOwnPropertyDescriptor(window, key));
    Object.defineProperty(window, key, { configurable: true, writable: true, value });
  };
  afterEach(() => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(window, key, descriptor);
      else Reflect.deleteProperty(window, key);
    }
    saved.clear();
    vi.restoreAllMocks();
  });

  function viewport(height: number, offsetTop = 0): FakeViewport {
    const fake = Object.assign(new EventTarget(), { height, offsetTop, width: 390, offsetLeft: 0, scale: 1 });
    stub("visualViewport", fake);
    return fake;
  }

  async function openAt(caret: { top: number; bottom: number; left: number }, setup?: (root: HTMLElement) => void): Promise<HTMLElement> {
    stub("innerHeight", 800);
    stub("innerWidth", 390);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(300);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(280);
    const { editor, container } = await mountUi("");
    setup?.(container.querySelector("[data-ay-editor]") as HTMLElement);
    vi.spyOn(editor.view, "coordsAtPos").mockReturnValue({ ...caret, right: caret.left });
    return openPickerFromDock(editor);
  }
  const placed = (dialog: HTMLElement) => [dialog.style.top, dialog.style.left];

  it("without a visualViewport it uses the window: below the caret when it fits, else above", async () => {
    stub("visualViewport", undefined);
    expect(placed(await openAt({ top: 100, bottom: 120, left: 20 }))).toEqual(["128px", "20px"]);
    cleanup();
    expect(placed(await openAt({ top: 760, bottom: 780, left: 300 }))).toEqual(["452px", "102px"]);
  });

  it("above the soft keyboard: flips above the caret when the visual viewport ends under it", async () => {
    viewport(400);
    // Below would end at 688, past the visible bottom (400): above the caret instead, 360 - 8 - 300.
    expect(placed(await openAt({ top: 360, bottom: 380, left: 20 }))).toEqual(["52px", "20px"]);
  });

  it("with a scrolled visual viewport (iOS, offsetTop) it stays between its top and bottom", async () => {
    viewport(400, 100);
    // Visible band 100..500: below (478..778) does not fit, above (142..442) does.
    expect(placed(await openAt({ top: 450, bottom: 470, left: 20 }))).toEqual(["142px", "20px"]);
    cleanup();
    viewport(400, 100);
    // Neither fits beside a caret at 200..220: clamped inside the band, its bottom 8 above the visible bottom.
    expect(placed(await openAt({ top: 200, bottom: 220, left: 20 }))).toEqual(["192px", "20px"]);
  });

  it("never sits behind a visible accessory bar: its top is the visible bottom", async () => {
    viewport(400);
    const dialog = await openAt({ top: 100, bottom: 120, left: 20 }, (root) => {
      const bar = document.createElement("div");
      bar.setAttribute("data-ay-editor-dock", "accessory");
      bar.getBoundingClientRect = () => new DOMRect(0, 348, 390, 52);
      root.appendChild(bar);
    });
    // Below (128..428) would cover the bar (348..400) and above has no room: clamped to end 8 above the bar.
    expect(placed(dialog)).toEqual(["40px", "20px"]);
  });

  it("re-places on visualViewport resize and scroll while open (the keyboard closing or the page scrolling)", async () => {
    const fake = viewport(400);
    const dialog = await openAt({ top: 360, bottom: 380, left: 20 });
    expect(placed(dialog)).toEqual(["52px", "20px"]);
    act(() => {
      fake.height = 800;
      fake.dispatchEvent(new Event("resize"));
    });
    expect(placed(dialog)).toEqual(["388px", "20px"]);
    act(() => {
      fake.height = 400;
      fake.offsetTop = 300;
      fake.dispatchEvent(new Event("scroll"));
    });
    // Visible band 300..700: below (388..688) fits.
    expect(placed(dialog)).toEqual(["388px", "20px"]);
    act(() => {
      fake.offsetTop = 0;
      fake.dispatchEvent(new Event("scroll"));
    });
    expect(placed(dialog)).toEqual(["52px", "20px"]);
  });
});

const TOOLS = [
  t.table.addRowBefore,
  t.table.addRowAfter,
  t.table.deleteRow,
  t.table.headerRow,
  t.table.addColumnBefore,
  t.table.addColumnAfter,
  t.table.deleteColumn,
  t.align.left,
  t.align.center,
  t.align.right,
  t.align.none,
  t.table.deleteTable,
];

describe("the table tools of the dock (AC-04, BR-03, D-03, NFR-02, NFR-03)", () => {
  it("offer the row, column, alignment and table tools as labelled buttons, in English", async () => {
    const { editor } = await mountUi(TABLE);
    caretInCell(editor, 1, 0);
    const bar = await dock();
    expect(bar).toHaveAttribute("data-ay-dock-context", "table");
    expect(within(bar).getByText("Table")).toBeInTheDocument();
    expect(dockNames(bar)).toEqual(TOOLS);
    expect(TOOLS).toEqual([
      "Insert row above",
      "Insert row below",
      "Delete row",
      "Header row",
      "Insert column left",
      "Insert column right",
      "Delete column",
      "Align column left",
      "Align column center",
      "Align column right",
      "No column alignment",
      "Delete table",
    ]);
    // Delete block is not offered for a table: Delete table does the same, with its own Undo notice.
    expect(dockNames(bar)).not.toContain(t.deleteBlock);
  });

  it("the Header row control is shown on and disabled with its explanation, and the keyboard reaches it (D-03, BR-03)", async () => {
    const { editor } = await mountUi(TABLE);
    caretInCell(editor, 1, 0);
    const bar = await dock();
    const header = dockButton(bar, "Header row");
    expect(header).toHaveAttribute("aria-pressed", "true");
    expect(header).toHaveAttribute("aria-disabled", "true");
    expect(header).toHaveAccessibleDescription("Markdown tables always have a header row");
    pressUi(header);
    expect(md(editor)).toBe(TABLE);
    act(() => dockButton(bar, t.table.deleteRow).focus());
    fireEvent.keyDown(bar, { key: "ArrowRight" });
    expect(document.activeElement).toBe(header);
    fireEvent.keyDown(bar, { key: "ArrowRight" });
    expect(document.activeElement).toBe(dockButton(bar, t.table.addColumnBefore));
  });

  it("in the header row, Delete row and Insert row above are disabled with their reasons and do nothing (BR-03)", async () => {
    const { editor } = await mountUi(TABLE);
    caretInCell(editor, 0, 1);
    const bar = await dock();
    const deleteRow = dockButton(bar, t.table.deleteRow);
    expect(deleteRow).toHaveAttribute("aria-disabled", "true");
    expect(deleteRow).toHaveAccessibleDescription("The header row cannot be deleted");
    const above = dockButton(bar, t.table.addRowBefore);
    expect(above).toHaveAttribute("aria-disabled", "true");
    expect(above).toHaveAccessibleDescription("No row can go above the header row");
    pressUi(deleteRow);
    pressUi(above);
    expect(md(editor)).toBe(TABLE);
    expect(dockButton(bar, t.table.addRowAfter)).not.toHaveAttribute("aria-disabled");
  });

  it("Delete row is disabled in a table with only a header row, Delete column in a table with one column", async () => {
    const headerOnly = await mountUi("| h1 | h2 |\n| --- | --- |\n");
    caretInCell(headerOnly.editor, 0, 1);
    expect(dockButton(await dock(), t.table.deleteRow)).toHaveAttribute("aria-disabled", "true");
    cleanup();
    const oneColumn = await mountUi("| h |\n| --- |\n| a |\n");
    caretInCell(oneColumn.editor, 1, 0);
    const column = dockButton(await dock(), t.table.deleteColumn);
    expect(column).toHaveAttribute("aria-disabled", "true");
    expect(column).toHaveAccessibleDescription("A table keeps at least one column");
  });

  it("alignment buttons show the column's alignment with aria-pressed and write the delimiter row", async () => {
    const { editor } = await mountUi("| h1 | h2 |\n| --- | --: |\n| a | b |\n");
    caretInCell(editor, 1, 1);
    const bar = await dock();
    const pressed = () => [t.align.left, t.align.center, t.align.right, t.align.none].map((name) => dockButton(bar, name).getAttribute("aria-pressed"));
    expect(pressed()).toEqual(["false", "false", "true", "false"]);
    pressUi(dockButton(bar, t.align.center));
    expect(md(editor)).toBe("| h1 | h2 |\n| --- | :-: |\n| a | b |\n");
    await waitFor(() => expect(pressed()).toEqual(["false", "true", "false", "false"]));
    pressUi(dockButton(bar, t.align.none));
    expect(md(editor)).toBe("| h1 | h2 |\n| --- | --- |\n| a | b |\n");
    await waitFor(() => expect(pressed()).toEqual(["false", "false", "false", "true"]));
    pressUi(dockButton(bar, t.align.left));
    expect(md(editor)).toBe("| h1 | h2 |\n| --- | :-- |\n| a | b |\n");
  });

  it("insert and delete rows and columns from the dock; Delete table removes it with an Undo notice", async () => {
    const { editor } = await mountUi(TABLE);
    caretInCell(editor, 1, 0);
    pressUi(dockButton(await dock(), t.table.addRowBefore));
    expect(md(editor)).toBe("| h1 | h2 |\n| --- | --- |\n|  |  |\n| a | b |\n| c | d |\n");
    pressUi(dockButton(await dock(), t.table.addRowAfter));
    expect(md(editor)).toBe("| h1 | h2 |\n| --- | --- |\n|  |  |\n| a | b |\n|  |  |\n| c | d |\n");
    pressUi(dockButton(await dock(), t.table.deleteRow));
    expect(md(editor)).toBe("| h1 | h2 |\n| --- | --- |\n|  |  |\n|  |  |\n| c | d |\n");
    caretInCell(editor, 3, 0);
    pressUi(dockButton(await dock(), t.table.addColumnAfter));
    expect(cols(editor)).toBe(3);
    pressUi(dockButton(await dock(), t.table.addColumnBefore));
    expect(cols(editor)).toBe(4);
    // The caret stayed in the "c" cell: its column (h1) goes.
    pressUi(dockButton(await dock(), t.table.deleteColumn));
    expect(md(editor)).toBe("|  |  | h2 |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |\n|  |  | d |\n");
    caretInCell(editor, 3, 0);
    pressUi(dockButton(await dock(), t.table.deleteTable));
    expect(topTypes(editor)).not.toContain("table");
    expect(hoisted.toastFn).toHaveBeenLastCalledWith(deleted.table, expect.objectContaining({ action: expect.anything() }));
  });

  it("the phone accessory bar offers the same table tools, touch sized (AC-04, AC-06)", async () => {
    const { editor } = await mountUi(TABLE, { menus: (e) => <EditorDock editor={e} variant="accessory" /> });
    caretInCell(editor, 1, 0);
    const bar = await dock();
    expect(bar).toHaveAttribute("data-ay-editor-dock", "accessory");
    expect(dockNames(bar)).toEqual(TOOLS);
    for (const control of within(bar).getAllByRole("button")) expect(control.className).toMatch(/\bh-ay-dock-item-mobile\b/);
    pressUi(dockButton(bar, t.table.addRowAfter));
    expect(rows(editor)).toBe(4);
  });
});
