import { Profiler, type ReactElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Editor as TiptapEditor } from "@tiptap/react";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import { CellSelection } from "@tiptap/pm/tables";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Editor as V2Editor } from "../Editor";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@v2/ui";
import { runSlashItem } from "../menus/slash-extension";
import { DOCK_DEBOUNCE_MS, EditorDock } from "../menus/EditorDock";
import { dockStrings as t } from "../menus/dock-strings";

import { md, mountEditor, type TestEditorProps } from "./editor-harness";
import { fakeAttachments, makeKbEditor, destroyKbEditors } from "./kb-harness";

// The rendered dock (ALY-136.2; AC-01..AC-04, AC-06, AC-08, AC-09, BR-02, BR-04, D-08, NFR-02, NFR-03), mounted
// through the real Editor (both presets) so the menus mount exactly as in the app. jsdom has no layout: positions
// are owed as manual evidence; here the roles, state, visibility rules, keyboard and the link entry point are proved.

vi.mock("mermaid", () => ({ default: { initialize: vi.fn(), render: vi.fn() } }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { dismiss: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() }) }));
vi.setConfig({ testTimeout: 30_000 });

afterEach(() => {
  cleanup();
  destroyKbEditors();
});

const TABLE = "| a | b |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n";
const MERMAID = "```mermaid\ngraph TD\nA-->B\n```\n";
const CODE = "```ts\nconst a = 1\n```\n";
const CALLOUT = "> [!NOTE]\n> look\n";

type Mounted = Awaited<ReturnType<typeof mountEditor>>;

async function mount(value: string, props: TestEditorProps = {}): Promise<Mounted> {
  return mountEditor(value, { preset: "base", ...props });
}
const kbProps = (): TestEditorProps => ({ preset: "kb", services: { attachments: fakeAttachments().service } });

function place(editor: TiptapEditor, make: (editor: TiptapEditor) => TextSelection | NodeSelection | CellSelection) {
  act(() => {
    editor.view.focus();
    fireEvent.focus(editor.view.dom);
    editor.view.dispatch(editor.state.tr.setSelection(make(editor)));
  });
}
const caret = (editor: TiptapEditor, pos: number) => place(editor, (e) => TextSelection.create(e.state.doc, pos));
function posOf(editor: TiptapEditor, name: string): number {
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    if (found === -1 && node.type.name === name) found = pos;
    return found === -1;
  });
  return found;
}

const toolbar = () => screen.findByRole("toolbar", { name: t.toolbarLabel });
const queryToolbar = () => screen.queryByRole("toolbar", { name: t.toolbarLabel });
const names = (bar: HTMLElement) => within(bar).queryAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent ?? "");
const button = (bar: HTMLElement, name: string | RegExp) => within(bar).getByRole("button", { name });
const press = (el: HTMLElement) => {
  fireEvent.mouseDown(el);
  fireEvent.click(el);
};

describe("visibility (AC-01, BR-02, BR-04)", () => {
  it("is a horizontal toolbar named 'Block tools' next to a text caret", async () => {
    const { editor } = await mount("hello world\n");
    caret(editor, 3);
    const bar = await toolbar();
    expect(bar).toHaveAttribute("aria-orientation", "horizontal");
    expect(bar).toHaveAttribute("data-ay-editor-dock", "floating");
    expect(bar).toHaveAttribute("data-ay-dock-context", "text");
  });

  it("never renders in a read-only editor", async () => {
    const { editor } = await mount("hello world\n", { readOnly: true });
    caret(editor, 3);
    await act(async () => {
      await new Promise((done) => setTimeout(done, DOCK_DEBOUNCE_MS + 60));
    });
    expect(queryToolbar()).toBeNull();
  });

  it("hides for a non-empty TextSelection and returns when it collapses", async () => {
    const { editor } = await mount("hello world\n");
    caret(editor, 3);
    await toolbar();
    place(editor, (e) => TextSelection.create(e.state.doc, 1, 6));
    await waitFor(() => expect(queryToolbar()).toBeNull());
    caret(editor, 4);
    await toolbar();
  });

  it("keeps the dock for a NodeSelection of a diagram and for a CellSelection (BR-04)", async () => {
    const diagram = await mount(MERMAID, kbProps());
    place(diagram.editor, (e) => NodeSelection.create(e.state.doc, posOf(e, "kbMermaid")));
    expect(await toolbar()).toHaveAttribute("data-ay-dock-context", "diagram");
    cleanup();
    const table = await mount(TABLE, kbProps());
    place(table.editor, (e) => CellSelection.create(e.state.doc, posOf(e, "tableCell")));
    expect(await toolbar()).toHaveAttribute("data-ay-dock-context", "table");
  });

  it("is hidden when the editor loses the focus", async () => {
    const { editor } = await mount("hello world\n");
    caret(editor, 3);
    await toolbar();
    act(() => {
      fireEvent.blur(editor.view.dom);
      editor.view.dom.blur();
    });
    await waitFor(() => expect(queryToolbar()).toBeNull());
  });
});

