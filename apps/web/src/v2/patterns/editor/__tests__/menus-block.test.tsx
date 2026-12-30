import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { EditorContent, useEditor } from "@tiptap/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { KB_TURN_INTO_IDS, duplicateKbBlock, kbTurnIntoDisabledReason, turnKbBlockInto } from "@/components/kb/editor/block-ops";
import { kbStrings } from "@/lib/kb-strings";

import { EditorMenus, baseMenuExtensions } from "../menus";
import { buildEditorExtensions } from "../schema/extensions";
import { getEditorMarkdown } from "../schema/stable-markdown";

// Block menu of the v2 editor (ALY-73.16; AC-02, BR-03, D-07): the DOM contract of the KB block menu (roles,
// aria labels, ids) ported from components/kb/__tests__/kb-editor-menus.test.tsx (block menu, Turn into never
// throws B3, verbatim nodes, Duplicate/Delete undo) and kb-responsive.test.tsx (activation guard).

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

const m = kbStrings.menus;
const URL_PATH = "/kb/ALY/deploy-k7Xp3mQ9ab";

let editor: Editor | null = null;
let writeText: ReturnType<typeof vi.fn>;

interface HarnessProps {
  content?: string;
  headingLink?: boolean;
  editable?: boolean;
}

function Harness({ content = "", headingLink = true, editable = true }: HarnessProps) {
  const instance = useEditor({
    extensions: [...buildEditorExtensions(), ...baseMenuExtensions()],
    content,
    editable,
  });
  editor = instance;
  return (
    <>
      <EditorContent editor={instance} />
      <EditorMenus editor={instance} urlPath={headingLink ? URL_PATH : undefined} headingLink={headingLink} />
    </>
  );
}

async function mount(props: HarnessProps = {}): Promise<Editor> {
  editor = null;
  render(<Harness {...props} />);
  await waitFor(() => expect(editor?.view.dom).toBeTruthy());
  return editor!;
}

function focusEditor() {
  act(() => {
    fireEvent.focus(editor!.view.dom);
  });
}

function caretAt(pos: number) {
  focusEditor();
  act(() => {
    editor!.commands.setTextSelection(pos);
  });
}

const markdown = () => getEditorMarkdown(editor!);
const topTypes = () => editor!.state.doc.content.content.map((n) => n.type.name);
const topTexts = () => editor!.state.doc.content.content.map((n) => n.textContent);

function topBlockPos(index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i += 1) pos += editor!.state.doc.child(i).nodeSize;
  return pos;
}

