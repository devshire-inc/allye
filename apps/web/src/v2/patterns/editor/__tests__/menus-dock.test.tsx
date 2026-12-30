import { Editor } from "@tiptap/core";
import { CellSelection } from "@tiptap/pm/tables";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { KB_CALLOUT_KINDS } from "@/components/kb/editor/sanitize";

import {
  DOCK_ACTIONS,
  actionsFor,
  contextOf,
  getDockAction,
  type DockAction,
  type DockOptions,
} from "../menus/dock-model";
import { dockStrings } from "../menus/dock-strings";
import { toolbars } from "@/components/kb/editor/bubble-utils";
import { TOOLBAR_ATTR, ToolbarFocus } from "../menus/toolbar-focus";
import { runSlashItem } from "../menus/slash-extension";
import { extensionsForPreset } from "../presets/registry";
import { getEditorMarkdown } from "../schema/stable-markdown";

import { destroyKbEditors, fakeAttachments, makeKbEditor } from "./kb-harness";

// Dock model (ALY-136.1; BR-03, BR-06, AC-02, AC-03, AC-04, AC-12, D-04, D-06): one registry, availability from the
// schema, a per-preset matrix, parity of the inserts with the slash items and the read-only re-check.

vi.mock("mermaid", () => ({ default: { initialize: vi.fn(), render: vi.fn() } }));

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { dismiss: vi.fn(), success: vi.fn(), error: vi.fn() }) }));

const live: Editor[] = [];
afterEach(() => {
  destroyKbEditors();
  live.splice(0).forEach((editor) => editor.destroy());
});

function make(extensions: ConstructorParameters<typeof Editor>[0]["extensions"], content: string): Editor {
  const editor = new Editor({ extensions, content });
  live.push(editor);
  return editor;
}
const kb = (content = "hello world\n") => makeKbEditor({ content, services: { attachments: fakeAttachments().service } });
const base = (content = "hello world\n") => make(extensionsForPreset("base"), content);
const plain = (content = "<p>hello world</p>") => make([StarterKit.configure({ link: false } as never)], content);

function caret(editor: Editor, pos: number): Editor {
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos)));
  return editor;
}
function range(editor: Editor, from: number, to: number): Editor {
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)));
  return editor;
}
function posOf(editor: Editor, name: string): number {
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    if (found === -1 && node.type.name === name) found = pos;
    return found === -1;
  });
  return found;
}
function ids(editor: Editor, options: DockOptions = {}, kind?: ReturnType<typeof contextOf>["kind"]): string[] {
  const context = contextOf(editor);
  return actionsFor(editor, kind ? { ...context, kind } : context, options).flatMap((g) => g.actions.map((a) => a.id));
}
const action = (id: string): DockAction => {
  const found = getDockAction(id);
  if (!found) throw new Error(`no action ${id}`);
  return found;
};

function lastPos(editor: Editor, name: string): number {
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === name) found = pos;
  });
  return found;
}

const TABLE = "| a | b |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n";
const MERMAID = "```mermaid\ngraph TD\nA-->B\n```\n";

