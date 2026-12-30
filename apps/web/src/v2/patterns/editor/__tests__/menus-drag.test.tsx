import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { EditorContent, useEditor } from "@tiptap/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { moveKbBlock } from "@/components/kb/editor/drag-utils";
import { kbStrings } from "@/lib/kb-strings";

import { BlockMove, EditorMenus, LONG_PRESS_MOVE_PX, LONG_PRESS_MS, LONG_PRESS_RESET_MS, baseMenuExtensions } from "../menus";
import { buildEditorExtensions } from "../schema/extensions";
import { getEditorMarkdown } from "../schema/stable-markdown";

// Drag handle of the v2 editor (ALY-73.16; AC-02, BR-03, D-07): hover grip, drag reorder through ProseMirror's own
// drop handling, Alt+Arrow moves, touch long press, live region. Ported from kb-editor-menus.test.tsx (block
// reorder, drops B1, stale drag, overlays) and kb-responsive.test.tsx (touch behaviour, long press).

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn() }) }));
vi.mock("mermaid", () => ({ default: { initialize: vi.fn(), render: vi.fn() } }));

const emptyRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }) as unknown as DOMRectList;
Range.prototype.getClientRects = emptyRects;
Range.prototype.getBoundingClientRect = () => new DOMRect();
Element.prototype.getClientRects = Element.prototype.getClientRects ?? emptyRects;
document.elementFromPoint = document.elementFromPoint ?? (() => null);

const m = kbStrings.menus;

let editor: Editor | null = null;
const cleanups: Array<() => void> = [];

interface HarnessProps {
  content?: string;
  /** The kb document guards (table-cell refusal) belong to the kb preset: B1 runs with them. */
  kbPolicy?: boolean;
  dragEnabled?: boolean;
}