describe("typing and composing (AC-01)", () => {
  it("hides at once while typing, then comes back after the debounce", async () => {
    const { editor } = await mount("hello world\n");
    caret(editor, 3);
    const bar = await toolbar();
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText("x"));
    });
    expect(bar.style.visibility).toBe("hidden");
    await waitFor(() => expect(bar.style.visibility).not.toBe("hidden"), { timeout: 2000 });
  });

  it("does not re-render nor measure the block while composing, then settles after compositionend", async () => {
    let commits = 0;
    const { editor } = await mount("hello world\n", {
      menus: (e) => (
        <Profiler id="dock" onRender={() => (commits += 1)}>
          <EditorDock editor={e} />
        </Profiler>
      ),
    });
    caret(editor, 3);
    const bar = await toolbar();
    const block = editor.view.nodeDOM(0) as HTMLElement;
    const measure = vi.spyOn(block, "getBoundingClientRect");
    await act(async () => {
      await new Promise((done) => setTimeout(done, DOCK_DEBOUNCE_MS + 60));
    });
    const view = editor.view as unknown as { composing: boolean };
    act(() => {
      editor.view.dom.dispatchEvent(new Event("compositionstart"));
    });
    expect(view.composing).toBe(true);
    const before = commits;
    measure.mockClear();
    for (const ch of "あい") {
      act(() => {
        editor.view.dispatch(editor.state.tr.insertText(ch));
      });
      await act(async () => {
        await new Promise((done) => setTimeout(done, DOCK_DEBOUNCE_MS + 60));
      });
    }
    expect(commits).toBe(before);
    expect(measure).not.toHaveBeenCalled();
    expect(bar.style.visibility).toBe("hidden");
    act(() => {
      editor.view.dom.dispatchEvent(new Event("compositionend"));
      editor.view.dispatch(editor.state.tr.setMeta("x", 1));
    });
    await waitFor(() => expect(commits).toBeGreaterThan(before), { timeout: 2000 });
    await waitFor(() => expect(bar.style.visibility).not.toBe("hidden"));
  });
});

describe("format group (AC-02)", () => {
  it("offers Bold, Italic, Strikethrough, Inline code and Link; marks toggle aria-pressed and keep the caret", async () => {
    const { editor } = await mount("hello world\n");
    caret(editor, 3);
    const bar = await toolbar();
    expect(names(bar)).toEqual(expect.arrayContaining(["Bold", "Italic", "Strikethrough", "Inline code", "Link", "Turn into"]));
    const bold = button(bar, "Bold");
    expect(bold).toHaveAttribute("aria-pressed", "false");
    const down = fireEvent.mouseDown(bold);
    expect(down).toBe(false); // preventDefault: the press never takes the focus
    fireEvent.click(bold);
    await waitFor(() => expect(button(bar, "Bold")).toHaveAttribute("aria-pressed", "true"));
    expect(editor.state.selection.from).toBe(3);
    expect(editor.state.selection.empty).toBe(true);
  });

  it("Link is disabled with a reason without a link at a collapsed caret (the bubble owns adding)", async () => {
    const { editor } = await mount("hello world\n");
    caret(editor, 3);
    const link = button(await toolbar(), "Link");
    expect(link).toHaveAttribute("aria-disabled", "true");
    expect(link.getAttribute("title")).toBe(t.reasons.linkNeedsSelection);
  });
});