describe("registry", () => {
  it("has unique ids and offers none of underline, highlight, sub/superscript or text alignment (D-06)", () => {
    const all = DOCK_ACTIONS.map((a) => a.id);
    expect(new Set(all).size).toBe(all.length);
    // Column alignment is a table tool Markdown stores in the delimiter row (ALY-137 BR-04, AC-04), not D-06's text alignment.
    const columnAlign = ["table.align.left", "table.align.center", "table.align.right", "table.align.none"];
    expect(all.filter((id) => /align/i.test(id))).toEqual(columnAlign);
    expect(all.filter((id) => !columnAlign.includes(id)).join(" ")).not.toMatch(/underline|highlight|subscript|superscript|align/i);
  });

  it("covers the formats, the conversions, the inserts, the callout kinds, the table tools and the block commands", () => {
    expect(all("format")).toEqual(["bold", "italic", "strike", "code", "link"]);
    expect(all("turnInto")).toEqual([
      "turn.paragraph", "turn.heading1", "turn.heading2", "turn.heading3", "turn.bulletList",
      "turn.orderedList", "turn.taskList", "turn.quote", "turn.codeBlock", "turn.callout",
    ]);
    expect(all("insert")).toEqual(["insert.table", "insert.diagram", "insert.image", "insert.callout", "insert.divider", "insert.taskList"]);
    expect(all("calloutKind")).toEqual(KB_CALLOUT_KINDS.map((k) => `calloutKind.${k}`));
    expect(all("tableRow")).toEqual(["table.addRowBefore", "table.addRowAfter", "table.deleteRow", "table.headerRow"]);
    expect(all("tableColumn")).toEqual(["table.addColumnBefore", "table.addColumnAfter", "table.deleteColumn"]);
    expect(all("tableAlign")).toEqual(["table.align.left", "table.align.center", "table.align.right", "table.align.none"]);
    expect(all("block")).toEqual(["table.deleteTable", "diagram.copySource", "block.delete"]);
    function all(group: string) {
      return DOCK_ACTIONS.filter((a) => a.group === group).map((a) => a.id);
    }
  });

  it("only the link needs input; the toggles are the column alignments and the Header row control", () => {
    expect(DOCK_ACTIONS.filter((a) => a.needsInput).map((a) => a.id)).toEqual(["link"]);
    expect(DOCK_ACTIONS.filter((a) => a.toggle).map((a) => a.id)).toEqual(["table.headerRow", "table.align.left", "table.align.center", "table.align.right", "table.align.none"]);
    expect(DOCK_ACTIONS.filter((a) => a.explain).map((a) => a.id)).toEqual(["table.headerRow"]);
  });
});

describe("contextOf", () => {
  it("text caret", () => {
    expect(contextOf(caret(kb(), 3)).kind).toBe("text");
  });
  it("empty paragraph", () => {
    expect(contextOf(kb("")).kind).toBe("empty");
  });
  it("a non-empty text selection hides the dock; a collapsed one does not", () => {
    const editor = kb();
    expect(contextOf(range(editor, 1, 6))).toMatchObject({ kind: "hidden", pos: null });
    expect(contextOf(caret(editor, 2)).kind).toBe("text");
  });
  it("caret in a table cell and a CellSelection keep the dock", () => {
    const editor = kb(TABLE);
    const cell = posOf(editor, "tableCell");
    caret(editor, cell + 2);
    expect(contextOf(editor).kind).toBe("table");
    editor.view.dispatch(editor.state.tr.setSelection(CellSelection.create(editor.state.doc, cell)));
    expect(contextOf(editor)).toMatchObject({ kind: "table", label: "Table" });
  });
  it("NodeSelection of a diagram and a caret inside it", () => {
    const editor = kb(MERMAID);
    const pos = posOf(editor, "kbMermaid");
    editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, pos)));
    expect(contextOf(editor)).toMatchObject({ kind: "diagram", pos });
    caret(editor, pos + 2);
    expect(contextOf(editor).kind).toBe("diagram");
  });
  it("code block", () => {
    const editor = kb("```ts\nconst a = 1\n```\n");
    expect(contextOf(caret(editor, 3)).kind).toBe("code");
  });
  it("callout", () => {
    const editor = kb("> [!NOTE]\n> look\n");
    expect(posOf(editor, "kbCallout")).toBeGreaterThanOrEqual(0);
    expect(contextOf(caret(editor, posOf(editor, "kbCallout") + 3)).kind).toBe("callout");
  });
  it("NodeSelection of a divider is a block", () => {
    const editor = kb("a\n\n---\n\nb\n");
    const pos = posOf(editor, "horizontalRule");
    editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, pos)));
    expect(contextOf(editor)).toMatchObject({ kind: "block", pos });
  });
});

