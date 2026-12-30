import { Editor } from "@tiptap/react";
import { Extension, type JSONContent } from "@tiptap/core";
import { Plugin } from "@tiptap/pm/state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { kbSlashKey } from "@/components/kb/editor/slash-utils";
import { kbStrings } from "@/lib/kb-strings";

import { DEFAULT_EDITOR_PRESET, EDITOR_PRESETS } from "../presets";
import { PRESETS, extensionsForPreset } from "../presets/registry";
import { buildEditorExtensions } from "../schema/extensions";
import { kbBlockExtensions } from "../schema/kb-blocks";
import { getEditorMarkdown } from "../schema/stable-markdown";

// Presets registry and the link/image policy per preset (ALY-73.14; AC-02, BR-03, D-07), and the table cell guards,
// keys and flatten notice of the base preset (ALY-137.1; AC-01, AC-02, BR-01, BR-02, BR-05, D-02, D-04).

const hoisted = vi.hoisted(() => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() }, toastFn: vi.fn() }));
vi.mock("sonner", () => ({ toast: Object.assign(hoisted.toastFn, hoisted.toast) }));

const editors: Editor[] = [];
afterEach(() => {
  editors.splice(0).forEach((editor) => editor.destroy());
});
const roundTrip = (extensions: ReturnType<typeof buildEditorExtensions>, markdown: string) => {
  const editor = new Editor({ extensions, content: markdown });
  editors.push(editor);
  return getEditorMarkdown(editor);
};

const SPEC_BODY = "See [the guide](/docs/guide).\n\n![diagram](https://cdn.example/diagram.png)\n";

describe("presets registry", () => {
  it("lists exactly the registered presets and defaults to base", () => {
    expect([...EDITOR_PRESETS].sort()).toEqual(Object.keys(PRESETS).sort());
    expect(DEFAULT_EDITOR_PRESET).toBe("base");
    expect(EDITOR_PRESETS).toContain(DEFAULT_EDITOR_PRESET);
  });

  it("the base preset has the KB document guards but not the KB link policy (ALY-137 D-02)", () => {
    const names = extensionsForPreset("base", {}).map((extension) => extension.name);
    expect(names).not.toContain("kbLinkPolicy");
    expect(names.filter((name) => name === "kbDocumentGuards")).toHaveLength(1);
    for (const keep of ["kbMarkdownFidelity", "kbRawMarkdown", "kbRefDefs", "kbFrontMatter", "kbCallout", "kbMermaid"]) {
      expect(names).toContain(keep);
    }
  });

  it("kbBlockExtensions always includes the document guards, with or without the KB policy", () => {
    for (const policy of [true, false]) {
      expect(kbBlockExtensions({ policy }).map((extension) => extension.name)).toContain("kbDocumentGuards");
    }
    expect(kbBlockExtensions({ policy: false }).map((extension) => extension.name)).not.toContain("kbLinkPolicy");
  });

  it("an unknown preset falls back to base", () => {
    const names = extensionsForPreset("nope" as never, {}).map((extension) => extension.name);
    expect(names).not.toContain("kbLinkPolicy");
  });
});