/** jsdom has no PointerEvent: a plain event carrying the pointer fields the code reads. */
function pointer(type: string, target: Element, init: { pointerType?: string } = {}) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { pointerType: "mouse", isPrimary: true, pointerId: 1, clientX: 0, clientY: 0, ...init });
  act(() => {
    target.dispatchEvent(event);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("block menu", () => {
  async function openMenu(content: string, caret: number, props: HarnessProps = {}) {
    await mount({ content, ...props });
    caretAt(caret);
    const handle = await screen.findByRole("button", { name: m.handle.label });
    fireEvent.click(handle);
    return screen.findByRole("menu", { name: m.blockMenu.label });
  }

  it("lists Turn into, Duplicate, Delete and Copy link to heading for a heading", async () => {
    const menu = await openMenu("## Deploy\n\ntext\n", 3);
    expect(within(menu).getByText(m.blockMenu.turnInto)).toBeTruthy();
    const radios = within(menu).getAllByRole("menuitemradio");
    expect(radios.map((r) => r.textContent)).toEqual(Object.values(m.blockMenu.types));
    expect(within(menu).getByRole("menuitemradio", { name: "Heading 2" }).getAttribute("aria-checked")).toBe("true");
    for (const name of [m.blockMenu.duplicate, m.blockMenu.delete, m.blockMenu.copyLinkToHeading]) {
      expect(within(menu).getByRole("menuitem", { name })).toBeTruthy();
    }
  });

  it("has no Copy link to heading for a paragraph", async () => {
    const menu = await openMenu("plain\n", 2);
    expect(within(menu).queryByRole("menuitem", { name: m.blockMenu.copyLinkToHeading })).toBeNull();
  });

  it("has no Copy link to heading when the preset does not give the flag (base)", async () => {
    const menu = await openMenu("## Deploy\n", 3, { headingLink: false });
    expect(within(menu).queryByRole("menuitem", { name: m.blockMenu.copyLinkToHeading })).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: m.blockMenu.duplicate })).toBeTruthy();
  });

  it.each([
    ["Heading 1", "# plain\n"],
    ["Bulleted list", "- plain\n"],
    ["Numbered list", "1. plain\n"],
    ["Task list", "- [ ] plain\n"],
    ["Quote", "> plain\n"],
    ["Code block", "```\nplain\n```\n"],
    ["Callout", "> [!NOTE]\n> plain\n"],
  ])("turns a paragraph into %s", async (label, expected) => {
    const menu = await openMenu("plain\n", 2);
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: label }));
    await waitFor(() => expect(markdown()).toBe(expected));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("turns a list back into text", async () => {
    const menu = await openMenu("- a\n- b\n", 3);
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: "Text" }));
    await waitFor(() => expect(markdown()).toBe("a\n\nb\n"));
  });

  it("duplicates the block with an Undo notice", async () => {
    const menu = await openMenu("one\n\ntwo\n", 2);
    fireEvent.click(within(menu).getByRole("menuitem", { name: m.blockMenu.duplicate }));
    await waitFor(() => expect(markdown()).toBe("one\n\none\n\ntwo\n"));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    const [message, options] = hoisted.toastFn.mock.calls.at(-1) as [string, { action: { label: string; onClick: () => void } }];
    expect(message).toBe(m.blockMenu.duplicated);
    act(() => options.action.onClick());
    expect(markdown()).toBe("one\n\ntwo\n");
  });

  it("deletes the block with an Undo notice that restores it", async () => {
    const menu = await openMenu("one\n\ntwo\n", 2);
    fireEvent.click(within(menu).getByRole("menuitem", { name: m.blockMenu.delete }));
    await waitFor(() => expect(markdown()).toBe("two\n"));
    const [message, options] = hoisted.toastFn.mock.calls.at(-1) as [string, { action: { label: string; onClick: () => void } }];
    expect(message).toBe(m.blockMenu.deleted.block);
    expect(options.action.label).toBe(m.blockMenu.undo);
    act(() => options.action.onClick());
    expect(markdown()).toBe("one\n\ntwo\n");
  });

  it("Undo does nothing once the page changed again", async () => {
    const menu = await openMenu("one\n\ntwo\n", 2);
    fireEvent.click(within(menu).getByRole("menuitem", { name: m.blockMenu.delete }));
    const [, options] = hoisted.toastFn.mock.calls.at(-1) as [string, { action: { onClick: () => void } }];
    act(() => {
      editor!.commands.insertContentAt(1, "x");
    });
    const after = markdown();
    act(() => options.action.onClick());
    expect(markdown()).toBe(after);
  });

  it("deleting the only block leaves a valid empty document", async () => {
    const menu = await openMenu("only\n", 2);
    fireEvent.click(within(menu).getByRole("menuitem", { name: m.blockMenu.delete }));
    await waitFor(() => expect(markdown()).toBe(""));
    expect(topTypes()).toEqual(["paragraph"]);
  });

  it("copies the link of a heading with the same slug as its id (duplicates get -1)", async () => {
    const menu = await openMenu("# Deploy\n\n# Deploy\n", 12);
    fireEvent.click(within(menu).getByRole("menuitem", { name: m.blockMenu.copyLinkToHeading }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(String(writeText.mock.calls[0][0])).toMatch(/\/kb\/ALY\/deploy-k7Xp3mQ9ab#deploy-1$/);
    expect(hoisted.toast.success).toHaveBeenCalledWith(kbStrings.editor.linkCopied);
  });

  it("a hostile heading only ever contributes its slug", async () => {
    const menu = await openMenu('# <img src=x onerror=alert(1)> & "q"\n', 4);
    fireEvent.click(within(menu).getByRole("menuitem", { name: m.blockMenu.copyLinkToHeading }));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    expect(String(writeText.mock.calls[0][0])).not.toMatch(/[<>"&\s]/);
  });

  it("Escape closes the menu and returns the focus to the handle", async () => {
    const menu = await openMenu("one\n", 2);
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: m.handle.label })));
  });

  it("moves between items with the arrow keys, wraps, and Enter activates", async () => {
    const menu = await openMenu("one\n\ntwo\n", 2);
    await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
    const items = () => [...within(menu).getAllByRole("menuitemradio"), ...within(menu).getAllByRole("menuitem")]
      .sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
      .filter((el) => el.getAttribute("aria-disabled") !== "true");
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items()[0]);
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement).toBe(items().at(-1));
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Enter" });
    await waitFor(() => expect(markdown()).toBe("one\n\none\n\ntwo\n"));
  });

  it("offers table actions for a table and Copy code for a code block", async () => {
    let menu = await openMenu("| a | b |\n| --- | --- |\n| c | d |\n", 5);
    expect(within(menu).getByRole("menuitem", { name: m.blockMenu.table.addRow })).toBeTruthy();
    expect(within(menu).queryByText(m.blockMenu.turnInto)).toBeNull();
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    act(() => {
      editor!.commands.setContent("```\ncode\n```\n", { emitUpdate: false, contentType: "markdown" });
      editor!.commands.setTextSelection(3);
    });
    fireEvent.click(await screen.findByRole("button", { name: m.handle.label }));
    menu = await screen.findByRole("menu", { name: m.blockMenu.label });
    fireEvent.click(within(menu).getByRole("menuitem", { name: m.blockMenu.copyCode }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("code"));
  });

  it("has an accessible name on the handle and every item", async () => {
    const menu = await openMenu("## Deploy\n", 3);
    const handle = screen.getByRole("button", { name: m.handle.label });
    expect(handle.getAttribute("aria-haspopup")).toBe("menu");
    expect(handle.getAttribute("aria-expanded")).toBe("true");
    for (const item of [...within(menu).getAllByRole("menuitemradio"), ...within(menu).getAllByRole("menuitem")]) {
      expect(item.textContent).toBeTruthy();
    }
    expect(within(menu).getAllByRole("menuitem").length).toBeGreaterThanOrEqual(2);
  });

  it("is not rendered when the editor is read only", async () => {
    await mount({ content: "one\n", editable: false });
    caretAt(2);
    expect(screen.queryByRole("button", { name: m.handle.label })).toBeNull();
  });
});