function Harness({ content = "", kbPolicy = false, dragEnabled }: HarnessProps) {
  const instance = useEditor({
    extensions: [...buildEditorExtensions({ kbPolicy }), ...baseMenuExtensions()],
    content,
    editable: true,
  });
  editor = instance;
  return (
    <>
      <EditorContent editor={instance} />
      <EditorMenus editor={instance} dragEnabled={dragEnabled} />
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

function press(key: string, init: KeyboardEventInit = {}, target: Element | null = null) {
  act(() => {
    fireEvent.keyDown(target ?? editor!.view.dom, { key, ...init });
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

function posOfText(text: string): number {
  let found = -1;
  editor!.state.doc.descendants((node, pos) => {
    if (node.isText && node.text === text && found === -1) found = pos;
  });
  if (found === -1) throw new Error(`no text ${text}`);
  return found;
}

const mockDataTransfer = () =>
  ({ setData: vi.fn(), clearData: vi.fn(), setDragImage: vi.fn(), getData: () => "", effectAllowed: "", types: [], files: [] }) as unknown as DataTransfer;

/** Drag the block holding `caret` with the real handle, then drop it where the pointer "is" (`target`). */
async function dragBlockTo(caret: number, target: number) {
  caretAt(caret);
  const handle = await screen.findByRole("button", { name: m.handle.label });
  fireEvent.dragStart(handle, { dataTransfer: mockDataTransfer() });
  const view = editor!.view;
  (view as unknown as { posAtCoords: unknown }).posAtCoords = () => ({ pos: target, inside: -1 });
  act(() => {
    fireEvent.drop(view.dom, { dataTransfer: mockDataTransfer(), clientX: 5, clientY: 5 });
  });
}

function setCoarse(coarse: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: coarse && query.includes("pointer: coarse"),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

/** jsdom has no PointerEvent: a plain event carrying the pointer fields the code reads. */
function pointer(type: string, target: Element, init: { pointerType?: string; clientX?: number; clientY?: number } = {}) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { pointerType: "mouse", isPrimary: true, pointerId: 1, clientX: 0, clientY: 0, ...init });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

beforeEach(() => {
  setCoarse(false);
});

afterEach(() => {
  vi.useRealTimers();
  while (cleanups.length) cleanups.pop()!();
});

describe("block reorder", () => {
  const DOC = "one\n\n## two\n\n- a\n- b\n\n```ts\nx\n```\n\n| h1 | h2 |\n| --- | --- |\n| c | d |\n\nlast\n";

  it("moves a block down and up through a transaction, keeping valid Markdown", async () => {
    await mount({ content: DOC });
    const before = markdown();
    const moved = moveKbBlock(editor!, 0, 1);
    expect(moved).toBe(editor!.state.doc.child(0).nodeSize);
    expect(markdown().startsWith("## two\n\none\n\n- a")).toBe(true);
    expect(moveKbBlock(editor!, moved!, -1)).toBe(0);
    expect(markdown()).toBe(before);
  });

  it("Alt+ArrowDown / Alt+ArrowUp move the block with the caret and keep it", async () => {
    await mount({ content: "one\n\ntwo\n\nthree\n" });
    caretAt(2);
    press("ArrowDown", { altKey: true });
    expect(markdown()).toBe("two\n\none\n\nthree\n");
    press("ArrowDown", { altKey: true });
    expect(markdown()).toBe("two\n\nthree\n\none\n");
    press("ArrowDown", { altKey: true });
    expect(markdown()).toBe("two\n\nthree\n\none\n");
    press("ArrowUp", { altKey: true });
    expect(markdown()).toBe("two\n\none\n\nthree\n");
    expect(editor!.state.selection.$from.parent.textContent).toBe("one");
  });

  it("the handle moves the block from the keyboard and announces it", async () => {
    await mount({ content: "one\n\ntwo\n\nthree\n" });
    caretAt(2);
    const handle = await screen.findByRole("button", { name: m.handle.label });
    expect(handle.getAttribute("aria-haspopup")).toBe("menu");
    act(() => handle.focus());
    fireEvent.keyDown(handle, { key: "ArrowDown", altKey: true });
    expect(markdown()).toBe("two\n\none\n\nthree\n");
    fireEvent.keyDown(handle, { key: "ArrowDown", altKey: true });
    expect(markdown()).toBe("two\n\nthree\n\none\n");
    expect(screen.getByRole("status").textContent).toMatch(m.handle.moved);
    // A second identical move changes the text, so a screen reader announces it again.
    const first = screen.getByRole("status").textContent;
    fireEvent.keyDown(handle, { key: "ArrowUp", altKey: true });
    expect(screen.getByRole("status").textContent).not.toBe(first);
  });

  it("the Alt shortcuts are an extension of the menus (BlockMove)", () => {
    expect(baseMenuExtensions().some((e) => e.name === BlockMove.name)).toBe(true);
  });

  it("front matter stays first: no move of it, nothing moves above it", async () => {
    await mount({ content: "---\ntitle: x\n---\n\nbody\n\nlast\n" });
    const before = markdown();
    expect(moveKbBlock(editor!, 0, 1)).toBeNull();
    expect(moveKbBlock(editor!, topBlockPos(1), -1)).toBeNull();
    caretAt(topBlockPos(1) + 2);
    press("ArrowUp", { altKey: true });
    expect(markdown()).toBe(before);
    press("ArrowDown", { altKey: true });
    expect(topTypes()).toEqual(["kbFrontMatter", "paragraph", "paragraph"]);
    expect(topTexts().at(-1)).toBe("body");
  });
});

describe("drag handle", () => {
  it("shows for the hovered block and moves to the next one", async () => {
    await mount({ content: "one\n\ntwo\n" });
    expect(screen.queryByRole("button", { name: m.handle.label })).toBeNull();
    const [, second] = Array.from(editor!.view.dom.children) as HTMLElement[];
    fireEvent.mouseMove(second);
    expect(await screen.findByRole("button", { name: m.handle.label })).toBeTruthy();
  });

  it("hides when the pointer leaves the editor", async () => {
    await mount({ content: "one\n" });
    fireEvent.mouseMove(editor!.view.dom.children[0]);
    await screen.findByRole("button", { name: m.handle.label });
    fireEvent.mouseLeave(editor!.view.dom, { relatedTarget: document.body });
    await waitFor(() => expect(screen.queryByRole("button", { name: m.handle.label })).toBeNull());
  });

  it("is draggable only when dragging is enabled", async () => {
    await mount({ content: "one\n\ntwo\n" });
    caretAt(2);
    expect((await screen.findByRole("button", { name: m.handle.label })).getAttribute("draggable")).toBe("true");
  });

  it("dragEnabled={false} turns dragging off", async () => {
    await mount({ content: "one\n\ntwo\n", dragEnabled: false });
    caretAt(2);
    expect((await screen.findByRole("button", { name: m.handle.label })).getAttribute("draggable")).toBe("false");
  });

  it("still reorders on a drop between top-level blocks (real drop through the handle)", async () => {
    await mount({ content: "one\n\ntwo\n\nthree\n" });
    await dragBlockTo(2, editor!.state.doc.content.size - 1);
    expect(markdown().startsWith("one")).toBe(false);
    expect(markdown().split("\n\n").map((p) => p.trim()).sort()).toEqual(["one", "three", "two"]);
    expect(topTypes()).toEqual(["paragraph", "paragraph", "paragraph"]);
  });

  it("a drop above front matter is refused (kb document guards)", async () => {
    await mount({ content: "---\ntitle: x\n---\n\nbody\n\nlast\n", kbPolicy: true });
    const before = markdown();
    await dragBlockTo(topBlockPos(1) + 2, 0);
    expect(topTypes()[0]).toBe("kbFrontMatter");
    expect(markdown()).toBe(before);
  });

  it("follows the block through document changes (position mapped through the transaction)", async () => {
    await mount({ content: "one\n\ntwo\n" });
    caretAt(topBlockPos(1) + 2);
    const handle = await screen.findByRole("button", { name: m.handle.label });
    act(() => handle.focus());
    act(() => {
      editor!.commands.insertContentAt(0, { type: "paragraph", content: [{ type: "text", text: "zero" }] });
    });
    expect(editor!.state.doc.child(2).textContent).toBe("two");
    // The pinned position was mapped: moving it up swaps "two" with "one", not with "zero".
    fireEvent.keyDown(screen.getByRole("button", { name: m.handle.label }), { key: "ArrowUp", altKey: true });
    expect(topTexts()).toEqual(["zero", "two", "one"]);
  });
});

describe("drops and pastes never put blocks into table cells (B1, kb guards)", () => {
  const TABLE_DOC = "para\n\n# Head\n\n- a\n- b\n\n```\ncode\n```\n\n| h1 | h2 |\n| --- | --- |\n| c | d |\n";
  const cellsAreSimple = () => {
    let ok = true;
    editor!.state.doc.descendants((node) => {
      if (node.type.name === "tableCell" || node.type.name === "tableHeader") {
        if (node.childCount !== 1 || node.firstChild!.type.name !== "paragraph") ok = false;
      }
      return true;
    });
    return ok;
  };

  it.each([
    ["a heading", "Head"],
    ["a list", "a"],
    ["a code block", "code"],
  ])("refuses a drop of %s into a cell", async (_label, text) => {
    await mount({ content: TABLE_DOC, kbPolicy: true });
    const before = markdown();
    await dragBlockTo(posOfText(text) + 1, posOfText("c") + 1);
    expect(markdown()).toBe(before);
    expect(cellsAreSimple()).toBe(true);
  });

  it("rejects pasted block content inside a cell and keeps the table valid", async () => {
    await mount({ content: TABLE_DOC, kbPolicy: true });
    const before = markdown();
    act(() => {
      editor!.commands.setTextSelection(posOfText("c") + 1);
      editor!.view.pasteHTML("<h1>x</h1><ul><li>y</li></ul>", new Event("paste") as ClipboardEvent);
    });
    expect(cellsAreSimple()).toBe(true);
    expect(markdown()).toBe(before);
  });
});

describe("stale drag state", () => {
  it("clears view.dragging on a document-level dragend", async () => {
    await mount({ content: "one\n\ntwo\n" });
    caretAt(2);
    const handle = await screen.findByRole("button", { name: m.handle.label });
    fireEvent.dragStart(handle, { dataTransfer: mockDataTransfer() });
    expect(editor!.view.dragging).not.toBeNull();
    act(() => {
      fireEvent.dragEnd(document.body);
    });
    expect(editor!.view.dragging).toBeNull();
  });

  it("clears it when the handle unmounts mid-drag, so a foreign drop moves nothing", async () => {
    editor = null;
    const { unmount } = render(<Harness content={"one\n\ntwo\n"} />);
    await waitFor(() => expect(editor).not.toBeNull());
    const view = editor!.view;
    caretAt(2);
    const handle = await screen.findByRole("button", { name: m.handle.label });
    fireEvent.dragStart(handle, { dataTransfer: mockDataTransfer() });
    expect(view.dragging).not.toBeNull();
    unmount();
    expect(view.dragging).toBeNull();
  });
});

describe("overlays follow scroll and resize", () => {
  it("re-measures the handle on scroll of any ancestor and on resize", async () => {
    let top = 100;
    const rectSpy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, top, 100, 20));
    cleanups.push(() => rectSpy.mockRestore());
    await mount({ content: "one\n\ntwo\n" });
    caretAt(2);
    const wrap = () => document.querySelector("[data-kb-block-handle-wrap]") as HTMLElement;
    await waitFor(() => expect(wrap().style.top).toBe("102px"));
    top = 40;
    act(() => {
      fireEvent.scroll(editor!.view.dom.parentElement as HTMLElement);
    });
    await waitFor(() => expect(wrap().style.top).toBe("42px"));
    top = 10;
    act(() => {
      fireEvent(window, new Event("resize"));
    });
    await waitFor(() => expect(wrap().style.top).toBe("12px"));
  });
});

describe("touch behaviour", () => {
  const block = (text: string) => Array.from(editor!.view.dom.children).find((el) => el.textContent === text) as HTMLElement;

  async function mountTouch(coarse = false) {
    setCoarse(coarse);
    await mount({ content: "one\n\ntwo\n\nthree\n" });
    act(() => {
      fireEvent.focus(editor!.view.dom);
      editor!.view.dispatch(editor!.state.tr.setSelection(TextSelection.create(editor!.state.doc, 2)));
    });
  }

  it("mouse keeps the draggable handle", async () => {
    await mountTouch();
    expect((await screen.findByRole("button", { name: m.handle.label })).getAttribute("draggable")).toBe("true");
  });

  it("a coarse primary pointer makes the handle non-draggable and its dragstart inert", async () => {
    await mountTouch(true);
    const handle = await screen.findByRole("button", { name: m.handle.label });
    expect(handle.getAttribute("draggable")).toBe("false");
    const setData = vi.fn();
    const event = new Event("dragstart", { bubbles: true, cancelable: true });
    Object.assign(event, { dataTransfer: { setData, clearData: vi.fn() } });
    act(() => {
      handle.dispatchEvent(event);
    });
    expect(setData).not.toHaveBeenCalled();
    expect(editor!.view.dragging).toBeNull();
  });

  it("a finger turns dragging off and a mouse turns it back on", async () => {
    await mountTouch();
    const handle = await screen.findByRole("button", { name: m.handle.label });
    pointer("pointerdown", block("one"), { pointerType: "touch" });
    await waitFor(() => expect(handle.getAttribute("draggable")).toBe("false"));
    pointer("pointerup", block("one"), { pointerType: "touch" });
    pointer("pointerdown", block("one"), { pointerType: "mouse" });
    await waitFor(() => expect(handle.getAttribute("draggable")).toBe("true"));
  });

  it("keyboard reorder still works with dragging off", async () => {
    await mountTouch(true);
    const handle = await screen.findByRole("button", { name: m.handle.label });
    fireEvent.keyDown(handle, { key: "ArrowDown", altKey: true });
    expect(editor!.state.doc.child(0).textContent).toBe("two");
  });
});

describe("long press", () => {
  async function setup(content = "one\n\ntwo\n\nthree\n") {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    setCoarse(true);
    editor = null;
    await act(async () => {
      render(<Harness content={content} />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(editor?.view.dom).toBeTruthy();
    act(() => {
      fireEvent.focus(editor!.view.dom);
      editor!.view.dispatch(editor!.state.tr.setSelection(TextSelection.create(editor!.state.doc, 2)));
    });
  }

  const block = (text: string) => Array.from(editor!.view.dom.children).find((el) => el.textContent === text) as HTMLElement;
  const openMenu = () => screen.queryByRole("menu", { name: m.blockMenu.label });
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  async function pressBlock(text: string) {
    const target = block(text);
    pointer("pointerdown", target, { pointerType: "touch", clientX: 10, clientY: 10 });
    await advance(LONG_PRESS_MS + 10);
    return target;
  }

  it("uses the 500 ms / 10 px / 100 ms constants of the KB handle", () => {
    expect([LONG_PRESS_MS, LONG_PRESS_MOVE_PX, LONG_PRESS_RESET_MS]).toEqual([500, 10, 100]);
  });

  it("opens the block menu of the pressed block after the threshold", async () => {
    await setup();
    pointer("pointerdown", block("two"), { pointerType: "touch", clientX: 10, clientY: 10 });
    await advance(LONG_PRESS_MS - 50);
    expect(openMenu()).toBeNull();
    await advance(100);
    expect(openMenu()).not.toBeNull();
  });

  it("does not suppress text selection: selectstart is never prevented", async () => {
    await setup();
    const target = block("two");
    pointer("pointerdown", target, { pointerType: "touch" });
    const pending = new Event("selectstart", { bubbles: true, cancelable: true });
    act(() => {
      target.dispatchEvent(pending);
    });
    expect(pending.defaultPrevented).toBe(false);
    await advance(LONG_PRESS_MS + 10);
    const fired = new Event("selectstart", { bubbles: true, cancelable: true });
    act(() => {
      target.dispatchEvent(fired);
    });
    expect(fired.defaultPrevented).toBe(false);
  });

  it("does not open over an expanded selection", async () => {
    await setup();
    act(() => {
      editor!.view.dispatch(editor!.state.tr.setSelection(TextSelection.create(editor!.state.doc, 1, 3)));
    });
    await pressBlock("two");
    expect(openMenu()).toBeNull();
  });

  it("leaves links to their native menu", async () => {
    await setup("[docs](https://example.com)\n\ntwo\n");
    const link = editor!.view.dom.querySelector("a") as HTMLElement;
    pointer("pointerdown", link, { pointerType: "touch" });
    await advance(LONG_PRESS_MS + 10);
    expect(openMenu()).toBeNull();
    const ctx = new Event("contextmenu", { bubbles: true, cancelable: true });
    act(() => {
      link.dispatchEvent(ctx);
    });
    expect(ctx.defaultPrevented).toBe(false);
  });

  it("prevents the native context menu only when the long press fired", async () => {
    await setup();
    const target = block("two");
    const early = new Event("contextmenu", { bubbles: true, cancelable: true });
    act(() => {
      target.dispatchEvent(early);
    });
    expect(early.defaultPrevented).toBe(false);
    await pressBlock("two");
    const late = new Event("contextmenu", { bubbles: true, cancelable: true });
    act(() => {
      target.dispatchEvent(late);
    });
    expect(late.defaultPrevented).toBe(true);
  });

  it("a contextmenu while the press is pending is the same gesture and opens the menu", async () => {
    await setup();
    const target = block("two");
    pointer("pointerdown", target, { pointerType: "touch" });
    await advance(100);
    const ctx = new Event("contextmenu", { bubbles: true, cancelable: true });
    act(() => {
      target.dispatchEvent(ctx);
    });
    expect(ctx.defaultPrevented).toBe(true);
    expect(openMenu()).not.toBeNull();
  });

  it("stops suppressing the context menu shortly after the press ends", async () => {
    await setup();
    const target = await pressBlock("two");
    pointer("pointerup", target, { pointerType: "touch" });
    const trailing = new Event("contextmenu", { bubbles: true, cancelable: true });
    act(() => {
      target.dispatchEvent(trailing);
    });
    expect(trailing.defaultPrevented).toBe(true);
    await advance(LONG_PRESS_RESET_MS + 10);
    const keyboard = new Event("contextmenu", { bubbles: true, cancelable: true });
    act(() => {
      target.dispatchEvent(keyboard);
    });
    expect(keyboard.defaultPrevented).toBe(false);
  });

  it("a wobble within the tolerance keeps the press alive", async () => {
    await setup();
    const target = block("two");
    pointer("pointerdown", target, { pointerType: "touch", clientX: 10, clientY: 10 });
    pointer("pointermove", target, { pointerType: "touch", clientX: 14, clientY: 13 });
    await advance(LONG_PRESS_MS + 10);
    expect(openMenu()).not.toBeNull();
  });

  it("moving more than the tolerance cancels it", async () => {
    await setup();
    const target = block("two");
    pointer("pointerdown", target, { pointerType: "touch", clientX: 10, clientY: 10 });
    pointer("pointermove", target, { pointerType: "touch", clientX: 10, clientY: 40 });
    await advance(LONG_PRESS_MS + 100);
    expect(openMenu()).toBeNull();
  });

  it("releasing, a pointer cancel or a scroll cancels it", async () => {
    await setup();
    const target = block("two");
    for (const stop of ["pointerup", "pointercancel", "scroll"]) {
      pointer("pointerdown", target, { pointerType: "touch" });
      if (stop === "scroll") {
        act(() => {
          document.dispatchEvent(new Event("scroll"));
        });
      } else {
        pointer(stop, target, { pointerType: "touch" });
      }
      await advance(LONG_PRESS_MS + 100);
      expect(openMenu()).toBeNull();
    }
  });

  it("does nothing for a mouse or pen press", async () => {
    await setup();
    const target = block("two");
    for (const pointerType of ["mouse", "pen"]) {
      pointer("pointerdown", target, { pointerType });
      await advance(LONG_PRESS_MS + 100);
      expect(openMenu()).toBeNull();
      pointer("pointerup", target, { pointerType });
    }
  });
});
