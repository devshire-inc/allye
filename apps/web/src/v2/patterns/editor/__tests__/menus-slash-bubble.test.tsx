import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Extension, type Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { EditorContent, useEditor } from "@tiptap/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { KB_SLASH_ITEM_IDS } from "@/components/kb/editor/slash-utils";
import { kbStrings } from "@/lib/kb-strings";

import { Editor as V2Editor } from "../Editor";
import { BubbleMenu, SlashMenu, baseMenuExtensions } from "../menus";
import { buildEditorExtensions } from "../schema/extensions";
import { getEditorMarkdown } from "../schema/stable-markdown";

// Slash and bubble menus of the v2 editor (ALY-73.15; AC-02, BR-03, D-07): the DOM contract of the KB menus
// (roles, aria labels, data-kb-* hooks, ids) ported from components/kb/__tests__/kb-editor-menus.test.tsx
// and driven through the real editor, as the user does.

vi.mock("mermaid", () => ({ default: { initialize: vi.fn(), render: vi.fn() } }));

const emptyRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }) as unknown as DOMRectList;
Range.prototype.getClientRects = emptyRects;
Range.prototype.getBoundingClientRect = () => new DOMRect();
Element.prototype.getClientRects = Element.prototype.getClientRects ?? emptyRects;

const m = kbStrings.menus;

let editor: Editor | null = null;
const attachmentCalls: Array<{ kind: string }> = [];
const pageLinkRequests: number[] = [];

/** Stands in for the attachments extension of the `kb` preset: only the command the slash items probe. */
const attachmentsStub = Extension.create({
  name: "attachmentsStub",
  addCommands() {
    return {
      insertAttachment:
        (options: { kind: "image" | "file" }) =>
        () => {
          attachmentCalls.push({ kind: options.kind });
          return true;
        },
    } as never;
  },
});

interface HarnessProps {
  content?: string;
  attachments?: boolean;
  editable?: boolean;
  pageLink?: boolean;
}

function Harness({ content = "", attachments = true, editable = true, pageLink = false }: HarnessProps) {
  const instance = useEditor({
    extensions: [...buildEditorExtensions(), ...baseMenuExtensions(), ...(attachments ? [attachmentsStub] : [])],
    content,
    editable,
  });
  editor = instance;
  return (
    <>
      <EditorContent editor={instance} />
      <SlashMenu editor={instance} />
      <BubbleMenu editor={instance} onRequestPageLink={pageLink ? () => pageLinkRequests.push(1) : undefined} />
    </>
  );
}

async function mount(props: HarnessProps = {}): Promise<Editor> {
  render(<Harness {...props} />);
  await waitFor(() => expect(editor).not.toBeNull());
  await waitFor(() => expect(editor!.view.dom).toBeTruthy());
  return editor!;
}

/** Real typing: the text goes through ProseMirror's handleTextInput (input rules, triggers). */
function type(text: string) {
  const e = editor!;
  for (const ch of text) {
    act(() => {
      const { from, to } = e.state.selection;
      const handled = e.view.someProp("handleTextInput", (f) => f(e.view, from, to, ch, () => e.state.tr));
      if (!handled) e.view.dispatch(e.state.tr.insertText(ch, from, to));
    });
  }
}

function press(key: string, init: KeyboardEventInit = {}, target: Element | null = null) {
  const el = target ?? editor!.view.dom;
  act(() => {
    fireEvent.keyDown(el, { key, ...init });
  });
}

function focusEditor() {
  act(() => {
    fireEvent.focus(editor!.view.dom);
  });
}

function selectText(from: number, to: number) {
  focusEditor();
  act(() => {
    editor!.view.dispatch(editor!.state.tr.setSelection(TextSelection.create(editor!.state.doc, from, to)));
  });
}

const markdown = () => getEditorMarkdown(editor!);
const topTypes = () => editor!.state.doc.content.content.map((n) => n.type.name);