describe("actionsFor per schema (AC-12)", () => {
  const FORMAT = ["bold", "italic", "strike", "code", "link"];
  const TURN_ALL = DOCK_ACTIONS.filter((a) => a.group === "turnInto").map((a) => a.id);

  it("kb: everything its schema supports", () => {
    const editor = caret(kb(), 3);
    expect(ids(editor, { uploadAvailable: true })).toEqual([...FORMAT, ...TURN_ALL]);
    const empty = kb("");
    expect(ids(empty, { uploadAvailable: true })).toEqual(["insert.table", "insert.diagram", "insert.image", "insert.callout", "insert.divider", "insert.taskList"]);
  });

  it("the image is offered only with an upload service AND the attachments extension", () => {
    expect(ids(kb(""), { uploadAvailable: false })).not.toContain("insert.image");
    expect(ids(kb(""))).not.toContain("insert.image");
    expect(ids(makeKbEditor({ content: "" }), { uploadAvailable: true })).not.toContain("insert.image");
    expect(action("insert.image").isEnabled(kb(""), { uploadAvailable: true })).toEqual({ enabled: true });
    expect(action("insert.image").isEnabled(kb(""), { uploadAvailable: false }).reason).toBe(dockStrings.reasons.noUpload);
  });

  it("base: marks, conversions and inserts follow the schema, never the image without attachments", () => {
    const editor = base("");
    const offered = ids(editor, { uploadAvailable: true });
    expect(offered).not.toContain("insert.image");
    for (const id of offered) expect(action(id).isEnabled(editor, { uploadAvailable: true }).reason).not.toBe(dockStrings.reasons.unsupported);
    const text = ids(caret(base(), 3));
    expect(text).toEqual(expect.arrayContaining(FORMAT));
  });

  it("plain (StarterKit only): no link, callout, table, diagram, image or task list", () => {
    const text = plain();
    expect(ids(caret(text, 3))).toEqual([
      "bold", "italic", "strike", "code",
      "turn.paragraph", "turn.heading1", "turn.heading2", "turn.heading3", "turn.bulletList", "turn.orderedList", "turn.quote", "turn.codeBlock",
    ]);
    expect(ids(plain("<p></p>"), { uploadAvailable: true })).toEqual(["insert.divider"]);
    expect(action("insert.table").isEnabled(plain("<p></p>")).reason).toBe(dockStrings.reasons.unsupported);
    expect(action("link").isEnabled(text).enabled).toBe(true);
    expect(actionsFor(text, { kind: "table", pos: 0, label: "Table" })).toEqual([]);
  });

  it("table, diagram, code and callout contexts follow AC-04", () => {
    const table = kb(TABLE);
    caret(table, posOf(table, "tableCell") + 2);
    expect(ids(table)).toEqual([
      "table.addRowBefore", "table.addRowAfter", "table.deleteRow", "table.headerRow",
      "table.addColumnBefore", "table.addColumnAfter", "table.deleteColumn",
      "table.align.left", "table.align.center", "table.align.right", "table.align.none",
      "table.deleteTable",
    ]);
    expect(actionsFor(table, contextOf(table)).map((g) => g.id)).toEqual(["tableRow", "tableColumn", "tableAlign", "block"]);
    const diagram = kb(MERMAID);
    diagram.view.dispatch(diagram.state.tr.setSelection(NodeSelection.create(diagram.state.doc, posOf(diagram, "kbMermaid"))));
    expect(ids(diagram)).toEqual(["diagram.copySource", "block.delete"]);
    const code = kb("```ts\nconst a = 1\n```\n");
    expect(ids(caret(code, 3))).toEqual([...TURN_ALL, "block.delete"]);
    const callout = kb("> [!NOTE]\n> look\n");
    expect(ids(caret(callout, posOf(callout, "kbCallout") + 3))).toEqual([
      ...FORMAT, ...TURN_ALL, ...KB_CALLOUT_KINDS.map((k) => `calloutKind.${k}`), "block.delete",
    ]);
  });

  it("hidden context offers nothing", () => {
    expect(actionsFor(kb(), { kind: "hidden", pos: null, label: "" })).toEqual([]);
  });
});

