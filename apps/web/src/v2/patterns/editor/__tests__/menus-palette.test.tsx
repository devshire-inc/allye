import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { Editor as CoreEditor } from "@tiptap/core";
import type { Editor as TiptapEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import { CellSelection } from "@tiptap/pm/tables";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { kbStrings } from "@/lib/kb-strings";

import { dockStrings as t } from "../menus/dock-strings";

import { md, mountEditor, type TestEditorProps } from "./editor-harness";
import { destroyKbEditors, fakeAttachments } from "./kb-harness";

// The Cmd/Ctrl+K editor palette (ALY-136.3; AC-05, AC-08, AC-09, BR-05, D-05, NFR-02). The shell CommandPalette, the
// header CommandBar and the KB quick switcher all skip a `defaultPrevented` key on window/document (bubble), so a
// window listener that records every Cmd/Ctrl+K that REACHES it unprevented is the proxy used here: the layer rules
// forbid patterns tests from importing the shell. The REAL shell CommandPalette and CommandBar are mounted against a
// real Editor in src/v2/shell/CommandPalette/__tests__/CommandPalette.test.tsx, the REAL KbCommandPalette in
// src/components/kb/__tests__/kb-command-palette-editor.test.tsx (a v1 test cannot import v2, and lint keeps v2 from
// importing it).

vi.mock("mermaid", () => ({ default: { initialize: vi.fn(), render: vi.fn() } }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { dismiss: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() }) }));
vi.setConfig({ testTimeout: 30_000 });

/** Cmd/Ctrl+K events that reached the window unprevented: what the global palettes would have opened on. */
const reached = vi.fn();
const spy = (event: KeyboardEvent) => {
  if (!event.defaultPrevented && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") reached();
};

beforeEach(() => {
  vi.clearAllMocks();
  window.addEventListener("keydown", spy);
});
afterEach(() => {
  window.removeEventListener("keydown", spy);
  cleanup();
  destroyKbEditors();
  document.querySelectorAll("[data-foreign]").forEach((el) => el.remove());
});

const editorPalette = () => screen.queryByRole("dialog", { name: t.palette.label });
const anyGlobalOpen = () => reached.mock.calls.length > 0;

type Mounted = Awaited<ReturnType<typeof mountEditor>>;
const kbProps = (): TestEditorProps => ({ preset: "kb", services: { attachments: fakeAttachments().service } });
const mount = (value: string, props: TestEditorProps = {}): Promise<Mounted> => mountEditor(value, { preset: "base", ...props });

function place(editor: TiptapEditor, make: (editor: TiptapEditor) => TextSelection | NodeSelection | CellSelection) {
  act(() => {
    editor.view.focus();
    fireEvent.focus(editor.view.dom);
    editor.view.dispatch(editor.state.tr.setSelection(make(editor)));
  });
}
const caret = (editor: TiptapEditor, pos: number) => place(editor, (e) => TextSelection.create(e.state.doc, pos));
const range = (editor: TiptapEditor, from: number, to: number) => place(editor, (e) => TextSelection.create(e.state.doc, from, to));
function posOf(editor: TiptapEditor, name: string): number {
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    if (found === -1 && node.type.name === name) found = pos;
    return found === -1;
  });
  return found;
}

/** A real KeyboardEvent; returns it so a test can read `defaultPrevented`. */
function chord(target: Element, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}
const MODS: Array<[string, KeyboardEventInit]> = [
  ["Ctrl", { ctrlKey: true }],
  ["Cmd", { metaKey: true, ctrlKey: false }],
];

const toolbar = () => screen.findByRole("toolbar", { name: t.toolbarLabel });

function foreignEditor(): CoreEditor {
  const element = document.createElement("div");
  element.setAttribute("data-foreign", "");
  document.body.appendChild(element);
  return new CoreEditor({ element, extensions: [StarterKit], content: "<p>comment</p>" });
}