describe("link and image policy per preset", () => {
  it("base keeps a relative link and a remote image URL through the Markdown round trip", () => {
    expect(roundTrip(extensionsForPreset("base", {}), SPEC_BODY)).toBe(SPEC_BODY);
  });

  it("base mounts a remote image as an image and a relative link as a link; the KB policy shows both as text", () => {
    const html = (extensions: ReturnType<typeof buildEditorExtensions>) => {
      const editor = new Editor({ extensions, content: SPEC_BODY });
      editors.push(editor);
      return editor.getHTML();
    };
    const base = html(extensionsForPreset("base", {}));
    expect(base).toMatch(/<img [^>]*src="https:\/\/cdn\.example\/diagram\.png"/);
    expect(base).toContain('href="/docs/guide"');
    const kb = html(buildEditorExtensions({ kbPolicy: true }));
    expect(kb).not.toContain("<img");
    expect(kb).not.toContain('href="/docs/guide"');
  });

  it("base keeps https and mailto links, and drops javascript: links", () => {
    const out = roundTrip(extensionsForPreset("base", {}), "[a](https://ok.example) [b](mailto:a@b.co) [c](javascript:alert(1))\n");
    expect(out).toContain("[a](https://ok.example)");
    expect(out).toContain("[b](mailto:a@b.co)");
    expect(out).not.toContain("[c](javascript:");
  });

  it("the KB policy (what the kb preset will build) does not keep them", () => {
    const out = roundTrip(buildEditorExtensions({ kbPolicy: true }), SPEC_BODY);
    expect(out).not.toBe(SPEC_BODY);
    expect(out).not.toContain("](/docs/guide)");
  });

  it("buildEditorExtensions is the base list unless the KB policy is asked for", () => {
    const names = (kbPolicy?: boolean) => buildEditorExtensions(kbPolicy === undefined ? {} : { kbPolicy }).map((e) => e.name);
    expect(names()).toEqual(names(false));
    expect(names(true)).toContain("kbLinkPolicy");
    expect(names(true)).toContain("kbDocumentGuards");
    expect(names()).not.toContain("kbLinkPolicy");
    expect(names()).toContain("kbDocumentGuards");
  });
});

// ---- table cells in the base preset (ALY-137.1) ----------------------------------------------------------------------

// jsdom has no ClipboardEvent; ProseMirror's `pasteHTML`/`pasteText` only need an Event carrying `clipboardData`.
if (typeof globalThis.ClipboardEvent === "undefined") {
  class ClipboardEventStub extends Event {
    clipboardData = null;
  }
  (globalThis as unknown as { ClipboardEvent: unknown }).ClipboardEvent = ClipboardEventStub;
}

const TABLE = "| h1 | h2 |\n| --- | --- |\n| a | b |\n| c | d |\n";
const REFUSED = kbStrings.menus.guard.refused;

/** A base-preset editor with a view (keys and paste reach its plugins). */
function base(content: string | JSONContent = TABLE): Editor {
  const editor = new Editor({ extensions: extensionsForPreset("base", {}), content, element: document.createElement("div") });
  editors.push(editor);
  return editor;
}

function tableAt(editor: Editor): { node: NonNullable<ReturnType<Editor["state"]["doc"]["nodeAt"]>>; pos: number } {
  let pos = -1;
  editor.state.doc.descendants((node, at) => {
    if (pos < 0 && node.type.name === "table") pos = at;
    return pos < 0;
  });
  const node = editor.state.doc.nodeAt(pos);
  if (!node) throw new Error("no table");
  return { node, pos };
}

/** The text position at the end (or start) of the paragraph of cell [row, col]. */
function inCell(editor: Editor, row: number, col: number, at: "start" | "end" = "end"): number {
  const { node: table, pos: tablePos } = tableAt(editor);
  let pos = tablePos + 1;
  for (let r = 0; r < row; r += 1) pos += table.child(r).nodeSize;
  pos += 1;
  const rowNode = table.child(row);
  for (let c = 0; c < col; c += 1) pos += rowNode.child(c).nodeSize;
  const cell = rowNode.child(col);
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

const rowCount = (editor: Editor) => tableAt(editor).node.childCount;
const cellNode = (editor: Editor, row: number, col: number) => tableAt(editor).node.child(row).child(col);
/** True when every cell holds exactly one paragraph (the guard invariant). */
const cellsAreSingleParagraphs = (editor: Editor) => {
  let ok = true;
  editor.state.doc.descendants((node) => {
    if ((node.type.name === "tableCell" || node.type.name === "tableHeader") && (node.childCount !== 1 || node.firstChild?.type.name !== "paragraph")) ok = false;
    return true;
  });
  return ok;
};

function press(editor: Editor, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  editor.view.dom.dispatchEvent(event);
  return event;
}

/** A paste of clipboard text as the browser sends it (no HTML): the text goes through the Markdown parse. */
function pasteClipboardText(editor: Editor, text: string): void {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: { getData: (type: string) => (type === "text/plain" ? text : ""), types: ["text/plain"], files: [] },
  });
  editor.view.dom.dispatchEvent(event);
}