describe("Turn into menu (AC-02)", () => {
  it("is a menu button that opens a role=menu with radio items and converts the block", async () => {
    const { editor } = await mount("hello world\n");
    caret(editor, 3);
    const bar = await toolbar();
    const trigger = button(bar, t.turnInto);
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    press(trigger);
    const menu = await screen.findByRole("menu", { name: t.turnInto });
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(trigger.getAttribute("aria-controls")).toBe(menu.id);
    const labels = within(menu).getAllByRole("menuitemradio").map((i) => i.textContent);
    expect(labels).toEqual(["Text", "Heading 1", "Heading 2", "Heading 3", "Bulleted list", "Numbered list", "Task list", "Quote", "Code block", "Callout"]);
    expect(within(menu).getByRole("menuitemradio", { name: "Text" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: "Heading 2" }));
    expect(md(editor)).toContain("## hello world");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("Esc closes the menu and puts the focus back on its button", async () => {
    const { editor } = await mount("hello world\n");
    caret(editor, 3);
    const trigger = button(await toolbar(), t.turnInto);
    press(trigger);
    const menu = await screen.findByRole("menu");
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });
});

describe("empty paragraph: Insert (AC-03)", () => {
  it("offers the inserts of the preset and inserts the same block as the slash item", async () => {
    const { editor } = await mount("");
    place(editor, (e) => TextSelection.create(e.state.doc, 1));
    const bar = await toolbar();
    expect(names(bar)).toEqual(["Table", "Diagram", "Callout", "Divider", "Task list"]);
    press(button(bar, "Divider"));
    expect(md(editor)).toContain("---");
  });

  it("Image appears only with an upload service and insertAttachment (kb), never in base", async () => {
    const base = await mount("", { services: { upload: async () => "https://x/y.png" } });
    place(base.editor, (e) => TextSelection.create(e.state.doc, 1));
    expect(names(await toolbar())).not.toContain("Image");
    cleanup();
    const noUpload = await mount("", { preset: "kb" });
    place(noUpload.editor, (e) => TextSelection.create(e.state.doc, 1));
    expect(names(await toolbar())).not.toContain("Image");
    cleanup();
    const withUpload = await mount("", kbProps());
    place(withUpload.editor, (e) => TextSelection.create(e.state.doc, 1));
    expect(names(await toolbar())).toContain("Image");
  });
});

describe("callout (AC-03)", () => {
  it("changes the kind from the Callout kind menu", async () => {
    const { editor } = await mount(CALLOUT, kbProps());
    caret(editor, posOf(editor, "kbCallout") + 3);
    const bar = await toolbar();
    const trigger = button(bar, t.calloutKind);
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    press(trigger);
    const menu = await screen.findByRole("menu", { name: t.calloutKind });
    expect(within(menu).getAllByRole("menuitemradio").map((i) => i.textContent)).toEqual(["Note", "Tip", "Important", "Warning", "Caution"]);
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: "Warning" }));
    expect(md(editor)).toContain("[!WARNING]");
  });
});

describe("blocks (AC-04)", () => {
  // ALY-137.3 (AC-04): the table tools; their states and reasons are proved in menus-table.test.tsx.
  it("table: label first, the row, column and alignment tools and Delete table, no Turn into nor Delete block", async () => {
    const { editor } = await mount(TABLE, kbProps());
    caret(editor, posOf(editor, "tableCell") + 2);
    const bar = await toolbar();
    expect(within(bar).getByText("Table")).toBeInTheDocument();
    expect(bar.firstElementChild).toHaveAttribute("data-ay-dock-label");
    expect(names(bar)).toEqual([
      t.table.addRowBefore, t.table.addRowAfter, t.table.deleteRow, t.table.headerRow,
      t.table.addColumnBefore, t.table.addColumnAfter, t.table.deleteColumn,
      t.align.left, t.align.center, t.align.right, t.align.none,
      t.table.deleteTable,
    ]);
    press(button(bar, t.table.addRowAfter));
    expect(md(editor).split("\n").filter((l) => l.startsWith("|")).length).toBeGreaterThan(4);
  });

  it("diagram: label and Delete block that removes it", async () => {
    const { editor } = await mount(MERMAID, kbProps());
    place(editor, (e) => NodeSelection.create(e.state.doc, posOf(e, "kbMermaid")));
    const bar = await toolbar();
    expect(within(bar).getByText("Diagram")).toBeInTheDocument();
    press(button(bar, t.deleteBlock));
    expect(posOf(editor, "kbMermaid")).toBe(-1);
  });

  it("code block: label, Turn into and Delete block", async () => {
    const { editor } = await mount(CODE, kbProps());
    caret(editor, posOf(editor, "codeBlock") + 3);
    const bar = await toolbar();
    expect(within(bar).getByText("Code block")).toBeInTheDocument();
    expect(names(bar)).toEqual([t.turnInto, t.deleteBlock]);
  });
});

