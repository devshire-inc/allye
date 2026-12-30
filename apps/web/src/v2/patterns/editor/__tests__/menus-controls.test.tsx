import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { EditorContent, useEditor } from "@tiptap/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { sanitizeKbCodeLanguage } from "@/components/kb/editor/block-ops";
import { kbStrings } from "@/lib/kb-strings";

import { Editor as V2Editor } from "../Editor";
import { EditorMenus, baseMenuExtensions } from "../menus";
import { dockStrings } from "../menus/dock-strings";
import { buildEditorExtensions } from "../schema/extensions";
import { getEditorMarkdown } from "../schema/stable-markdown";

// Floating controls of the v2 editor (ALY-73.16; AC-02, BR-03, D-07): the code block header (language, copy), the
// table tools (in the dock since ALY-137.3, AC-06), the accessibility contract of the menu parts, and
// `<Editor preset="base">` mounting the menus. Ported from kb-editor-menus.test.tsx (code block controls, table
// controls, destructive undo, accessibility).

const hoisted = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
  toastFn: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: Object.assign(hoisted.toastFn, hoisted.toast) }));
vi.mock("mermaid", () => ({ default: { initialize: vi.fn(), render: vi.fn() } }));

const emptyRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }) as unknown as DOMRectList;
Range.prototype.getClientRects = emptyRects;
Range.prototype.getBoundingClientRect = () => new DOMRect();
Element.prototype.getClientRects = Element.prototype.getClientRects ?? emptyRects;
document.elementFromPoint = document.elementFromPoint ?? (() => null);

const m = kbStrings.menus;

let editor: Editor | null = null;
let writeText: ReturnType<typeof vi.fn>;

function Harness({ content = "" }: { content?: string }) {
  const instance = useEditor({ extensions: [...buildEditorExtensions(), ...baseMenuExtensions()], content, editable: true });
  editor = instance;
  return (
    <>
      <EditorContent editor={instance} />
      <EditorMenus editor={instance} />
    </>
  );
}

async function mount(content: string): Promise<Editor> {
  editor = null;
  render(<Harness content={content} />);
  await waitFor(() => expect(editor?.view.dom).toBeTruthy());
  return editor!;
}

function caretAt(pos: number) {
  act(() => {
    fireEvent.focus(editor!.view.dom);
    editor!.commands.setTextSelection(pos);
  });
}

const markdown = () => getEditorMarkdown(editor!);
const topTypes = () => editor!.state.doc.content.content.map((n) => n.type.name);

function posOfText(text: string): number {
  let found = -1;
  editor!.state.doc.descendants((node, pos) => {
    if (node.isText && node.text === text && found === -1) found = pos;
  });
  if (found === -1) throw new Error(`no text ${text}`);
  return found;
}

beforeEach(() => {
  vi.clearAllMocks();
  writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
});