/** Runs the text input rules as a keystroke would (jsdom has no beforeinput typing). */
function typeThroughRules(editor: Editor, text: string): void {
  for (const ch of text) {
    const { from, to } = editor.state.selection;
    const handled = editor.view.someProp("handleTextInput", (f) => f(editor.view, from, to, ch, () => editor.state.tr.insertText(ch, from, to)));
    if (!handled) editor.view.dispatch(editor.state.tr.insertText(ch, from, to));
  }
}

// The guard notice is throttled on Date.now (1.5 s): every test starts a minute after the previous one.
let clock = Date.UTC(2030, 0, 1);
beforeEach(() => {
  hoisted.toast.info.mockClear();
  clock += 60_000;
  vi.useFakeTimers({ toFake: ["Date"], now: clock });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("base preset: the KB cell guards (ALY-137; AC-01, BR-01, BR-05)", () => {
  it("refuses a list typed into a cell with the guard notice", () => {
    const editor = base();
    editor.commands.setTextSelection(inCell(editor, 1, 0, "start"));
    typeThroughRules(editor, "- ");
    expect(cellsAreSingleParagraphs(editor)).toBe(true);
    expect(hoisted.toast.info).toHaveBeenCalledWith(REFUSED);
  });

  it("refuses a pasted list and a pasted heading in a cell with the guard notice", () => {
    const editor = base();
    const before = getEditorMarkdown(editor);
    editor.commands.setTextSelection(inCell(editor, 1, 0));
    editor.view.pasteHTML("<ul><li>x</li><li>y</li></ul>");
    editor.commands.setTextSelection(inCell(editor, 1, 1));
    editor.view.pasteHTML("<h2>Title</h2><p>more</p>");
    expect(cellsAreSingleParagraphs(editor)).toBe(true);
    expect(getEditorMarkdown(editor)).toBe(before);
    expect(hoisted.toast.info).toHaveBeenCalledWith(REFUSED);
  });

  it("refuses a second block in a cell (a split by command)", () => {
    const editor = base();
    editor.commands.setTextSelection(inCell(editor, 2, 1));
    editor.commands.splitBlock();
    expect(cellsAreSingleParagraphs(editor)).toBe(true);
    expect(getEditorMarkdown(editor)).toBe(TABLE);
  });

  it("a front matter block pasted from another page becomes plain content: the paste is not refused (payload attributes stripped, as in the kb preset)", () => {
    const editor = base("");
    editor.view.pasteHTML('<p>See <a href="https://ok.example">ok</a></p><pre data-kb-front-matter>x: 1</pre><p>after</p>');
    const types: string[] = [];
    editor.state.doc.descendants((node) => {
      types.push(node.type.name);
    });
    expect(types).not.toContain("kbFrontMatter");
    expect(getEditorMarkdown(editor)).toContain("[ok](https://ok.example)");
    expect(getEditorMarkdown(editor)).toContain("after");
    expect(hoisted.toast.info).not.toHaveBeenCalled();
  });

  it("typing in a cell, pasting a simple GFM table and loading a document still work", () => {
    expect(getEditorMarkdown(base(TABLE))).toBe(TABLE);
    const editor = base(TABLE);
    editor.commands.setTextSelection(inCell(editor, 1, 0));
    typeThroughRules(editor, "xy");
    expect(cellNode(editor, 1, 0).textContent).toBe("axy");
    const fresh = base("Intro\n");
    fresh.commands.setTextSelection(fresh.state.doc.content.size - 1);
    fresh.commands.splitBlock();
    pasteClipboardText(fresh, "| x | y |\n| --- | --- |\n| 1 | 2 |");
    expect(getEditorMarkdown(fresh)).toBe("Intro\n\n| x | y |\n| --- | --- |\n| 1 | 2 |\n");
    expect(hoisted.toast.info).not.toHaveBeenCalled();
  });
});

describe("base preset: multi-line text pasted into a cell becomes one line (ALY-137; AC-01)", () => {
  it("flattens plain text lines and blank lines to one line", () => {
    const editor = base();
    editor.commands.setTextSelection({ from: inCell(editor, 1, 0, "start"), to: inCell(editor, 1, 0) });
    editor.view.pasteText("one\ntwo\n\nthree");
    expect(cellNode(editor, 1, 0).textContent).toBe("one two three");
    expect(cellsAreSingleParagraphs(editor)).toBe(true);
    expect(getEditorMarkdown(editor)).toBe("| h1 | h2 |\n| --- | --- |\n| one two three | b |\n| c | d |\n");
    expect(hoisted.toast.info).not.toHaveBeenCalled();
  });

  it("flattens clipboard text read as Markdown (a soft line break) to one line", () => {
    const editor = base();
    editor.commands.setTextSelection({ from: inCell(editor, 2, 1, "start"), to: inCell(editor, 2, 1) });
    pasteClipboardText(editor, "first line\nsecond line");
    expect(cellNode(editor, 2, 1).textContent).toBe("first line second line");
    expect(getEditorMarkdown(editor)).toBe("| h1 | h2 |\n| --- | --- |\n| a | b |\n| c | first line second line |\n");
  });

  it("flattens pasted rich paragraphs and keeps their inline marks", () => {
    const editor = base();
    editor.commands.setTextSelection({ from: inCell(editor, 1, 1, "start"), to: inCell(editor, 1, 1) });
    editor.view.pasteHTML("<p>one</p><p>two <strong>bold</strong></p>");
    expect(cellsAreSingleParagraphs(editor)).toBe(true);
    expect(getEditorMarkdown(editor)).toBe("| h1 | h2 |\n| --- | --- |\n| a | one two **bold** |\n| c | d |\n");
  });

  it("leaves a paste outside a table untouched", () => {
    const editor = base("Intro\n");
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    editor.view.pasteText("one\ntwo");
    expect(getEditorMarkdown(editor)).toBe("Introone\n\ntwo\n");
  });
});

describe("base preset: Enter in a cell (ALY-137; AC-01)", () => {
  it("moves to the same column of the next row, without changing the table", () => {
    const editor = base();
    editor.commands.setTextSelection(inCell(editor, 1, 0));
    const event = press(editor, { key: "Enter", keyCode: 13 });
    expect(event.defaultPrevented).toBe(true);
    expect(caretCell(editor)).toEqual([2, 0]);
    expect(rowCount(editor)).toBe(3);
    expect(getEditorMarkdown(editor)).toBe(TABLE);
  });

  it("moves from a header cell to the first body row", () => {
    const editor = base();
    editor.commands.setTextSelection(inCell(editor, 0, 1, "start"));
    press(editor, { key: "Enter", keyCode: 13 });
    expect(caretCell(editor)).toEqual([1, 1]);
    expect(getEditorMarkdown(editor)).toBe(TABLE);
  });

  it("adds a row at the end from the last row and moves into the same column", () => {
    const editor = base();
    editor.commands.setTextSelection(inCell(editor, 2, 1));
    press(editor, { key: "Enter", keyCode: 13 });
    expect(rowCount(editor)).toBe(4);
    expect(caretCell(editor)).toEqual([3, 1]);
    expect(getEditorMarkdown(editor)).toBe(`${TABLE}|  |  |\n`);
    expect(cellsAreSingleParagraphs(editor)).toBe(true);
  });

  it("Shift+Enter passes through unchanged (the stock line break, no move)", () => {
    const editor = base();
    editor.commands.setTextSelection(inCell(editor, 1, 0));
    press(editor, { key: "Enter", keyCode: 13, shiftKey: true });
    expect(caretCell(editor)).toEqual([1, 0]);
    expect(rowCount(editor)).toBe(3);
    const types: string[] = [];
    cellNode(editor, 1, 0).descendants((node) => {
      types.push(node.type.name);
    });
    expect(types).toContain("hardBreak");
  });

  it.each([
    ["isComposing", { isComposing: true, keyCode: 13 }],
    ["keyCode 229", { keyCode: 229 }],
  ])("Enter during an IME composition (%s) passes through: no move, no row, the guard keeps the cell", (_name, init) => {
    const editor = base();
    editor.commands.setTextSelection(inCell(editor, 1, 0));
    press(editor, { key: "Enter", ...init });
    expect(caretCell(editor)).toEqual([1, 0]);
    expect(rowCount(editor)).toBe(3);
    expect(cellsAreSingleParagraphs(editor)).toBe(true);
    expect(getEditorMarkdown(editor)).toBe(TABLE);
  });

  it("Enter outside a table still splits the paragraph", () => {
    const editor = base(`Intro\n\n${TABLE}`);
    editor.commands.setTextSelection(3);
    press(editor, { key: "Enter", keyCode: 13 });
    expect(getEditorMarkdown(editor)).toBe(`In\n\ntro\n\n${TABLE}`);
  });

  it("a suggestion popup registered after the schema owns Enter in a cell: its item runs and the caret does not move", () => {
    const picked: string[] = [];
    // The shape of every menu plugin of the editor (the slash menu, a mention or page-link picker): an open popup
    // takes Enter in `handleKeyDown`.
    const popup = Extension.create({
      name: "testCellPopup",
      addProseMirrorPlugins() {
        return [
          new Plugin({
            props: {
              handleKeyDown: (_view, event) => {
                if (event.key !== "Enter") return false;
                picked.push("item");
                return true;
              },
            },
          }),
        ];
      },
    });
    const editor = new Editor({ extensions: [...extensionsForPreset("base", {}), popup], content: TABLE, element: document.createElement("div") });
    editors.push(editor);
    editor.commands.setTextSelection(inCell(editor, 1, 0));
    press(editor, { key: "Enter", keyCode: 13 });
    expect(picked).toEqual(["item"]);
    expect(caretCell(editor)).toEqual([1, 0]);
    expect(rowCount(editor)).toBe(3);
  });

  it("the slash menu does not open in a cell (one paragraph per cell), so Enter after a typed / still moves down", () => {
    const editor = base();
    editor.commands.setTextSelection(inCell(editor, 1, 0));
    typeThroughRules(editor, " /");
    expect(kbSlashKey.getState(editor.state)?.open).toBe(false);
    press(editor, { key: "Enter", keyCode: 13 });
    expect(caretCell(editor)).toEqual([2, 0]);
  });

  it("Enter with a selection that is not empty passes through: no move, no row, the guard keeps the cell", () => {
    const editor = base();
    editor.commands.setTextSelection({ from: inCell(editor, 1, 0, "start"), to: inCell(editor, 1, 0) });
    press(editor, { key: "Enter", keyCode: 13 });
    expect(caretCell(editor)).toEqual([1, 0]);
    expect(rowCount(editor)).toBe(3);
    expect(getEditorMarkdown(editor)).toBe(TABLE);
  });

  it("Enter while the view is composing passes through (the handler itself refuses, and the composition is left alone)", () => {
    const editor = base();
    editor.commands.setTextSelection(inCell(editor, 1, 0));
    const view = editor.view as unknown as { input: { composing: boolean }; composing: boolean };
    view.input.composing = true;
    expect(view.composing).toBe(true);
    const plugin = editor.state.plugins.find((candidate) => (candidate as unknown as { key: string }).key.startsWith("v2BaseTableCellKeys$"));
    const event = new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true, cancelable: true });
    expect(plugin?.props.handleKeyDown?.call(plugin, editor.view, event)).toBe(false);
    press(editor, { key: "Enter", keyCode: 13 });
    view.input.composing = false;
    expect(caretCell(editor)).toEqual([1, 0]);
    expect(rowCount(editor)).toBe(3);
  });
});