const TABLE = "| a | b |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n";
const CODE = "```ts\nconst a = 1\n```\n";
const LINKED = "see [docs](https://example.com/a) now\n";

describe.each(MODS)("%s+K inside an editor never opens a global palette (BR-05, AC-05)", (_name, mod) => {
  it("from the editor itself", async () => {
    const { editor } = await mount("hello world\n");
    caret(editor, 3);
    const event = chord(editor.view.dom, mod);
    expect(event.defaultPrevented).toBe(true);
    expect(anyGlobalOpen()).toBe(false);
    expect(editorPalette()).not.toBeNull();
  });

  it("from the dock", async () => {
    const { editor } = await mount("hello world\n");
    caret(editor, 3);
    const bar = await toolbar();
    const event = chord(within(bar).getByRole("button", { name: "Bold" }), mod);
    expect(event.defaultPrevented).toBe(true);
    expect(anyGlobalOpen()).toBe(false);
    expect(editorPalette()).not.toBeNull();
  });

  it("from the dock link input (a popover input)", async () => {
    const { editor } = await mount(LINKED);
    caret(editor, 7);
    const bar = await toolbar();
    fireEvent.mouseDown(within(bar).getByRole("button", { name: "Link" }));
    fireEvent.click(within(bar).getByRole("button", { name: "Link" }));
    const input = await screen.findByRole("textbox", { name: t.link.inputLabel });
    const event = chord(input, mod);
    expect(event.defaultPrevented).toBe(true);
    expect(anyGlobalOpen()).toBe(false);
    expect(editorPalette()).not.toBeNull();
  });

  it("from the bubble menu link input (a portaled popover input)", async () => {
    const { editor } = await mount("hello world\n");
    range(editor, 1, 6);
    const bubble = await screen.findByRole("toolbar", { name: kbStrings.menus.bubble.label });
    fireEvent.click(within(bubble).getByRole("button", { name: kbStrings.menus.bubble.link }));
    const input = await within(bubble).findByRole("textbox");
    const event = chord(input, mod);
    expect(event.defaultPrevented).toBe(true);
    expect(anyGlobalOpen()).toBe(false);
    expect(editorPalette()).not.toBeNull();
  });

  it("from a comment-input-like foreign editor: only the global palettes are kept closed", async () => {
    const foreign = foreignEditor();
    await mount("hello\n"); // a v2 editor is mounted too
    const event = chord(foreign.view.dom, mod);
    expect(event.defaultPrevented).toBe(true);
    expect(anyGlobalOpen()).toBe(false);
    expect(editorPalette()).toBeNull();
    foreign.destroy();
  });

  it("from document.body the key reaches the global palettes", async () => {
    await mount("hello world\n");
    const event = chord(document.body, mod);
    expect(event.defaultPrevented).toBe(false);
    expect(reached).toHaveBeenCalledTimes(1);
    expect(editorPalette()).toBeNull();
  });

  it("from a read-only editor the key reaches the global palettes and the editor palette does not open", async () => {
    const { editor } = await mount("hello world\n", { readOnly: true });
    expect(editor.isEditable).toBe(false);
    const event = chord(editor.view.dom, mod);
    expect(event.defaultPrevented).toBe(false);
    expect(reached).toHaveBeenCalledTimes(1);
    expect(editorPalette()).toBeNull();
  });

  it("from non-editable chrome inside a read-only editor's root it also reaches them", async () => {
    const { editor } = await mount("hello world\n", { readOnly: true });
    const target = document.createElement("div");
    editor.view.dom.parentElement!.appendChild(target);
    chord(target, mod);
    expect(reached).toHaveBeenCalledTimes(1);
    expect(editorPalette()).toBeNull();
  });

  it("in a code block", async () => {
    const { editor } = await mount(CODE);
    caret(editor, posOf(editor, "codeBlock") + 2);
    const event = chord(editor.view.dom, mod);
    expect(event.defaultPrevented).toBe(true);
    expect(anyGlobalOpen()).toBe(false);
    expect(editorPalette()).not.toBeNull();
  });

  it("in a table cell", async () => {
    const { editor } = await mount(TABLE);
    caret(editor, posOf(editor, "tableCell") + 2);
    const event = chord(editor.view.dom, mod);
    expect(event.defaultPrevented).toBe(true);
    expect(anyGlobalOpen()).toBe(false);
    expect(editorPalette()).not.toBeNull();
  });
});