describe("code block controls", () => {
  it("shows a language picker with the 13 suggestions and sets only the fence info string", async () => {
    await mount("```js\nconst a = 1\n```\n");
    caretAt(3);
    const group = await screen.findByRole("group", { name: m.code.controlsLabel });
    const input = within(group).getByRole("combobox", { name: m.code.languageLabel }) as HTMLInputElement;
    expect(input.value).toBe("js");
    expect(input.getAttribute("list")).toBeTruthy();
    const options = [...document.querySelectorAll(`datalist#${CSS.escape(input.getAttribute("list")!)} option`)].map((o) => o.getAttribute("value"));
    expect(options).toEqual([...m.code.languages]);
    expect(options).toHaveLength(13);
    fireEvent.change(input, { target: { value: "python" } });
    expect(markdown()).toBe("```python\nconst a = 1\n```\n");
    fireEvent.change(input, { target: { value: "" } });
    expect(markdown()).toBe("```\nconst a = 1\n```\n");
  });

  it("is a header bar carrying the prototype hooks (data-ay-code-header, data-ay-code-lang)", async () => {
    await mount("```js\nxy\n```\n");
    caretAt(3);
    const group = await screen.findByRole("group", { name: m.code.controlsLabel });
    expect(group.hasAttribute("data-ay-code-header")).toBe(true);
    expect(group.hasAttribute("data-kb-code-controls")).toBe(true);
    expect(within(group).getByRole("combobox", { name: m.code.languageLabel }).hasAttribute("data-ay-code-lang")).toBe(true);
  });

  it("sanitizes the language so it can never break the fence", async () => {
    await mount("```\nx\n```\n");
    caretAt(2);
    const input = (await screen.findByRole("combobox", { name: m.code.languageLabel })) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "a`b\n```\n<script>alert(1)</script>" } });
    const md = markdown();
    expect(md.split("\n")[0]).toMatch(/^```[A-Za-z0-9_+#.-]{0,32}$/);
    expect(md).not.toContain("<script>");
    expect(md.match(/```/g)).toHaveLength(2);
    expect(sanitizeKbCodeLanguage("c++ \"x\"")).toBe("c++x");
  });

  it("copy puts the code on the clipboard with a fixed notice", async () => {
    await mount("```\nconst a = 1\n```\n");
    caretAt(3);
    fireEvent.click(await screen.findByRole("button", { name: m.code.copy }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("const a = 1"));
    await waitFor(() => expect(hoisted.toast.success).toHaveBeenCalledWith(m.code.copied));
  });

  it("reports a clipboard failure with the fixed notice", async () => {
    writeText.mockRejectedValue(new Error("denied"));
    await mount("```\nx\n```\n");
    caretAt(2);
    fireEvent.click(await screen.findByRole("button", { name: m.code.copy }));
    await waitFor(() => expect(hoisted.toast.error).toHaveBeenCalledWith(m.code.copyFailed));
  });

  it("typing mermaid as the language turns the block into a Mermaid block", async () => {
    await mount("```\ngraph TD\n```\n");
    caretAt(3);
    fireEvent.change(await screen.findByRole("combobox", { name: m.code.languageLabel }), { target: { value: "mermaid" } });
    await waitFor(() => expect(topTypes()[0]).toBe("kbMermaid"));
    expect(markdown()).toBe("```mermaid\ngraph TD\n```\n");
  });

  it("re-measures on scroll", async () => {
    let top = 120;
    const rectSpy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, top, 300, 40));
    try {
      await mount("```\ncode\n```\n");
      caretAt(3);
      const group = await screen.findByRole("group", { name: m.code.controlsLabel });
      await waitFor(() => expect(group.style.top).toBe("124px"));
      top = 60;
      act(() => {
        fireEvent.scroll(document.body);
      });
      await waitFor(() => expect(group.style.top).toBe("64px"));
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("every interactive control has a role and an accessible name from kb-strings (NFR-02)", async () => {
    await mount("```\ncode\n```\n\ntext\n");
    caretAt(3);
    for (const control of await screen.findAllByRole("button", { name: m.handle.label })) {
      expect(control.tagName).toBe("BUTTON");
      expect(control.getAttribute("aria-label")).toBe(m.handle.label);
    }
    const group = screen.getByRole("group", { name: m.code.controlsLabel });
    for (const control of within(group).getAllByRole("button")) {
      expect(control.getAttribute("aria-label") || control.textContent).toBeTruthy();
    }
    expect(within(group).getByRole("combobox", { name: m.code.languageLabel })).toBeTruthy();
  });
});