describe("the flatten notice is shown at most once per document (ALY-137; AC-02, D-04)", () => {
  const p = (text: string): JSONContent => ({ type: "paragraph", content: [{ type: "text", text }] });
  /** A table with a merged header cell (Markdown cannot hold it); `label` makes each document distinct. */
  const merged = (label: string): JSONContent => ({
    type: "doc",
    content: [
      {
        type: "table",
        content: [
          { type: "tableRow", content: [{ type: "tableHeader", attrs: { colspan: 2 }, content: [p(label)] }] },
          { type: "tableRow", content: [{ type: "tableCell", content: [p("a")] }, { type: "tableCell", content: [p("b")] }] },
        ],
      },
    ],
  });
  const notice = () => kbStrings.menus.tableFlatten.notice;
  const replaceDocument = (editor: Editor, content: JSONContent) => editor.chain().setMeta("kbReplaceDocument", true).setContent(content).run();

  it("has its own English text, not the guard notice", () => {
    expect(notice()).toBe("This table was simplified to fit Markdown: merged and multi-line cells are flattened.");
    expect(notice()).not.toBe(REFUSED);
  });

  it("a loaded table that must be flattened is written as GFM (never [table]) and noticed once however often it is written", () => {
    const editor = base(merged("Head"));
    const first = getEditorMarkdown(editor);
    expect(first).toBe("| Head |  |\n| ---- | --- |\n| a | b |\n");
    expect(first).not.toContain("[table]");
    getEditorMarkdown(editor);
    editor.commands.setTextSelection(inCell(editor, 1, 0));
    editor.commands.insertContent("x");
    getEditorMarkdown(editor);
    expect(hoisted.toast.info).toHaveBeenCalledTimes(1);
    expect(hoisted.toast.info).toHaveBeenCalledWith(notice(), expect.anything());
  });

  it("re-opening the same document (a remount) does not notice again while the same flatten persists", () => {
    const first = base(merged("Remount"));
    getEditorMarkdown(first);
    first.destroy();
    const again = base(merged("Remount"));
    getEditorMarkdown(again);
    getEditorMarkdown(again);
    expect(hoisted.toast.info).toHaveBeenCalledTimes(1);
  });

  it("two documents in one editor: a document replaced from outside gets its own notice, the first one none again", () => {
    const editor = base(merged("Doc A"));
    getEditorMarkdown(editor);
    expect(hoisted.toast.info).toHaveBeenCalledTimes(1);
    replaceDocument(editor, merged("Doc B"));
    getEditorMarkdown(editor);
    expect(hoisted.toast.info).toHaveBeenCalledTimes(2);
    replaceDocument(editor, merged("Doc A"));
    getEditorMarkdown(editor);
    expect(hoisted.toast.info).toHaveBeenCalledTimes(2);
  });

  it("two documents loaded with the same content but no table (two empty bodies) each notice a flatten typed into them", () => {
    for (let i = 0; i < 2; i += 1) {
      const editor = base("");
      editor.commands.insertContent(merged("Pasted").content?.[0] ?? {});
      expect(getEditorMarkdown(editor)).toContain("| Pasted |  |");
    }
    expect(hoisted.toast.info).toHaveBeenCalledTimes(2);
  });

  it("a simple table never notices", () => {
    const simple = base(TABLE);
    getEditorMarkdown(simple);
    getEditorMarkdown(simple);
    expect(hoisted.toast.info).not.toHaveBeenCalled();
  });
});