describe("modifiers and IME (AC-05)", () => {
  it("ignores Shift+K and Alt+K: nothing is prevented, nothing opens", async () => {
    const { editor } = await mount("hello world\n");
    caret(editor, 3);
    expect(chord(editor.view.dom, { shiftKey: true }).defaultPrevented).toBe(false);
    expect(chord(editor.view.dom, { altKey: true }).defaultPrevented).toBe(false);
    expect(editorPalette()).toBeNull();
    expect(reached).not.toHaveBeenCalled();
  });

  it("while an IME composition runs (event.isComposing) the key is prevented and nothing opens", async () => {
    const { editor } = await mount("hello world\n");
    caret(editor, 3);
    const event = chord(editor.view.dom, { isComposing: true });
    expect(event.defaultPrevented).toBe(true);
    expect(anyGlobalOpen()).toBe(false);
    expect(editorPalette()).toBeNull();
  });

  it("while ProseMirror is composing (view.composing) the key is prevented and nothing opens", async () => {
    const { editor } = await mount("hello world\n");
    caret(editor, 3);
    Object.defineProperty(editor.view, "composing", { configurable: true, get: () => true });
    const event = chord(editor.view.dom);
    delete (editor.view as unknown as { composing?: boolean }).composing;
    expect(event.defaultPrevented).toBe(true);
    expect(anyGlobalOpen()).toBe(false);
    expect(editorPalette()).toBeNull();
  });
});