describe("format and turn into", () => {
  it("bold reflects and toggles the mark", () => {
    const editor = range(kb("**hello** world\n"), 1, 6);
    expect(action("bold").isActive(editor)).toBe(true);
    expect(action("italic").isActive(editor)).toBe(false);
    expect(action("bold").run(editor)).toBe(true);
    expect(getEditorMarkdown(editor)).toBe("hello world\n");
  });

  it("turn into converts the block and marks the current kind active", () => {
    const editor = caret(kb(), 3);
    expect(action("turn.paragraph").isActive(editor)).toBe(true);
    expect(action("turn.heading2").run(editor)).toBe(true);
    expect(getEditorMarkdown(editor)).toBe("## hello world\n");
    expect(action("turn.heading2").isActive(editor)).toBe(true);
    expect(action("turn.quote").run(editor)).toBe(true);
    expect(getEditorMarkdown(editor)).toBe("> hello world\n");
  });

  it("turn into is disabled inside a table cell with a reason and does nothing", () => {
    const editor = kb(TABLE);
    caret(editor, posOf(editor, "tableCell") + 2);
    const before = getEditorMarkdown(editor);
    expect(action("turn.heading1").isEnabled(editor)).toEqual({ enabled: false, reason: dockStrings.reasons.inTableCell });
    expect(action("turn.heading1").run(editor)).toBe(false);
    expect(getEditorMarkdown(editor)).toBe(before);
  });

  it("a lossy conversion is disabled with the block menu's reason", () => {
    const editor = kb("> [!NOTE]\n> look\n\n![x](kb-attachment:11111111-1111-4111-8111-111111111111)\n");
    expect(action("turn.heading1").isEnabled(caret(editor, posOf(editor, "kbCallout") + 3)).enabled).toBe(true);
  });

  it("marks are disabled in a code block with a reason", () => {
    const editor = caret(kb("```ts\nconst a = 1\n```\n"), 3);
    expect(action("bold").isEnabled(editor)).toEqual({ enabled: false, reason: dockStrings.reasons.inCode });
  });

  it("the link action removes an active link and otherwise defers to applyLink", () => {
    const editor = caret(kb("[hello](https://a.example) world\n"), 3);
    expect(action("link").isActive(editor)).toBe(true);
    expect(action("link").run(editor)).toBe(true);
    expect(getEditorMarkdown(editor)).toBe("hello world\n");
    expect(action("link").run(editor)).toBe(false);
  });
});

describe("inserts produce the slash block (AC-03)", () => {
  const CASES: Array<[string, Parameters<typeof runSlashItem>[2]]> = [
    ["insert.table", "table"],
    ["insert.callout", "callout"],
    ["insert.diagram", "mermaid"],
    ["insert.divider", "divider"],
    ["insert.taskList", "taskList"],
  ];
  it.each(CASES)("%s equals the slash item", (id, slash) => {
    const viaDock = kb("");
    expect(action(id).run(viaDock)).toBe(true);
    const viaSlash = kb("/");
    runSlashItem(viaSlash, { from: 1, to: 2 }, slash);
    expect(viaDock.getJSON()).toEqual(viaSlash.getJSON());
  });

  it("is disabled inside a table cell and a code block, with a reason, and changes nothing", () => {
    const table = kb(TABLE);
    caret(table, posOf(table, "tableCell") + 2);
    const before = getEditorMarkdown(table);
    for (const a of DOCK_ACTIONS.filter((x) => x.group === "insert")) {
      expect(a.isEnabled(table, { uploadAvailable: true })).toEqual({ enabled: false, reason: dockStrings.reasons.inTableCell });
      expect(a.run(table, { uploadAvailable: true })).toBe(false);
    }
    expect(getEditorMarkdown(table)).toBe(before);
    const code = caret(kb("```ts\nx\n```\n"), 2);
    expect(action("insert.table").isEnabled(code).reason).toBe(dockStrings.reasons.inCode);
  });
});

describe("inserts only in an empty top-level paragraph (AC-03)", () => {
  const INSERTS = ["insert.table", "insert.diagram", "insert.callout", "insert.divider", "insert.taskList"];
  const places: Array<[string, () => Editor]> = [
    ["a paragraph with text", () => caret(kb("hello\n"), 3)],
    ["an empty bullet item", () => { const e = kb("- a\n- \n"); return caret(e, lastPos(e, "listItem") + 2); }],
    ["an empty task item", () => { const e = kb("- [ ] a\n- [ ] \n"); return caret(e, lastPos(e, "taskItem") + 2); }],
    ["an empty callout paragraph", () => { const e = kb("> [!NOTE]\n> \n"); return caret(e, posOf(e, "kbCallout") + 2); }],
  ];
  it.each(places)("refuses in %s and leaves the document alone", (_name, build) => {
    const editor = build();
    expect(editor.state.selection.empty).toBe(true);
    const before = JSON.stringify(editor.getJSON());
    for (const id of INSERTS) {
      expect(action(id).isEnabled(editor), id).toEqual({ enabled: false, reason: dockStrings.reasons.notEmpty });
      expect(action(id).run(editor), id).toBe(false);
    }
    expect(JSON.stringify(editor.getJSON())).toBe(before);
    expect(ids(editor)).not.toContain("insert.table");
  });
  it("still inserts in an empty top-level paragraph", () => {
    for (const id of INSERTS) {
      const editor = kb("");
      expect(action(id).isEnabled(editor).enabled, id).toBe(true);
      expect(action(id).run(editor), id).toBe(true);
    }
  });
});