describe("keyboard (AC-08, NFR-02)", () => {
  it("roving tabindex: one button at 0; arrows, Home and End move among enabled buttons; Esc returns to the editor", async () => {
    const { editor } = await mount("hello world\n");
    caret(editor, 3);
    const bar = await toolbar();
    const items = () => within(bar).getAllByRole("button");
    expect(items().filter((b) => b.getAttribute("tabindex") === "0")).toHaveLength(1);
    expect(items().filter((b) => b.getAttribute("tabindex") === "-1").length).toBe(items().length - 1);
    act(() => button(bar, "Bold").focus());
    fireEvent.keyDown(bar, { key: "ArrowRight" });
    expect(document.activeElement).toBe(button(bar, "Italic"));
    expect(button(bar, "Italic")).toHaveAttribute("tabindex", "0");
    expect(button(bar, "Bold")).toHaveAttribute("tabindex", "-1");
    fireEvent.keyDown(bar, { key: "End" });
    expect(document.activeElement).toBe(button(bar, t.turnInto));
    fireEvent.keyDown(bar, { key: "ArrowRight" });
    expect(document.activeElement).toBe(button(bar, "Bold"));
    fireEvent.keyDown(bar, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(button(bar, t.turnInto));
    fireEvent.keyDown(bar, { key: "Home" });
    expect(document.activeElement).toBe(button(bar, "Bold"));
    fireEvent.keyDown(bar, { key: "Escape" });
    expect(document.activeElement).toBe(editor.view.dom);
    expect(editor.state.selection.from).toBe(3);
  });

  it("Alt+F10 from the editor moves the focus to the roving button of the dock", async () => {
    const { editor } = await mount("hello world\n");
    caret(editor, 3);
    const bar = await toolbar();
    act(() => {
      editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", altKey: true, bubbles: true, cancelable: true }));
    });
    expect(bar.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toHaveAttribute("tabindex", "0");
  });

  it("Alt+F10 reaches a dock that is hidden while typing", async () => {
    const { editor } = await mount("hello world\n");
    caret(editor, 3);
    const bar = await toolbar();
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText("x"));
    });
    expect(bar.style.visibility).toBe("hidden");
    act(() => {
      editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", altKey: true, bubbles: true, cancelable: true }));
    });
    expect(bar.style.visibility).not.toBe("hidden");
    expect(bar.contains(document.activeElement)).toBe(true);
  });

  it("skips aria-disabled buttons in the roving order", async () => {
    const { editor } = await mount("hello world\n");
    caret(editor, 3);
    const bar = await toolbar();
    act(() => button(bar, "Strikethrough").focus());
    fireEvent.keyDown(bar, { key: "ArrowRight" });
    fireEvent.keyDown(bar, { key: "ArrowRight" });
    // Inline code, then Link (disabled at a collapsed caret) is skipped: Turn into.
    expect(document.activeElement).toBe(button(bar, t.turnInto));
  });
});