// ALY-137.3 (AC-06): the floating table controls are gone; the dock (dock-model / EditorDock, the caret's block) holds the
// table tools, so a table shows ONE toolbar. The KB parity rows K269 and K282 point at the tests below by name.
describe("table tools: the dock replaces the floating table controls (AC-06)", () => {
  const TABLE = "| a | b |\n| --- | --- |\n| c | d |\n";
  const rows = () => markdown().trimEnd().split("\n").filter((l) => l.startsWith("|"));
  const cells = (row: string) => row.split("|").slice(1, -1).length;
  const dock = () => screen.findByRole("toolbar", { name: dockStrings.toolbarLabel });
  // `hidden: true`: a change made from the dock hides it until the typing debounce settles.
  const tool = async (name: string) => within(await dock()).getByRole("button", { name, hidden: true });
  const press = (element: HTMLElement) => {
    fireEvent.mouseDown(element);
    fireEvent.click(element);
  };

  async function tools(content = TABLE, caret = 5) {
    await mount(content);
    caretAt(caret);
    return dock();
  }

  it("a table shows no floating table controls, only the dock's table tools; the code block keeps its controls", async () => {
    await mount(`intro\n\n${TABLE}\n\`\`\`js\nx\n\`\`\`\n`);
    const table = editor!.view.dom.querySelector("table") as HTMLElement;
    fireEvent.mouseMove(table.querySelector("td") as HTMLElement);
    caretAt(posOfText("c") + 1);
    const bar = await dock();
    expect(bar).toHaveAttribute("data-ay-dock-context", "table");
    expect(within(bar).getByRole("button", { name: dockStrings.table.addRowAfter })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: m.table.controlsLabel })).toBeNull();
    expect(document.querySelector("[data-kb-table-controls]")).toBeNull();
    expect(screen.getAllByRole("toolbar")).toEqual([bar]);
    fireEvent.mouseMove(editor!.view.dom.querySelector("pre code") as HTMLElement);
    expect(await screen.findByRole("group", { name: m.code.controlsLabel })).toBeInTheDocument();
  });

  it("adds a row and a column", async () => {
    await tools();
    press(await tool(dockStrings.table.addRowAfter));
    expect(rows()).toHaveLength(4);
    press(await tool(dockStrings.table.addColumnAfter));
    expect(cells(rows()[0])).toBe(3);
  });

  it("never deletes the header row (the table would stop being Markdown)", async () => {
    await tools();
    const del = await tool(dockStrings.table.deleteRow);
    expect(del).toHaveAttribute("aria-disabled", "true");
    expect(del).toHaveAccessibleDescription(dockStrings.reasons.headerRow);
    press(del);
    expect(rows()).toHaveLength(3);
  });

  it("deletes a row, a column and the table", async () => {
    await tools();
    caretAt(posOfText("c") + 1);
    press(await tool(dockStrings.table.addRowAfter));
    expect(rows()).toHaveLength(4);
    // The caret stayed in the "c" row: that row goes.
    press(await tool(dockStrings.table.deleteRow));
    expect(rows()).toHaveLength(3);
    expect(markdown()).not.toContain("| c |");
    caretAt(posOfText("b") + 1);
    press(await tool(dockStrings.table.deleteColumn));
    expect(cells(rows()[0])).toBe(1);
    caretAt(posOfText("a") + 1);
    press(await tool(dockStrings.table.deleteTable));
    expect(markdown()).not.toContain("|");
  });

  it("offers Undo after deleting the table, and Undo only reverts the delete itself", async () => {
    await tools(`${TABLE}\nafter\n`, 5);
    caretAt(posOfText("c") + 1);
    const original = markdown();
    press(await tool(dockStrings.table.deleteTable));
    expect(markdown()).not.toContain("|");
    expect(hoisted.toastFn).toHaveBeenCalledTimes(1);
    const [message, options] = hoisted.toastFn.mock.calls[0];
    expect(message).toBe(m.blockMenu.deleted.table);
    expect(options.action.label).toBe(m.blockMenu.undo);
    act(() => options.action.onClick());
    expect(markdown()).toBe(original);

    // A later edit makes the notice inert.
    caretAt(posOfText("c") + 1);
    press(await tool(dockStrings.table.deleteTable));
    const [, second] = hoisted.toastFn.mock.calls[1];
    act(() => {
      editor!.commands.setTextSelection(posOfText("after") + 5);
      editor!.view.dispatch(editor!.state.tr.insertText("!"));
    });
    const edited = markdown();
    act(() => second.action.onClick());
    expect(markdown()).toBe(edited);
  });
});

describe('<Editor preset="base"> mounts the menus', () => {
  async function mountEditor(props: Partial<React.ComponentProps<typeof V2Editor>> = {}) {
    let instance: Editor | null = null;
    render(<V2Editor value={"one\n\ntwo\n"} preset="base" onEditorReady={(e) => (instance = e)} {...props} />);
    await waitFor(() => expect(instance).not.toBeNull());
    return instance as unknown as Editor;
  }

  it("mounts the block handle by default, without Copy link to heading", async () => {
    const e = await mountEditor({ value: "## Title\n\ntwo\n" });
    act(() => {
      fireEvent.focus(e.view.dom);
      e.commands.setTextSelection(3);
    });
    fireEvent.click(await screen.findByRole("button", { name: m.handle.label }));
    const menu = await screen.findByRole("menu", { name: m.blockMenu.label });
    expect(within(menu).getByRole("menuitem", { name: m.blockMenu.duplicate })).toBeTruthy();
    expect(within(menu).queryByRole("menuitem", { name: m.blockMenu.copyLinkToHeading })).toBeNull();
  });

  it("mounts the slash menu by default", async () => {
    const e = await mountEditor({ value: "" });
    act(() => {
      fireEvent.focus(e.view.dom);
    });
    act(() => {
      const { from, to } = e.state.selection;
      const handled = e.view.someProp("handleTextInput", (f) => f(e.view, from, to, "/", () => e.state.tr));
      if (!handled) e.view.dispatch(e.state.tr.insertText("/", from, to));
    });
    expect(await screen.findByRole("listbox", { name: kbStrings.menus.slash.label })).toBeTruthy();
  });

  it("a custom `menus` slot replaces the default menus", async () => {
    const e = await mountEditor({ menus: () => <div data-testid="custom-menus" /> });
    expect(screen.getByTestId("custom-menus")).toBeTruthy();
    act(() => {
      fireEvent.focus(e.view.dom);
      e.commands.setTextSelection(2);
    });
    expect(screen.queryByRole("button", { name: m.handle.label })).toBeNull();
  });

  it("read-only mounts no editing menus", async () => {
    const e = await mountEditor({ readOnly: true });
    act(() => {
      fireEvent.focus(e.view.dom);
      e.commands.setTextSelection(2);
    });
    expect(screen.queryByRole("button", { name: m.handle.label })).toBeNull();
    expect(screen.queryByRole("group", { name: m.code.controlsLabel })).toBeNull();
  });
});