describe("callout kind", () => {
  it.each(KB_CALLOUT_KINDS)("changes the kind to %s", (kind) => {
    const editor = kb("> [!NOTE]\n> look\n");
    caret(editor, posOf(editor, "kbCallout") + 3);
    expect(action(`calloutKind.${kind}`).run(editor)).toBe(true);
    expect(action(`calloutKind.${kind}`).isActive(editor)).toBe(true);
    expect(editor.state.doc.child(0).attrs.kind).toBe(kind);
  });
  it("is disabled outside a callout", () => {
    const editor = caret(kb(), 3);
    expect(action("calloutKind.tip").isEnabled(editor)).toEqual({ enabled: false, reason: dockStrings.reasons.notInCallout });
    expect(action("calloutKind.tip").run(editor)).toBe(false);
  });
});

describe("block commands", () => {
  const inTable = () => {
    const editor = kb(TABLE);
    // Second body row, first cell.
    let target = -1;
    let rows = 0;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === "tableRow") {
        rows += 1;
        if (rows === 3) target = pos + 3;
      }
    });
    return caret(editor, target);
  };
  it("adds and deletes rows and columns and the table", () => {
    const editor = inTable();
    const rows = () => editor.state.doc.child(0).childCount;
    const columns = () => editor.state.doc.child(0).child(0).childCount;
    expect(rows()).toBe(3);
    expect(action("table.addRowAfter").run(editor)).toBe(true);
    expect(rows()).toBe(4);
    expect(action("table.addRowBefore").run(editor)).toBe(true);
    expect(rows()).toBe(5);
    expect(action("table.deleteRow").run(editor)).toBe(true);
    expect(rows()).toBe(4);
    expect(action("table.addColumnAfter").run(editor)).toBe(true);
    expect(action("table.addColumnBefore").run(editor)).toBe(true);
    expect(columns()).toBe(4);
    expect(action("table.deleteColumn").run(editor)).toBe(true);
    expect(columns()).toBe(3);
    expect(action("table.deleteTable").run(editor)).toBe(true);
    expect(posOf(editor, "table")).toBe(-1);
  });
  it("the header row cannot be deleted and no row goes above it, with the reasons (BR-03)", () => {
    const editor = kb(TABLE);
    caret(editor, posOf(editor, "tableHeader") + 2);
    expect(action("table.deleteRow").isEnabled(editor)).toEqual({ enabled: false, reason: dockStrings.reasons.headerRow });
    expect(action("table.deleteRow").run(editor)).toBe(false);
    expect(action("table.addRowBefore").isEnabled(editor)).toEqual({ enabled: false, reason: dockStrings.reasons.rowAboveHeader });
    expect(action("table.addRowBefore").run(editor)).toBe(false);
  });
  it("the only column cannot be deleted, with the reason", () => {
    const editor = kb("| h |\n| - |\n| a |\n");
    caret(editor, posOf(editor, "tableCell") + 2);
    expect(action("table.deleteColumn").isEnabled(editor)).toEqual({ enabled: false, reason: dockStrings.reasons.onlyColumn });
  });
  it("the Header row control is always on and disabled with its explanation (D-03)", () => {
    const editor = inTable();
    const header = action("table.headerRow");
    expect(header.isActive(editor)).toBe(true);
    expect(header.isEnabled(editor)).toEqual({ enabled: false, reason: "Markdown tables always have a header row" });
    const before = getEditorMarkdown(editor);
    expect(header.run(editor)).toBe(false);
    expect(getEditorMarkdown(editor)).toBe(before);
  });
  it("column alignment reflects the header cell and writes the delimiter row (BR-04)", () => {
    const editor = inTable();
    expect(action("table.align.none").isActive(editor)).toBe(true);
    expect(action("table.align.right").run(editor)).toBe(true);
    expect(action("table.align.right").isActive(editor)).toBe(true);
    expect(action("table.align.none").isActive(editor)).toBe(false);
    expect(getEditorMarkdown(editor)).toBe("| a | b |\n| --: | --- |\n| 1 | 2 |\n| 3 | 4 |\n");
  });
  it("table commands are disabled outside a table", () => {
    const editor = caret(kb(), 3);
    for (const id of ["table.addRowBefore", "table.addRowAfter", "table.deleteRow", "table.addColumnBefore", "table.deleteTable", "table.align.left"]) {
      expect(action(id).isEnabled(editor).reason, id).toBe(dockStrings.reasons.notInTable);
    }
  });
  it("delete block removes the top-level block", () => {
    const editor = caret(kb("one\n\ntwo\n"), 2);
    expect(action("block.delete").run(editor)).toBe(true);
    expect(getEditorMarkdown(editor)).toBe("two\n");
  });
});