describe("Escape from the editor with the dock visible (no regression of onEscape)", () => {
  it("still reaches the editor's onEscape exactly once", async () => {
    const onEscape = vi.fn();
    const { editor } = await mount("hello world\n", { onEscape });
    caret(editor, 3);
    await toolbar();
    act(() => {
      editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onEscape).toHaveBeenCalledTimes(1);
  });
});

describe("link entry point (AC-06, AC-09)", () => {
  const LINKED = "see [docs](https://example.com/a) now\n";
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

  async function openLinkInput() {
    const { editor } = await mount(LINKED);
    caret(editor, 7);
    const bar = await toolbar();
    const link = button(bar, "Link");
    expect(link).toHaveAttribute("aria-pressed", "true");
    press(link);
    const input = await screen.findByRole("textbox", { name: /link/i });
    return { editor, input: input as HTMLInputElement };
  }

  it.each(BAD)("refuses %j and keeps the link", async (href) => {
    const { editor, input } = await openLinkInput();
    expect(input).toHaveAttribute("maxlength", "2048");
    fireEvent.change(input, { target: { value: href } });
    fireEvent.submit(input.closest("form")!);
    expect(await screen.findByRole("alert")).toHaveTextContent(t.link.invalid);
    expect(md(editor)).toContain("(https://example.com/a)");
    expect(md(editor)).not.toMatch(/evil|alert/);
  });

  it("applies a valid address through the shared command, and Remove link clears it", async () => {
    const { editor, input } = await openLinkInput();
    expect(input.value).toBe("https://example.com/a");
    fireEvent.change(input, { target: { value: "https://example.org/b" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(md(editor)).toContain("(https://example.org/b)"));
    // The input gives the focus back to the editor a moment after the change; the menu acts on that selection.
    await waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
    const bar = await toolbar();
    press(button(bar, "Link"));
    fireEvent.click(await screen.findByRole("button", { name: t.formatItems.removeLink }));
    expect(md(editor)).not.toContain("example.org");
  });

  it("Esc in the input closes it and returns to the editor", async () => {
    const { editor, input } = await openLinkInput();
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("textbox", { name: /link/i })).toBeNull());
    expect(document.activeElement).toBe(editor.view.dom);
  });
});

describe("per-preset matrix through the mounted UI (AC-12)", () => {
  function Plain({ content }: { content: string }): ReactElement {
    const editor = useEditor({ extensions: [StarterKit.configure({ link: false } as never)], content });
    return (
      <>
        <EditorContent editor={editor} />
        {editor ? <EditorDock editor={editor} /> : null}
      </>
    );
  }

  it("a minimal schema shows only what it supports (no Link, no callout, no table)", async () => {
    render(<Plain content="<p>hello world</p>" />);
    await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull());
    const view = document.querySelector(".ProseMirror") as HTMLElement & { editor?: TiptapEditor };
    const editor = (view as unknown as { editor: TiptapEditor }).editor;
    caret(editor, 3);
    const bar = await toolbar();
    expect(names(bar)).toEqual(["Bold", "Italic", "Strikethrough", "Inline code", "Turn into"]);
    press(button(bar, t.turnInto));
    const menu = await screen.findByRole("menu");
    const labels = within(menu).getAllByRole("menuitemradio").map((i) => i.textContent);
    expect(labels).not.toContain("Callout");
    expect(labels).toContain("Quote");
  });

  it("base and kb both mount the dock; the base preset has no Image insert", async () => {
    const base = await mount("");
    place(base.editor, (e) => TextSelection.create(e.state.doc, 1));
    expect(names(await toolbar())).toEqual(["Table", "Diagram", "Callout", "Divider", "Task list"]);
    cleanup();
    const kb = await mount("", kbProps());
    place(kb.editor, (e) => TextSelection.create(e.state.doc, 1));
    expect(names(await toolbar())).toEqual(["Table", "Diagram", "Image", "Callout", "Divider", "Task list"]);
  });
});

describe("variant hook for the phone task", () => {
  it("accepts variant and tags the toolbar with it", async () => {
    const { editor } = await mount("hello\n", {
      menus: (e) => <EditorDock editor={e} variant="floating" />,
    });
    caret(editor, 2);
    expect(await toolbar()).toHaveAttribute("data-ay-editor-dock", "floating");
  });
});