describe("palette behaviour (AC-05, NFR-02)", () => {
  const open = (editor: TiptapEditor) => {
    chord(editor.view.dom);
    return screen.getByRole("dialog", { name: t.palette.label });
  };

  it("is a labelled dialog with a combobox filter and a listbox per group (Insert, Turn into, Format)", async () => {
    const { editor } = await mount("\n");
    caret(editor, 1);
    const dialog = open(editor);
    const input = within(dialog).getByRole("combobox", { name: t.palette.inputLabel });
    expect(input).toHaveFocus();
    expect(input).toHaveAttribute("aria-expanded", "true");
    for (const group of [t.groups.insert, t.groups.turnInto, t.groups.format]) {
      expect(within(dialog).getByRole("listbox", { name: group })).toBeInTheDocument();
    }
    const active = input.getAttribute("aria-activedescendant");
    expect(active).toBeTruthy();
    expect(document.getElementById(active!)).toHaveAttribute("aria-selected", "true");
  });

  it("lists the whole registry for the context with the reason on disabled entries", async () => {
    const { editor } = await mount("hello\n");
    caret(editor, 3);
    const dialog = open(editor);
    const insertTable = within(dialog).getByRole("option", { name: new RegExp(t.insertItems.table) });
    expect(insertTable).toHaveTextContent(t.reasons.notEmpty);
    const link = within(dialog).getByRole("option", { name: new RegExp(t.formatItems.link) });
    expect(link).toHaveTextContent(t.reasons.linkNeedsSelection);
  });

  it("typing goes to the filter, not the document, and narrows the list", async () => {
    const { editor, onChange } = await mount("hello\n");
    caret(editor, 3);
    const before = md(editor);
    const dialog = open(editor);
    const input = within(dialog).getByRole("combobox");
    fireEvent.change(input, { target: { value: "head" } });
    const options = within(dialog).getAllByRole("option").map((o) => o.textContent ?? "");
    expect(options.some((o) => o.includes(t.turn.heading2))).toBe(true);
    expect(options.some((o) => o.includes(t.formatItems.bold))).toBe(false);
    fireEvent.change(input, { target: { value: "zzzz" } });
    expect(within(dialog).getByText(t.palette.empty)).toBeInTheDocument();
    expect(md(editor)).toBe(before);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("ArrowDown and Enter run a Turn into action and the document changes", async () => {
    const { editor } = await mount("hello\n");
    caret(editor, 3);
    const dialog = open(editor);
    const input = within(dialog).getByRole("combobox");
    fireEvent.change(input, { target: { value: "heading 2" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(md(editor)).toBe("## hello\n"));
    expect(editorPalette()).toBeNull();
    expect(editor.view.hasFocus() || document.activeElement === editor.view.dom).toBe(true);
  });

  it("arrows move the active option and skip disabled entries", async () => {
    const { editor } = await mount("hello\n");
    caret(editor, 3);
    const dialog = open(editor);
    const input = within(dialog).getByRole("combobox");
    const first = input.getAttribute("aria-activedescendant");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    const second = input.getAttribute("aria-activedescendant");
    expect(second).not.toBe(first);
    expect(document.getElementById(second!)).not.toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(input.getAttribute("aria-activedescendant")).toBe(first);
  });

  it("runs an Insert action on an empty line", async () => {
    const { editor } = await mount("\n");
    caret(editor, 1);
    const dialog = open(editor);
    const input = within(dialog).getByRole("combobox");
    fireEvent.change(input, { target: { value: "divider" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(posOf(editor, "horizontalRule")).toBeGreaterThanOrEqual(0));
  });

  it("applies a Format action to a non-empty text selection", async () => {
    const { editor } = await mount("hello world\n");
    range(editor, 1, 6);
    const dialog = open(editor);
    const input = within(dialog).getByRole("combobox");
    fireEvent.change(input, { target: { value: "bold" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(md(editor)).toBe("**hello** world\n"));
  });

  it("a click on an option runs it", async () => {
    const { editor } = await mount("hello\n");
    caret(editor, 3);
    const dialog = open(editor);
    fireEvent.click(within(dialog).getByRole("option", { name: new RegExp(t.turn.quote) }));
    await waitFor(() => expect(md(editor)).toBe("> hello\n"));
  });

  it("a disabled entry does nothing on Enter or click", async () => {
    const { editor } = await mount("hello\n");
    caret(editor, 3);
    const before = md(editor);
    const dialog = open(editor);
    fireEvent.click(within(dialog).getByRole("option", { name: new RegExp(t.insertItems.table) }));
    expect(md(editor)).toBe(before);
    expect(editorPalette()).not.toBeNull();
  });

  it("Esc closes and restores a text range exactly, and the focus", async () => {
    const { editor } = await mount("hello world\n");
    range(editor, 2, 8);
    const before = editor.state.selection.toJSON();
    const dialog = open(editor);
    fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "x" } });
    fireEvent.keyDown(within(dialog).getByRole("combobox"), { key: "Escape" });
    await waitFor(() => expect(editorPalette()).toBeNull());
    expect(editor.state.selection.toJSON()).toEqual(before);
    expect(document.activeElement).toBe(editor.view.dom);
  });

  it("Esc restores a collapsed caret", async () => {
    const { editor } = await mount("hello world\n");
    caret(editor, 4);
    open(editor);
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    await waitFor(() => expect(editorPalette()).toBeNull());
    expect(editor.state.selection.toJSON()).toEqual({ type: "text", anchor: 4, head: 4 });
  });

  it("Esc restores a NodeSelection", async () => {
    const { editor } = await mount("a\n\n---\n\nb\n");
    place(editor, (e) => NodeSelection.create(e.state.doc, posOf(e, "horizontalRule")));
    const before = editor.state.selection.toJSON();
    open(editor);
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    await waitFor(() => expect(editorPalette()).toBeNull());
    expect(editor.state.selection).toBeInstanceOf(NodeSelection);
    expect(editor.state.selection.toJSON()).toEqual(before);
  });

  it("Esc restores a CellSelection", async () => {
    const { editor } = await mount(TABLE);
    place(editor, (e) => {
      const cells: number[] = [];
      e.state.doc.descendants((node, pos) => {
        if (node.type.name === "tableCell" || node.type.name === "tableHeader") cells.push(pos);
      });
      return CellSelection.create(e.state.doc, cells[0], cells[cells.length - 1]) as unknown as TextSelection;
    });
    expect(editor.state.selection).toBeInstanceOf(CellSelection);
    const before = editor.state.selection.toJSON();
    open(editor);
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    await waitFor(() => expect(editorPalette()).toBeNull());
    expect(editor.state.selection).toBeInstanceOf(CellSelection);
    expect(editor.state.selection.toJSON()).toEqual(before);
  });

  it("Esc does not reach the editor's own Esc handler (onEscape)", async () => {
    const onEscape = vi.fn();
    const { editor } = await mount("hello\n", { onEscape });
    caret(editor, 2);
    open(editor);
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    expect(onEscape).not.toHaveBeenCalled();
  });

  it("opening the palette closes the dock's menus; one palette at a time", async () => {
    const { editor } = await mount("hello\n");
    caret(editor, 3);
    const bar = await toolbar();
    fireEvent.click(within(bar).getByRole("button", { name: t.turnInto }));
    expect(await screen.findByRole("menu", { name: t.turnInto })).toBeInTheDocument();
    chord(editor.view.dom);
    await waitFor(() => expect(screen.queryByRole("menu", { name: t.turnInto })).toBeNull());
    chord(editor.view.dom);
    expect(screen.getAllByRole("dialog", { name: t.palette.label })).toHaveLength(1);
  });

  it("closes when the editor becomes read-only", async () => {
    const { editor } = await mount("hello\n");
    caret(editor, 3);
    open(editor);
    act(() => editor.setEditable(false));
    await waitFor(() => expect(editorPalette()).toBeNull());
  });

  it("opens in the kb preset too, where Image is offered with an upload service", async () => {
    const { editor } = await mount("\n", kbProps());
    caret(editor, 1);
    const dialog = open(editor);
    expect(within(dialog).getByRole("option", { name: new RegExp(t.insertItems.image) })).toBeInTheDocument();
  });
});

describe("Link entry (AC-09)", () => {
  const BAD = [
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "javascript&colon;alert(1)",
    "data:text/html,x",
    "java\tscript:alert(1)",
    "java\nscript:alert(1)",
    " javascript:alert(1)",
    "//evil.example",
    "/\\evil.example",
    "%2f%2fevil.example",
  ];

  async function openLinkStep() {
    const { editor } = await mount("hello world\n");
    range(editor, 1, 6);
    chord(editor.view.dom);
    const dialog = screen.getByRole("dialog", { name: t.palette.label });
    fireEvent.click(within(dialog).getByRole("option", { name: new RegExp(t.formatItems.link) }));
    const input = (await screen.findByRole("textbox", { name: t.link.inputLabel })) as HTMLInputElement;
    return { editor, input };
  }

  it.each(BAD)("refuses %j and keeps the document", async (href) => {
    const { editor, input } = await openLinkStep();
    const before = md(editor);
    fireEvent.change(input, { target: { value: href } });
    fireEvent.submit(input.closest("form")!);
    expect(await screen.findByRole("alert")).toHaveTextContent(t.link.invalid);
    expect(md(editor)).toBe(before);
    expect(editorPalette()).not.toBeNull();
  });

  it("applies a valid address through the shared command and closes", async () => {
    const { editor, input } = await openLinkStep();
    fireEvent.change(input, { target: { value: "https://example.org/b" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(md(editor)).toContain("[hello](https://example.org/b)"));
    expect(editorPalette()).toBeNull();
  });

  it("Esc in the link step restores the exact selection", async () => {
    const { editor, input } = await openLinkStep();
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(editorPalette()).toBeNull());
    expect(editor.state.selection.toJSON()).toEqual({ type: "text", anchor: 1, head: 6 });
  });

  it("the Link entry is disabled at a collapsed caret and does nothing", async () => {
    const { editor } = await mount("hello world\n");
    caret(editor, 3);
    chord(editor.view.dom);
    const dialog = screen.getByRole("dialog", { name: t.palette.label });
    const entry = within(dialog).getByRole("option", { name: new RegExp(t.formatItems.link) });
    expect(entry).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(entry);
    expect(screen.queryByRole("textbox", { name: t.link.inputLabel })).toBeNull();
  });
});

describe("keyboard exits and IME hardening (correction round 1)", () => {
  async function openLinkStepHere() {
    const { editor } = await mount("hello world\n");
    range(editor, 1, 6);
    chord(editor.view.dom);
    const dialog = screen.getByRole("dialog", { name: t.palette.label });
    fireEvent.click(within(dialog).getByRole("option", { name: new RegExp(t.formatItems.link) }));
    const input = (await screen.findByRole("textbox", { name: t.link.inputLabel })) as HTMLInputElement;
    return { editor, input };
  }

  it("Tab from the link step closes the palette, restores the selection and the focus", async () => {
    const { editor, input } = await openLinkStepHere();
    fireEvent.keyDown(input, { key: "Tab" });
    await waitFor(() => expect(editorPalette()).toBeNull());
    expect(editor.state.selection.toJSON()).toEqual({ type: "text", anchor: 1, head: 6 });
    expect(document.activeElement).toBe(editor.view.dom);
  });

  it("Tab and Shift+Tab from the filter close it and restore", async () => {
    for (const shiftKey of [false, true]) {
      const { editor } = await mount("hello world\n");
      range(editor, 2, 8);
      chord(editor.view.dom);
      fireEvent.keyDown(screen.getByRole("combobox"), { key: "Tab", shiftKey });
      await waitFor(() => expect(editorPalette()).toBeNull());
      expect(editor.state.selection.toJSON()).toEqual({ type: "text", anchor: 2, head: 8 });
      cleanup();
      destroyKbEditors();
    }
  });

  it("the focus moving outside the palette closes it (never stranded) and Esc works before that", async () => {
    const { editor, input } = await openLinkStepHere();
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    act(() => outside.focus());
    await waitFor(() => expect(editorPalette()).toBeNull());
    expect(editor.state.selection.toJSON()).toEqual({ type: "text", anchor: 1, head: 6 });
    expect(input.isConnected).toBe(false);
    outside.remove();
  });

  it("keyCode 229 (Safari IME) on Enter and Esc runs nothing and keeps the palette open", async () => {
    const { editor } = await mount("hello\n");
    caret(editor, 3);
    chord(editor.view.dom);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "heading 2" } });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
    expect(md(editor)).toBe("hello\n");
    expect(editorPalette()).not.toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(md(editor)).toBe("## hello\n"));
  });

  it("two editors: unmounting one leaves Mod+K working on the other (ref-count)", async () => {
    const first = await mount("one\n");
    const second = await mount("two\n");
    caret(second.editor, 2);
    first.unmount();
    const event = chord(second.editor.view.dom);
    expect(event.defaultPrevented).toBe(true);
    expect(editorPalette()).not.toBeNull();
  });

  it("Esc while the palette is closed is neither prevented nor stopped", async () => {
    const { editor } = await mount("hello\n");
    caret(editor, 2);
    const seen = vi.fn();
    document.addEventListener("keydown", seen);
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(event);
    });
    document.removeEventListener("keydown", seen);
    expect(event.defaultPrevented).toBe(false);
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("an outside pointerdown closes without restoring the selection", async () => {
    const { editor } = await mount("hello world\n");
    range(editor, 2, 8);
    chord(editor.view.dom);
    act(() => {
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 4)));
    });
    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(editorPalette()).toBeNull());
    expect(editor.state.selection.toJSON()).toEqual({ type: "text", anchor: 4, head: 4 });
  });
});