describe("Turn into never throws and keeps the text (B3)", () => {
  const NESTED = "- a\n  - b\n- c\n";

  it.each(KB_TURN_INTO_IDS.map((id) => [id]))("nested list into %s: no throw, valid doc, text kept or refused", async (id) => {
    await mount({ content: NESTED });
    let ok = false;
    expect(() => {
      ok = turnKbBlockInto(editor!, 0, id);
    }).not.toThrow();
    expect(() => editor!.state.doc.check()).not.toThrow();
    if (ok) for (const t of ["a", "b", "c"]) expect(editor!.state.doc.textContent).toContain(t);
    else expect(markdown()).toBe(NESTED);
  });

  const LOSSY = "- a\n\n  ![img](kb-attachment:11111111-1111-4111-8111-111111111111)\n";

  it("the menu shows the lossy reason as a disabled item and refuses to run it", async () => {
    await mount({ content: LOSSY });
    expect(kbTurnIntoDisabledReason(editor!.state.doc.firstChild!, "heading1")).toBe(m.blockMenu.unavailable.lossy);
    caretAt(4);
    fireEvent.click(await screen.findByRole("button", { name: m.handle.label }));
    const menu = await screen.findByRole("menu", { name: m.blockMenu.label });
    const item = within(menu).getByRole("menuitemradio", { name: "Heading 1" });
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(item.getAttribute("title")).toBe(m.blockMenu.unavailable.lossy);
    const before = markdown();
    fireEvent.click(item);
    expect(markdown()).toBe(before);
    expect(screen.queryByRole("menu")).not.toBeNull();
  });
});