describe("Esc inside a Dialog hosting the editor (dock is not a dismissable layer)", () => {
  async function mountInDialog() {
    const onOpenChange = vi.fn();
    const onEscape = vi.fn();
    let editor: TiptapEditor | null = null;
    render(
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogTitle>Edit</DialogTitle>
          <DialogDescription>Edit the text</DialogDescription>
          <V2Editor value={"hello world\n"} preset="base" onEscape={onEscape} onEditorReady={(e) => (editor = e)} />
        </DialogContent>
      </Dialog>,
    );
    await waitFor(() => expect(editor).not.toBeNull());
    return { editor: editor as unknown as TiptapEditor, onOpenChange, onEscape };
  }

  it("Esc pressed in the editor closes the Dialog while the dock is visible", async () => {
    const { editor, onOpenChange } = await mountInDialog();
    caret(editor, 3);
    await toolbar();
    act(() => {
      editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("Esc pressed in the dock returns to the editor and does not close the Dialog", async () => {
    const { editor, onOpenChange } = await mountInDialog();
    caret(editor, 3);
    const bar = await toolbar();
    act(() => button(bar, "Bold").focus());
    act(() => {
      button(bar, "Bold").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(editor.view.dom);
    expect(editor.state.selection.from).toBe(3);
  });
});

describe("stuck menus and the link input", () => {
  const TWO = "first\n\nsecond\n";

  it("closes the Turn into menu when the focus goes back to the editor", async () => {
    const { editor } = await mount("hello world\n");
    caret(editor, 3);
    press(button(await toolbar(), t.turnInto));
    await screen.findByRole("menu");
    act(() => editor.view.focus());
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("closes the menu on an outside press", async () => {
    const { editor } = await mount("hello world\n");
    caret(editor, 3);
    press(button(await toolbar(), t.turnInto));
    await screen.findByRole("menu");
    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("closes the menu when the caret moves to another block", async () => {
    const { editor } = await mount(TWO);
    caret(editor, 3);
    press(button(await toolbar(), t.turnInto));
    await screen.findByRole("menu");
    caret(editor, editor.state.doc.content.size - 2);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("closes the link input when the focus leaves the dock", async () => {
    const { editor } = await mount("see [docs](https://example.com/a) now\n");
    caret(editor, 7);
    press(button(await toolbar(), "Link"));
    await screen.findByRole("textbox", { name: /link/i });
    act(() => editor.view.focus());
    await waitFor(() => expect(screen.queryByRole("textbox", { name: /link/i })).toBeNull());
  });
});

describe("slash menu and the menu keyboard", () => {
  it("hides the dock while the slash menu is open", async () => {
    const { editor } = await mount("");
    place(editor, (e) => TextSelection.create(e.state.doc, 1));
    await toolbar();
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText("/"));
    });
    await waitFor(() => expect(queryToolbar()).toBeNull(), { timeout: 2000 });
  });

  async function openTurnInto() {
    const { editor } = await mount("hello world\n");
    caret(editor, 3);
    const trigger = button(await toolbar(), t.turnInto);
    press(trigger);
    const menu = await screen.findByRole("menu");
    return { editor, trigger, menu };
  }

  it("ArrowDown/ArrowUp/Home/End move among items; Enter and Space activate", async () => {
    const { editor, menu } = await openTurnInto();
    const items = () => within(menu).getAllByRole("menuitemradio");
    expect(document.activeElement).toBe(items()[0]); // the checked one: Text
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items()[1]);
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement).toBe(items()[0]);
    fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(items()[items().length - 1]);
    fireEvent.keyDown(menu, { key: "Home" });
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Enter" });
    expect(md(editor)).toContain("# hello world");
  });

  it("Space activates the focused item", async () => {
    const { editor, menu } = await openTurnInto();
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: " " });
    expect(md(editor)).toContain("## hello world");
  });

  it("Tab closes the menu and puts the focus back on its button", async () => {
    const { trigger, menu } = await openTurnInto();
    fireEvent.keyDown(menu, { key: "Tab" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });
});

describe("insert parity with the slash items (AC-03)", () => {
  it.each([
    ["Table", "table"],
    ["Callout", "callout"],
    ["Diagram", "mermaid"],
    ["Task list", "taskList"],
    ["Divider", "divider"],
  ])("%s equals the slash output", async (label, slashId) => {
    const { editor } = await mount("", kbProps());
    place(editor, (e) => TextSelection.create(e.state.doc, 1));
    press(button(await toolbar(), label));
    if (label === "Table") {
      // ALY-137.3 (AC-03): the Table insert asks the size picker, which opens on 3 x 3; Enter takes it.
      const picker = await screen.findByRole("dialog", { name: t.tablePicker.label });
      const cell = within(picker).getByRole("button", { name: t.tablePicker.size(3, 3) });
      await waitFor(() => expect(cell).toHaveFocus());
      fireEvent.keyDown(cell, { key: "Enter" });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: t.tablePicker.label })).toBeNull());
    }
    const viaDock = md(editor);
    const slash = makeKbEditor({ content: "", services: { attachments: fakeAttachments().service } });
    slash.commands.setTextSelection(1);
    runSlashItem(slash, { from: 1, to: 1 }, slashId as never);
    expect(viaDock).toBe(md(slash));
    expect(viaDock.trim()).not.toBe("");
  });
});