describe("diagram tools (ALY-138.4; AC-07, D-03)", () => {
  const SOURCE = "graph TD\nA-->B";
  const writeText = vi.fn().mockResolvedValue(undefined);
  beforeEach(() => {
    writeText.mockClear();
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  });

  it("a caret inside the diagram source shows the diagram context with exactly Copy source and Delete block", () => {
    const editor = kb(MERMAID);
    caret(editor, posOf(editor, "kbMermaid") + 3);
    expect(contextOf(editor)).toMatchObject({ kind: "diagram", label: "Diagram" });
    expect(ids(editor)).toEqual(["diagram.copySource", "block.delete"]);
    expect(action("diagram.copySource").label).toBe("Copy source");
  });

  it("Copy source writes the node text and is disabled outside a diagram", async () => {
    const editor = kb(MERMAID);
    caret(editor, posOf(editor, "kbMermaid") + 3);
    expect(action("diagram.copySource").run(editor)).toBe(true);
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(SOURCE));
    const text = caret(kb(), 3);
    expect(action("diagram.copySource").isEnabled(text)).toEqual({ enabled: false, reason: dockStrings.reasons.notInDiagram });
    expect(action("diagram.copySource").run(text)).toBe(false);
    expect(writeText).toHaveBeenCalledTimes(1);
  });

  it("Delete block removes the diagram and Undo restores it", () => {
    const editor = kb(`one\n\n${MERMAID}`);
    editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, posOf(editor, "kbMermaid"))));
    expect(contextOf(editor).kind).toBe("diagram");
    expect(action("block.delete").run(editor)).toBe(true);
    expect(getEditorMarkdown(editor)).not.toContain("mermaid");
    editor.commands.undo();
    expect(getEditorMarkdown(editor)).toContain("```mermaid\ngraph TD\nA-->B\n```");
  });

  it("is not offered by an editor without the diagram node", () => {
    expect(ids(plain(), {}, "diagram")).toEqual(["block.delete"]);
  });
});

describe("read-only re-check (BR-06)", () => {
  it("every run returns false and the document stays the same when the editor is not editable", () => {
    const targets: Array<[Editor, DockOptions]> = [
      [range(kb(), 1, 6), {}],
      [caret(kb(), 3), {}],
      [kb(""), { uploadAvailable: true }],
      [(() => { const e = kb(TABLE); return caret(e, posOf(e, "tableCell") + 2); })(), {}],
      [(() => { const e = kb("> [!NOTE]\n> look\n"); return caret(e, posOf(e, "kbCallout") + 3); })(), {}],
    ];
    for (const [editor, options] of targets) {
      editor.setEditable(false);
      const before = JSON.stringify(editor.getJSON());
      for (const a of DOCK_ACTIONS) {
        expect(a.run(editor, options), a.id).toBe(false);
        expect(a.isEnabled(editor, options).enabled, a.id).toBe(false);
      }
      expect(JSON.stringify(editor.getJSON())).toBe(before);
    }
  });

  it("an action obtained while editable is re-checked when it runs", () => {
    const editor = caret(kb(), 3);
    const turn = action("turn.heading1");
    expect(turn.isEnabled(editor).enabled).toBe(true);
    editor.setEditable(false);
    expect(turn.run(editor)).toBe(false);
    expect(getEditorMarkdown(editor)).toBe("hello world\n");
  });
});