describe("verbatim nodes and front matter", () => {
  const DOC = "---\ntitle: x\n---\n\nbody\n\n[a]: https://example.com\n\nlast\n";

  it("cannot be duplicated, and the menu item is disabled", async () => {
    await mount({ content: DOC });
    expect(topTypes()).toEqual(["kbFrontMatter", "paragraph", "kbRefDefs", "paragraph"]);
    const before = markdown();
    expect(duplicateKbBlock(editor!, 0)).toBe(false);
    expect(duplicateKbBlock(editor!, topBlockPos(2))).toBe(false);
    expect(markdown()).toBe(before);
    caretAt(3);
    fireEvent.click(await screen.findByRole("button", { name: m.handle.label }));
    const menu = await screen.findByRole("menu", { name: m.blockMenu.label });
    const item = within(menu).getByRole("menuitem", { name: m.blockMenu.duplicate });
    expect(item.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(item);
    expect(markdown()).toBe(before);
  });
});

describe("activation guard of a menu opened by a long press", () => {
  // The long press itself is covered by menus-drag.test.tsx; here the guard through the same public seam.
  beforeEach(() => {
    window.matchMedia = ((query: string) => ({
      matches: query.includes("pointer: coarse"),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
  });
  afterEach(() => {
    window.matchMedia = undefined as unknown as typeof window.matchMedia;
  });

  const block = (text: string) => Array.from(editor!.view.dom.children).find((el) => el.textContent === text) as HTMLElement;
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  async function openByLongPress() {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    editor = null;
    await act(async () => {
      render(<Harness content={"one\n\ntwo\n\nthree\n"} />);
    });
    await advance(0);
    const target = block("two");
    pointer("pointerdown", target, { pointerType: "touch" });
    await advance(510);
    return { target, menu: screen.getByRole("menu", { name: m.blockMenu.label }) };
  }
  const deleteItem = (menu: HTMLElement) => within(menu).getByRole("menuitem", { name: m.blockMenu.delete });

  it("the release of the opening gesture does not activate an item", async () => {
    const { target, menu } = await openByLongPress();
    pointer("pointerup", target, { pointerType: "touch" });
    fireEvent.click(deleteItem(menu));
    expect(topTexts()).toEqual(["one", "two", "three"]);
    expect(screen.queryByRole("menu")).not.toBeNull();
  });

  it("after the guard time an item activates", async () => {
    const { target, menu } = await openByLongPress();
    pointer("pointerup", target, { pointerType: "touch" });
    await advance(310);
    fireEvent.click(deleteItem(menu));
    expect(topTexts()).toEqual(["one", "three"]);
  });

  it("a subsequent tap activates right away", async () => {
    const { target, menu } = await openByLongPress();
    pointer("pointerup", target, { pointerType: "touch" });
    pointer("pointerdown", deleteItem(menu), { pointerType: "touch" });
    fireEvent.click(deleteItem(menu));
    expect(topTexts()).toEqual(["one", "three"]);
  });

  it("acts on the PRESSED block, not the caret block", async () => {
    const { menu } = await openByLongPress();
    pointer("pointerdown", menu, { pointerType: "touch" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: m.blockMenu.duplicate }));
    expect(topTexts()).toEqual(["one", "two", "two", "three"]);
  });
});