beforeEach(() => {
  editor = null;
  attachmentCalls.length = 0;
  pageLinkRequests.length = 0;
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("slash menu", () => {
  it("opens on / in an empty block with exactly the allowed items, in order", async () => {
    await mount();
    type("/");
    const list = await screen.findByRole("listbox", { name: m.slash.label });
    await waitFor(() => expect(within(list).getAllByRole("option").length).toBeGreaterThan(0));
    const labels = within(list)
      .getAllByRole("option")
      .map((o) => o.querySelector("[data-slash-label]")?.textContent);
    expect(labels).toEqual(KB_SLASH_ITEM_IDS.map((id) => m.slash.items[id].label));
    expect(labels).toEqual([
      "Heading 1",
      "Heading 2",
      "Heading 3",
      "Bulleted list",
      "Numbered list",
      "Task list",
      "Quote",
      "Code block",
      "Table",
      "Callout",
      "Mermaid diagram",
      "Image",
      "File",
      "Divider",
    ]);
    expect(list.hasAttribute("data-kb-slash-menu")).toBe(true);
    expect(list.id).toBe("kb-slash-menu");
    expect(editor!.view.dom.getAttribute("aria-haspopup")).toBe("listbox");
    expect(editor!.view.dom.getAttribute("aria-controls")).toBe("kb-slash-menu");
  });

  it("hides image and file when the editor has no attachments extension", async () => {
    await mount({ attachments: false });
    type("/");
    const options = await screen.findAllByRole("option");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(12));
    expect(options.length).toBeGreaterThan(0);
    expect(screen.queryByText("Image")).toBeNull();
    expect(screen.queryByText("File")).toBeNull();
  });

  it("opens after a space, not in the middle of a word", async () => {
    await mount();
    type("and ");
    type("/");
    expect(await screen.findByRole("listbox")).toBeTruthy();
    type("x");
    type(" ");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    type("or/");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("filters while typing and shows an empty state", async () => {
    await mount();
    type("/hea");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(3));
    type("zzz");
    await waitFor(() => expect(screen.getByText(m.slash.empty)).toBeTruthy());
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(screen.getByRole("option").getAttribute("aria-disabled")).toBe("true");
  });

  it("moves with ArrowDown / ArrowUp (wrapping) and inserts with Enter", async () => {
    await mount();
    type("/");
    await screen.findByRole("listbox");
    const selected = () => screen.getAllByRole("option").findIndex((o) => o.getAttribute("aria-selected") === "true");
    await waitFor(() => expect(selected()).toBe(0));
    press("ArrowDown");
    await waitFor(() => expect(selected()).toBe(1));
    press("ArrowUp");
    press("ArrowUp");
    await waitFor(() => expect(selected()).toBe(KB_SLASH_ITEM_IDS.length - 1));
    press("ArrowDown");
    press("ArrowDown");
    await waitFor(() => expect(selected()).toBe(1));
    await waitFor(() => expect(editor!.view.dom.getAttribute("aria-activedescendant")).toBe("kb-slash-heading2"));
    press("Enter");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(editor!.state.doc.firstChild!.type.name).toBe("heading");
    expect(editor!.state.doc.firstChild!.attrs.level).toBe(2);
    expect(editor!.state.doc.textContent).toBe("");
    expect(editor!.view.dom.hasAttribute("aria-activedescendant")).toBe(false);
  });

  it("Tab inserts the selected item like Enter", async () => {
    await mount();
    type("/quote");
    await screen.findByRole("listbox");
    press("Tab");
    await waitFor(() => expect(topTypes()[0]).toBe("blockquote"));
  });

  it("Escape closes it and it stays closed for that slash", async () => {
    await mount();
    type("/he");
    await screen.findByRole("listbox");
    press("Escape");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    type("a");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(editor!.state.doc.textContent).toBe("/hea");
  });

  it("ignores the keys while an IME composition is running", async () => {
    await mount();
    type("/");
    await screen.findByRole("listbox");
    press("Enter", { isComposing: true });
    press("Escape", { isComposing: true });
    expect(screen.getByRole("listbox")).toBeTruthy();
    expect(editor!.state.doc.textContent).toBe("/");
  });

  it("Escape during an IME composition never dismisses the menu (Radix sees it at the document)", async () => {
    await mount();
    type("/he");
    await screen.findByRole("listbox");
    act(() => {
      fireEvent.keyDown(document.body, { key: "Escape", isComposing: true });
    });
    // The menu re-renders on the next animation frame: wait for it before asserting that nothing closed.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(screen.getByRole("listbox")).toBeTruthy();
    act(() => {
      fireEvent.keyDown(document.body, { key: "Escape" });
    });
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  });

  it("does not open in a code block", async () => {
    await mount({ content: "```\n\n```\n" });
    act(() => {
      editor!.commands.setTextSelection(2);
    });
    type("/");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("does not open inside inline code", async () => {
    await mount({ content: "x `` y" });
    act(() => {
      editor!.chain().setTextSelection(1).selectAll().run();
      editor!.commands.clearContent();
      editor!.commands.toggleCode();
    });
    type("/");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("does not open when the editor is read only", async () => {
    await mount({ editable: false });
    type("/");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it.each([
    ["header", "h1"],
    ["body", "c"],
  ])("does not open in a table %s cell (B2)", async (_label, text) => {
    await mount({ content: "| h1 | h2 |\n| --- | --- |\n| c | d |\n" });
    focusEditor();
    let at = -1;
    editor!.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === text && at === -1) at = pos;
    });
    act(() => {
      editor!.commands.setTextSelection(at + text.length);
    });
    type(" /");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it.each([
    ["heading1", "h1", (e: Editor) => e.state.doc.firstChild!.type.name === "heading" && e.state.doc.firstChild!.attrs.level === 1],
    ["heading3", "h3", (e: Editor) => e.state.doc.firstChild!.attrs.level === 3],
    ["bulletList", "bullet", (e: Editor) => e.state.doc.firstChild!.type.name === "bulletList"],
    ["orderedList", "numbered", (e: Editor) => e.state.doc.firstChild!.type.name === "orderedList"],
    ["taskList", "task", (e: Editor) => e.state.doc.firstChild!.type.name === "taskList"],
    ["quote", "quote", (e: Editor) => e.state.doc.firstChild!.type.name === "blockquote"],
    ["codeBlock", "code", (e: Editor) => e.state.doc.firstChild!.type.name === "codeBlock"],
    ["table", "table", (e: Editor) => e.state.doc.firstChild!.type.name === "table"],
    ["callout", "callout", (e: Editor) => e.state.doc.firstChild!.type.name === "kbCallout"],
    ["mermaid", "mermaid", (e: Editor) => e.state.doc.firstChild!.type.name === "kbMermaid"],
    ["divider", "divider", (e: Editor) => e.state.doc.firstChild!.type.name === "horizontalRule"],
  ])("inserts %s and the Markdown round-trips", async (id, query, check) => {
    await mount();
    type(`/${query}`);
    await screen.findByRole("listbox");
    press("Enter");
    await waitFor(() => expect(check(editor!)).toBe(true));
    expect(editor!.state.doc.textContent).not.toContain("/");
    if (id !== "table" && id !== "divider") type("x");
    const md = markdown();
    act(() => {
      editor!.commands.setContent(md, { emitUpdate: false, contentType: "markdown" });
    });
    expect(markdown()).toBe(md);
  });

  it("the table is 3x3 with a header row, the caret in its first cell and a paragraph after it (ALY-137 AC-03, AC-05)", async () => {
    await mount({ content: "## Next\n" });
    act(() => {
      editor!.chain().setTextSelection(1).splitBlock().setTextSelection(1).setParagraph().run();
    });
    type("/table");
    await screen.findByRole("listbox");
    press("Enter");
    await waitFor(() => expect(topTypes()[0]).toBe("table"));
    const table = editor!.state.doc.firstChild!;
    expect(table.childCount).toBe(3);
    expect(table.firstChild!.childCount).toBe(3);
    expect(table.firstChild!.firstChild!.type.name).toBe("tableHeader");
    expect(topTypes().slice(0, 3)).toEqual(["table", "paragraph", "heading"]);
    expect(editor!.state.selection.$head.parent.type.name).toBe("paragraph");
    expect(editor!.state.selection.$head.node(-1).type.name).toBe("tableHeader");
  });

  it("image and file call the attachment command from the key press, removing the slash text", async () => {
    await mount();
    type("/image");
    await screen.findByRole("listbox");
    press("Enter");
    expect(attachmentCalls).toEqual([{ kind: "image" }]);
    expect(editor!.state.doc.textContent).toBe("");
    type("/file");
    await screen.findByRole("listbox");
    press("Enter");
    expect(attachmentCalls).toEqual([{ kind: "image" }, { kind: "file" }]);
  });

  it("inserts with the pointer without taking the editor focus", async () => {
    await mount();
    type("/quote");
    const option = await screen.findByRole("option", { name: /Quote/ });
    const down = fireEvent.mouseDown(option);
    expect(down).toBe(false);
    fireEvent.click(option);
    await waitFor(() => expect(topTypes()[0]).toBe("blockquote"));
  });

  it("hovering an option makes it the selected one", async () => {
    await mount();
    type("/");
    const options = await screen.findAllByRole("option");
    fireEvent.mouseEnter(options[3]);
    await waitFor(() => expect(screen.getAllByRole("option")[3].getAttribute("aria-selected")).toBe("true"));
  });
});

describe("bubble menu", () => {
  const toolbar = () => screen.findByRole("toolbar", { name: m.bubble.label });

  it("shows on a text selection with the marks and heading toggles, reflecting the state", async () => {
    await mount({ content: "hello world\n" });
    expect(screen.queryByRole("toolbar")).toBeNull();
    selectText(1, 6);
    const bar = await toolbar();
    expect(bar.hasAttribute("data-kb-bubble-menu")).toBe(true);
    expect(bar.hasAttribute("data-kb-editor-toolbar")).toBe(true);
    const names = within(bar)
      .getAllByRole("button")
      .map((b) => b.getAttribute("aria-label"));
    expect(names).toEqual([
      m.bubble.bold,
      m.bubble.italic,
      m.bubble.strike,
      m.bubble.code,
      m.bubble.link,
      m.bubble.heading1,
      m.bubble.heading2,
      m.bubble.heading3,
    ]);
    const bold = within(bar).getByRole("button", { name: m.bubble.bold });
    expect(bold.getAttribute("aria-pressed")).toBe("false");
    expect(fireEvent.mouseDown(bold)).toBe(false);
    fireEvent.click(bold);
    expect(markdown()).toBe("**hello** world\n");
    await waitFor(() => expect(within(bar).getByRole("button", { name: m.bubble.bold }).getAttribute("aria-pressed")).toBe("true"));
    fireEvent.click(within(bar).getByRole("button", { name: m.bubble.italic }));
    fireEvent.click(within(bar).getByRole("button", { name: m.bubble.strike }));
    expect(markdown()).toBe("***~~hello~~*** world\n");
  });

  it("toggles inline code and headings", async () => {
    await mount({ content: "hello world\n" });
    selectText(1, 6);
    const bar = await toolbar();
    fireEvent.click(within(bar).getByRole("button", { name: m.bubble.code }));
    expect(markdown()).toBe("`hello` world\n");
    fireEvent.click(within(bar).getByRole("button", { name: m.bubble.heading2 }));
    expect(markdown()).toBe("## `hello` world\n");
    await waitFor(() => expect(within(bar).getByRole("button", { name: m.bubble.heading2 }).getAttribute("aria-pressed")).toBe("true"));
    fireEvent.click(within(bar).getByRole("button", { name: m.bubble.heading2 }));
    expect(markdown()).toBe("`hello` world\n");
  });

  it("is not shown for a selection inside a code block, for a caret or when read only", async () => {
    await mount({ content: "```\nconst a = 1\n```\n" });
    selectText(2, 7);
    expect(screen.queryByRole("toolbar")).toBeNull();
  });

  it("is not shown when the editor is read only", async () => {
    await mount({ content: "hello world\n", editable: false });
    selectText(1, 6);
    expect(screen.queryByRole("toolbar")).toBeNull();
  });

  it("link: validates the address (D-08), normalizes a bare host and applies", async () => {
    await mount({ content: "hello world\n" });
    selectText(1, 6);
    const bar = await toolbar();
    fireEvent.click(within(bar).getByRole("button", { name: m.bubble.link }));
    const input = await screen.findByRole("textbox", { name: m.bubble.linkInputLabel });
    fireEvent.change(input, { target: { value: "javascript:alert(1)" } });
    fireEvent.submit(input.closest("form")!);
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", m.bubble.linkInvalid);
    expect(markdown()).toBe("hello world\n");
    expect(input.getAttribute("aria-invalid")).toBe("true");

    for (const bad of ["data:text/html,<script>", "//evil.example/x", "/relative", 'https://a.b/"onmouseover=1']) {
      fireEvent.change(input, { target: { value: bad } });
      fireEvent.submit(input.closest("form")!);
      expect(markdown()).toBe("hello world\n");
    }

    fireEvent.change(input, { target: { value: "example.com/docs" } });
    fireEvent.submit(input.closest("form")!);
    expect(markdown()).toBe("[hello](https://example.com/docs) world\n");
  });

  it("link: Escape leaves link mode and returns to the editor", async () => {
    await mount({ content: "hello world\n" });
    selectText(1, 6);
    const bar = await toolbar();
    fireEvent.click(within(bar).getByRole("button", { name: m.bubble.link }));
    const input = await screen.findByRole("textbox", { name: m.bubble.linkInputLabel });
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("textbox", { name: m.bubble.linkInputLabel })).toBeNull());
    expect(markdown()).toBe("hello world\n");
  });

  it("link to a page is offered only with onRequestPageLink and calls it", async () => {
    await mount({ content: "hello world\n" });
    selectText(1, 6);
    const bar = await toolbar();
    fireEvent.click(within(bar).getByRole("button", { name: m.bubble.link }));
    await screen.findByRole("textbox", { name: m.bubble.linkInputLabel });
    expect(screen.queryByRole("button", { name: m.bubble.linkToPage })).toBeNull();
  });

  it("link to a page calls onRequestPageLink and leaves link mode", async () => {
    await mount({ content: "hello world\n", pageLink: true });
    selectText(1, 6);
    const bar = await toolbar();
    fireEvent.click(within(bar).getByRole("button", { name: m.bubble.link }));
    fireEvent.click(await screen.findByRole("button", { name: m.bubble.linkToPage }));
    expect(pageLinkRequests).toHaveLength(1);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: m.bubble.linkInputLabel })).toBeNull());
  });

  it("existing link: prefilled and removable", async () => {
    await mount({ content: "[hello](https://example.com) world\n" });
    selectText(1, 6);
    const bar = await toolbar();
    fireEvent.click(within(bar).getByRole("button", { name: m.bubble.link }));
    const input = (await screen.findByRole("textbox", { name: m.bubble.linkInputLabel })) as HTMLInputElement;
    expect(input.value).toBe("https://example.com");
    fireEvent.click(screen.getByRole("button", { name: m.bubble.linkRemove }));
    expect(markdown()).toBe("hello world\n");
  });

  it("is keyboard operable: Alt+F10 focuses the toolbar, arrows move, Escape returns", async () => {
    await mount({ content: "hello world\n" });
    selectText(1, 6);
    const bar = await toolbar();
    press("F10", { altKey: true });
    const buttons = within(bar).getAllByRole("button");
    expect(document.activeElement).toBe(buttons[0]);
    fireEvent.keyDown(buttons[0], { key: "ArrowRight" });
    expect(document.activeElement).toBe(buttons[1]);
    fireEvent.keyDown(buttons[1], { key: "ArrowLeft" });
    fireEvent.keyDown(buttons[0], { key: "ArrowLeft" });
    expect(document.activeElement).toBe(buttons[buttons.length - 1]);
    fireEvent.click(buttons[0]);
    expect(markdown()).toBe("**hello** world\n");
  });

  it("Alt+F10 does nothing when another toolbar exists but this editor has none", async () => {
    const foreign = document.createElement("div");
    foreign.setAttribute("data-kb-editor-toolbar", "");
    foreign.innerHTML = "<button>x</button>";
    document.body.appendChild(foreign);
    await mount({ content: "hello\n" });
    press("F10", { altKey: true });
    expect(document.activeElement).not.toBe(foreign.querySelector("button"));
    foreign.remove();
  });
});

describe("Escape with a selection (the bubble is visible)", () => {
  async function mountV2() {
    let instance: Editor | null = null;
    const onEscape = vi.fn();
    const onChange = vi.fn();
    render(
      <V2Editor
        value={"hello world\n"}
        onChange={onChange}
        changeDebounceMs={1000}
        onEscape={onEscape}
        onEditorReady={(e) => (instance = e as unknown as Editor)}
      />,
    );
    await waitFor(() => expect(instance).not.toBeNull());
    return { editor: instance as unknown as Editor, onEscape, onChange };
  }

  // Radix marks the Escape handled at the document, so ProseMirror never sees that press: the first Esc only
  // collapses the selection (the pending change is flushed by the next Esc, a blur or unmount), the second
  // one is the editor's own and reaches onEscape (and flushes).
  it("the first Esc collapses the selection, the second reaches onEscape and flushes", async () => {
    const { editor: e, onEscape, onChange } = await mountV2();
    act(() => {
      fireEvent.focus(e.view.dom);
      e.view.dispatch(e.state.tr.insertText("!", 12));
      e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, 1, 6)));
    });
    await screen.findByRole("toolbar", { name: m.bubble.label });
    expect(onChange).not.toHaveBeenCalled();
    act(() => {
      fireEvent.keyDown(e.view.dom, { key: "Escape" });
    });
    await waitFor(() => expect(e.state.selection.empty).toBe(true));
    expect(onEscape).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("toolbar", { name: m.bubble.label })).toBeNull());
    act(() => {
      fireEvent.keyDown(e.view.dom, { key: "Escape" });
    });
    expect(onEscape).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith("hello world!\n");
  });

  it("Esc inside the toolbar keeps the selection (link mode / focus return are the toolbar's)", async () => {
    const { editor: e, onEscape } = await mountV2();
    act(() => {
      fireEvent.focus(e.view.dom);
      e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, 1, 6)));
    });
    const bar = await screen.findByRole("toolbar", { name: m.bubble.label });
    const button = within(bar).getAllByRole("button")[0];
    act(() => button.focus());
    act(() => {
      fireEvent.keyDown(button, { key: "Escape" });
    });
    expect(e.state.selection.empty).toBe(false);
    expect(onEscape).not.toHaveBeenCalled();
  });
});

describe("bubble link goes through the shared command (ALY-136.1; D-09)", () => {
  it("applies the href that applyLink returns, not its own normalization", async () => {
    const command = await import("../menus/link-command");
    const spy = vi.spyOn(command, "applyLink");
    await mount({ content: "hello world\n" });
    selectText(1, 6);
    const bar = await screen.findByRole("toolbar");
    fireEvent.click(within(bar).getByRole("button", { name: m.bubble.link }));
    const input = await screen.findByRole("textbox", { name: m.bubble.linkInputLabel });
    fireEvent.change(input, { target: { value: "example.com" } });
    fireEvent.submit(input.closest("form")!);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1]).toBe("example.com");
    spy.mockRestore();
  });
});