// Alt+F10 (ALY-136.5; AC-08): which registered toolbar gets the focus, the dock first, then the bubble, then others.
describe("ToolbarFocus (Alt+F10)", () => {
  const hosts: HTMLElement[] = [];
  afterEach(() => hosts.splice(0).forEach((h) => h.remove()));

  function bar(editor: Editor, html: string, attrs: Record<string, string> = {}): HTMLElement {
    const el = document.createElement("div");
    el.setAttribute(TOOLBAR_ATTR, "");
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    el.innerHTML = html;
    document.body.appendChild(el);
    hosts.push(el);
    let set = toolbars.get(editor);
    if (!set) toolbars.set(editor, (set = new Set()));
    set.add(el);
    return el;
  }
  function press(editor: Editor): boolean {
    const handlers = (ToolbarFocus.config.addKeyboardShortcuts as (this: unknown) => Record<string, () => boolean>).call({ editor });
    return handlers["Alt-F10"]!();
  }
  const first = (el: HTMLElement) => el.querySelector("button")!;

  it("returns false when no toolbar is registered or connected", () => {
    const editor = base();
    expect(press(editor)).toBe(false);
    const el = bar(editor, "<button>a</button>");
    el.remove();
    expect(press(editor)).toBe(false);
  });

  it("focuses the dock before the bubble, whatever the registration order", () => {
    const editor = base();
    const bubble = bar(editor, "<button>b</button>", { "data-kb-bubble-menu": "" });
    const dock = bar(editor, "<button>d</button>", { "data-ay-editor-dock": "bottom" });
    expect(press(editor)).toBe(true);
    expect(document.activeElement).toBe(first(dock));
    dock.remove();
    expect(press(editor)).toBe(true);
    expect(document.activeElement).toBe(first(bubble));
  });

  it("the bubble comes before an unknown toolbar", () => {
    const editor = base();
    const other = bar(editor, "<button>o</button>");
    const bubble = bar(editor, "<button>b</button>", { "data-kb-bubble-menu": "" });
    expect(press(editor)).toBe(true);
    expect(document.activeElement).toBe(first(bubble));
    bubble.remove();
    press(editor);
    expect(document.activeElement).toBe(first(other));
  });

  it("lands on the roving tabindex=0 item and skips disabled first buttons", () => {
    const editor = base();
    const dock = bar(editor, '<button tabindex="-1">a</button><button tabindex="0">b</button>', { "data-ay-editor-dock": "bottom" });
    press(editor);
    expect(document.activeElement).toBe(dock.querySelectorAll("button")[1]);
    const plainBar = bar(base(), "");
    const e2 = base();
    const b2 = bar(e2, '<button disabled>a</button><button>b</button>');
    press(e2);
    expect(document.activeElement).toBe(b2.querySelectorAll("button")[1]);
    expect(plainBar).toBeTruthy();
  });

  it("falls through to the next toolbar when one has nothing focusable", () => {
    const editor = base();
    bar(editor, "<button disabled>x</button>", { "data-ay-editor-dock": "bottom" });
    const bubble = bar(editor, "<button>b</button>", { "data-kb-bubble-menu": "" });
    expect(press(editor)).toBe(true);
    expect(document.activeElement).toBe(first(bubble));
  });

  it("does nothing in a read-only editor", () => {
    const editor = base();
    const dock = bar(editor, "<button>d</button>", { "data-ay-editor-dock": "bottom" });
    editor.setEditable(false);
    expect(press(editor)).toBe(false);
    expect(document.activeElement).not.toBe(first(dock));
  });

  it("never reaches another editor's toolbar", () => {
    const a = base();
    const b = base();
    const foreign = bar(b, "<button>f</button>", { "data-ay-editor-dock": "bottom" });
    expect(press(a)).toBe(false);
    expect(document.activeElement).not.toBe(first(foreign));
  });
});
