import type { ReactElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Editor as TiptapEditor } from "@tiptap/react";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import { CellSelection } from "@tiptap/pm/tables";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Editor } from "../Editor";
import { EditorDock } from "../menus/EditorDock";
import { dockStrings as t } from "../menus/dock-strings";
import { useKeyboardInset } from "../menus/use-keyboard-inset";

import { mountEditor, type TestEditorProps } from "./editor-harness";
import { destroyKbEditors, fakeAttachments } from "./kb-harness";

// The phone accessory bar (ALY-136.4; AC-07, AC-12, BR-02, D-07, NFR-02, NFR-03). jsdom has no layout, no keyboard and
// no real visualViewport: the inset comes from a mocked EventTarget, the breakpoint and the pointer from a mocked
// matchMedia. Real iOS/Android keyboard behaviour is checked by hand.

vi.mock("mermaid", () => ({ default: { initialize: vi.fn(), render: vi.fn() } }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { dismiss: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() }) }));
vi.setConfig({ testTimeout: 30_000 });

// ---- mocks ---------------------------------------------------------------------------------------------------------

interface FakeViewport extends EventTarget {
  height: number;
  offsetTop: number;
  scale?: number;
}
const originalViewport = Object.getOwnPropertyDescriptor(window, "visualViewport");
const originalMatchMedia = window.matchMedia;
const originalInnerHeight = window.innerHeight;
let listeners: Array<{ type: string; fn: EventListenerOrEventListenerObject }> = [];

function mockViewport(height: number, offsetTop = 0, inner = 800): FakeViewport {
  const target = new EventTarget();
  const vv = target as FakeViewport;
  vv.height = height;
  vv.offsetTop = offsetTop;
  const add = target.addEventListener.bind(target);
  const remove = target.removeEventListener.bind(target);
  vi.spyOn(target, "addEventListener").mockImplementation((type, fn, options) => {
    listeners.push({ type, fn: fn as EventListenerOrEventListenerObject });
    add(type, fn, options);
  });
  vi.spyOn(target, "removeEventListener").mockImplementation((type, fn, options) => {
    listeners = listeners.filter((l) => !(l.type === type && l.fn === fn));
    remove(type, fn, options);
  });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: inner });
  Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
  return vv;
}
const frame = () => act(async () => void (await new Promise((done) => setTimeout(done, 40))));

const mediaListeners = new Map<(event: { matches: boolean }) => void, string>();
const answer = (query: string) => (mediaState.narrow && query.includes("max-width")) || (mediaState.coarse && query.includes("pointer: coarse"));
let mediaState = { narrow: false, coarse: false };
function mockMedia(next: { narrow?: boolean; coarse?: boolean }) {
  mediaState = { narrow: !!next.narrow, coarse: !!next.coarse };
  window.matchMedia = ((query: string) => ({
    get matches() {
      return answer(query);
    },
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: (_type: string, fn: (event: { matches: boolean }) => void) => void mediaListeners.set(fn, query),
    removeEventListener: (_type: string, fn: (event: { matches: boolean }) => void) => void mediaListeners.delete(fn),
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}
/** A runtime change of the media (rotation, window resize): updates the answers and notifies every subscriber. */
function changeMedia(next: { narrow?: boolean; coarse?: boolean }) {
  mediaState = { narrow: !!next.narrow, coarse: !!next.coarse };
  act(() => {
    mediaListeners.forEach((query, fn) => fn({ matches: answer(query) }));
  });
}

beforeEach(() => {
  listeners = [];
  mediaListeners.clear();
  mockMedia({});
});
afterEach(() => {
  cleanup();
  destroyKbEditors();
  vi.restoreAllMocks();
  window.matchMedia = originalMatchMedia;
  Object.defineProperty(window, "innerHeight", { configurable: true, value: originalInnerHeight });
  if (originalViewport) Object.defineProperty(window, "visualViewport", originalViewport);
  else delete (window as unknown as { visualViewport?: unknown }).visualViewport;
});

// ---- helpers -------------------------------------------------------------------------------------------------------

const TABLE = "| a | b |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n";
const MERMAID = "```mermaid\ngraph TD\nA-->B\n```\n";
type Mounted = Awaited<ReturnType<typeof mountEditor>>;
const kbProps = (): TestEditorProps => ({ preset: "kb", services: { attachments: fakeAttachments().service } });
const mount = (value: string, props: TestEditorProps = {}): Promise<Mounted> => mountEditor(value, { preset: "base", ...props });
const accessory = (props: TestEditorProps = {}): TestEditorProps => ({ ...props, menus: (e) => <EditorDock editor={e} variant="accessory" /> });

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
const toolbars = () => screen.queryAllByRole("toolbar", { name: t.toolbarLabel });
const names = (bar: HTMLElement) => within(bar).queryAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent ?? "");

// ---- the inset hook ------------------------------------------------------------------------------------------------

function Probe(): ReactElement {
  return <output data-testid="inset">{useKeyboardInset()}</output>;
}

describe("useKeyboardInset (AC-07)", () => {
  it("is 0 without visualViewport", () => {
    delete (window as unknown as { visualViewport?: unknown }).visualViewport;
    render(<Probe />);
    expect(screen.getByTestId("inset").textContent).toBe("0");
  });

  it("is innerHeight - (offsetTop + height), follows resize and scroll, never negative", async () => {
    const vv = mockViewport(500, 0, 800);
    render(<Probe />);
    expect(screen.getByTestId("inset").textContent).toBe("300");
    vv.height = 450;
    vv.dispatchEvent(new Event("resize"));
    await waitFor(() => expect(screen.getByTestId("inset").textContent).toBe("350"));
    vv.offsetTop = 120; // iOS scrolls the page when the keyboard opens: offsetTop counts
    vv.dispatchEvent(new Event("scroll"));
    await waitFor(() => expect(screen.getByTestId("inset").textContent).toBe("230"));
    vv.height = 900;
    vv.dispatchEvent(new Event("resize"));
    await waitFor(() => expect(screen.getByTestId("inset").textContent).toBe("0"));
  });

  it("is 0 while pinch-zoomed (scale > 1): the smaller visual viewport is not a keyboard", async () => {
    const vv = mockViewport(500, 0, 800);
    render(<Probe />);
    expect(screen.getByTestId("inset").textContent).toBe("300");
    vv.scale = 2;
    vv.dispatchEvent(new Event("resize"));
    await waitFor(() => expect(screen.getByTestId("inset").textContent).toBe("0"));
  });

  it("coalesces a burst of events into one update and removes its listeners on unmount", async () => {
    const vv = mockViewport(500);
    const view = render(<Probe />);
    expect(listeners.map((l) => l.type).sort()).toEqual(["resize", "scroll"]);
    vv.height = 400;
    for (let i = 0; i < 5; i += 1) vv.dispatchEvent(new Event("resize"));
    await waitFor(() => expect(screen.getByTestId("inset").textContent).toBe("400"));
    view.unmount();
    expect(listeners).toEqual([]);
  });
});

// ---- the accessory bar ---------------------------------------------------------------------------------------------

describe("accessory bar (AC-07, NFR-02, NFR-03)", () => {
  it("is the same toolbar 'Block tools', fixed full width above the keyboard, scrolling sideways without wrapping", async () => {
    mockViewport(500, 0, 800);
    const { editor } = await mount("hello world\n", accessory());
    caret(editor, 3);
    const bar = await toolbar();
    expect(bar).toHaveAttribute("data-ay-editor-dock", "accessory");
    expect(bar).toHaveAttribute("aria-orientation", "horizontal");
    expect(bar.style.position).toBe("fixed");
    expect(bar.style.bottom).toBe("300px");
    expect(bar.style.left).toBe("0px");
    expect(bar.style.right).toBe("0px");
    expect(bar.className).toContain("overflow-x-auto");
    expect(bar.className).toContain("flex-nowrap");
    expect(bar.className).not.toContain("flex-wrap");
  });

  it("follows the keyboard: bottom tracks visualViewport resize/scroll", async () => {
    const vv = mockViewport(500, 0, 800);
    const { editor } = await mount("hello world\n", accessory());
    caret(editor, 3);
    const bar = await toolbar();
    expect(bar.style.bottom).toBe("300px");
    vv.height = 420;
    vv.dispatchEvent(new Event("resize"));
    await waitFor(() => expect(bar.style.bottom).toBe("380px"));
    vv.offsetTop = 50;
    vv.dispatchEvent(new Event("scroll"));
    await waitFor(() => expect(bar.style.bottom).toBe("330px"));
  });

  it("sits at the bottom edge without visualViewport and cleans its listeners when unmounted", async () => {
    delete (window as unknown as { visualViewport?: unknown }).visualViewport;
    const first = await mount("hello world\n", accessory());
    caret(first.editor, 3);
    expect((await toolbar()).style.bottom).toBe("0px");
    cleanup();
    const vv = mockViewport(500);
    const second = await mount("hello world\n", accessory());
    caret(second.editor, 3);
    await toolbar();
    expect(listeners.length).toBeGreaterThan(0);
    second.unmount();
    expect(listeners).toEqual([]);
    expect(vv.height).toBe(500);
  });

  it("does not hide while typing (that is the floating dock's rule)", async () => {
    const { editor } = await mount("hello world\n", accessory());
    caret(editor, 3);
    const bar = await toolbar();
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText("x"));
    });
    expect(bar.style.visibility).not.toBe("hidden");
  });

  it("is hidden for a read-only editor and when the editor is blurred", async () => {
    const ro = await mount("hello world\n", accessory({ readOnly: true }));
    caret(ro.editor, 3);
    await frame();
    expect(toolbars()).toHaveLength(0);
    cleanup();
    const { editor } = await mount("hello world\n", accessory());
    caret(editor, 3);
    await toolbar();
    act(() => {
      fireEvent.blur(editor.view.dom);
      editor.view.dom.blur();
    });
    await waitFor(() => expect(toolbars()).toHaveLength(0));
  });

  it("keeps showing Format and Turn into for a non-empty text selection (no floating bubble target on touch)", async () => {
    const { editor } = await mount("hello world\n", accessory());
    place(editor, (e) => TextSelection.create(e.state.doc, 1, 6));
    const bar = await toolbar();
    expect(bar).toHaveAttribute("data-ay-dock-context", "text");
    expect(names(bar)).toEqual(expect.arrayContaining(["Bold", "Italic", "Link", "Turn into"]));
    const bold = within(bar).getByRole("button", { name: "Bold" });
    expect(fireEvent.mouseDown(bold)).toBe(false);
    fireEvent.click(bold);
    await waitFor(() => expect(within(bar).getByRole("button", { name: "Bold" })).toHaveAttribute("aria-pressed", "true"));
    expect(editor.state.selection.from).toBe(1);
    expect(editor.state.selection.to).toBe(6);
  });

  it("a press prevents mousedown (no focus change) and the caret survives it", async () => {
    const { editor } = await mount("hello world\n", accessory());
    caret(editor, 3);
    const bar = await toolbar();
    const italic = within(bar).getByRole("button", { name: "Italic" });
    expect(fireEvent.mouseDown(italic)).toBe(false);
    fireEvent.click(italic);
    expect(editor.state.selection.from).toBe(3);
    expect(editor.isActive("italic")).toBe(true);
  });

  it("roving tabindex: one tab stop, arrows move, Esc returns to the editor", async () => {
    const { editor } = await mount("hello world\n", accessory());
    caret(editor, 3);
    const bar = await toolbar();
    const items = () => Array.from(bar.querySelectorAll<HTMLElement>("[data-ay-dock-item]"));
    expect(items().filter((i) => i.tabIndex === 0)).toHaveLength(1);
    act(() => items()[0].focus());
    fireEvent.keyDown(items()[0], { key: "ArrowRight" });
    expect(document.activeElement).toBe(items()[1]);
    fireEvent.keyDown(items()[1], { key: "Escape" });
    expect(document.activeElement).toBe(editor.view.dom);
  });

  it("Turn into opens a menu and the bar stays while it is open", async () => {
    const { editor } = await mount("hello world\n", accessory());
    caret(editor, 3);
    const bar = await toolbar();
    const trigger = within(bar).getByRole("button", { name: t.turnInto });
    fireEvent.mouseDown(trigger);
    fireEvent.click(trigger);
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitemradio").length).toBeGreaterThan(3);
    expect(toolbars()).toHaveLength(1);
    // The menu hangs ABOVE the bar (side=top for the accessory), proved by the popover's data-side.
    const layer = menu.closest("[data-side]");
    expect(layer?.getAttribute("data-side")).toBe("top");
  });

  it("Cmd/Ctrl+K from the bar is prevented and opens the editor palette (default menus, coarse pointer)", async () => {
    mockMedia({ coarse: true });
    const { editor } = await mount("hello world\n");
    caret(editor, 3);
    const bar = await toolbar();
    expect(bar).toHaveAttribute("data-ay-editor-dock", "accessory");
    const event = new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true });
    act(() => {
      within(bar).getByRole("button", { name: "Bold" }).dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(await screen.findByRole("dialog", { name: t.palette.label })).toBeInTheDocument();
  });
});

describe("room for the bar and runtime variant flip (AC-07)", () => {
  const margin = (editor: TiptapEditor) => editor.view.props.scrollMargin as { bottom: number } | number | undefined;
  // ProseMirror's defaults when unset: margin 5, threshold 0.
  const bottomOf = (v: { bottom: number } | number | undefined, fallback = 5) => (typeof v === "number" ? v : (v?.bottom ?? fallback));
  const thresholdOf = (editor: TiptapEditor) => bottomOf(editor.view.props.scrollThreshold as { bottom: number } | number | undefined, 0);

  it("reserves the bar's height in scrollMargin/scrollThreshold while visible and restores the originals after", async () => {
    const { editor } = await mount("hello world\n", accessory());
    const baseMargin = bottomOf(margin(editor));
    const baseThreshold = thresholdOf(editor);
    caret(editor, 3);
    const bar = await toolbar();
    const height = bar.offsetHeight || 52;
    await waitFor(() => expect(bottomOf(margin(editor))).toBeGreaterThanOrEqual(baseMargin + height));
    expect(thresholdOf(editor)).toBeGreaterThanOrEqual(baseThreshold + height);
    // The editor's own handlers are kept (merged, not clobbered).
    expect(editor.view.props.handleDOMEvents ?? editor.view.props.attributes).toBeDefined();
    act(() => {
      fireEvent.blur(editor.view.dom);
      editor.view.dom.blur();
    });
    await waitFor(() => expect(toolbars()).toHaveLength(0));
    // The originals come back in the passive-effect cleanup, which can flush after the bar left the DOM.
    await waitFor(() => expect(bottomOf(margin(editor))).toBe(baseMargin));
    expect(thresholdOf(editor)).toBe(baseThreshold);
  });

  it("the floating dock reserves nothing, and unmounting the bar restores the margins", async () => {
    const floating = await mount("hello world\n");
    const base = bottomOf(margin(floating.editor));
    caret(floating.editor, 3);
    await toolbar();
    expect(bottomOf(margin(floating.editor))).toBe(base);
    cleanup();
    const phone = await mount("hello world\n", accessory());
    caret(phone.editor, 3);
    await toolbar();
    await waitFor(() => expect(bottomOf(margin(phone.editor))).toBeGreaterThan(base));
    const editor = phone.editor;
    phone.unmount();
    if (!editor.isDestroyed) expect(bottomOf(margin(editor))).toBe(base);
  });

  it("survives host re-renders of the REAL Editor (TipTap compares options on every render) and keeps editorProps untouched", async () => {
    mockMedia({ coarse: true });
    const onChange = vi.fn();
    let editor: TiptapEditor | null = null;
    const ready = (e: TiptapEditor) => {
      editor = e;
    };
    const view = render(<Editor value={"hello\n"} preset="base" mode="controlled" onChange={onChange} onEditorReady={ready} aria-label="a" />);
    await waitFor(() => expect(editor).not.toBeNull());
    const e = editor as unknown as TiptapEditor;
    const optionsBefore = e.options.editorProps;
    const base = bottomOf(margin(e));
    const baseThreshold = thresholdOf(e);
    caret(e, 3);
    const bar = await toolbar();
    const height = bar.offsetHeight || 52;
    await waitFor(() => expect(bottomOf(margin(e))).toBeGreaterThanOrEqual(base + height));
    expect(e.options.editorProps).toBe(optionsBefore);
    view.rerender(<Editor value={"hello\n"} preset="base" mode="controlled" onChange={onChange} onEditorReady={ready} aria-label="b" />);
    view.rerender(<Editor value={"hello again\n"} preset="base" mode="controlled" onChange={onChange} onEditorReady={ready} aria-label="b" />);
    await frame();
    expect(editor).toBe(e);
    expect(bottomOf(margin(e))).toBeGreaterThanOrEqual(base + height);
    expect(thresholdOf(e)).toBeGreaterThanOrEqual(baseThreshold + height);
    expect(e.options.editorProps).toBe(optionsBefore);
    view.unmount();
    if (!e.isDestroyed) expect(bottomOf(margin(e))).toBe(base);
  });

  it("flipping wide -> narrow at runtime keeps the editor and its selection and never shows both variants", async () => {
    const { editor } = await mount("hello world\n");
    caret(editor, 3);
    expect((await toolbar()).getAttribute("data-ay-editor-dock")).toBe("floating");
    const base = bottomOf(margin(editor));
    changeMedia({ narrow: true });
    await waitFor(() => expect(toolbars().map((b) => b.getAttribute("data-ay-editor-dock"))).toEqual(["accessory"]));
    expect(editor.isDestroyed).toBe(false);
    expect(editor.state.selection.from).toBe(3);
    expect(document.querySelectorAll(".ProseMirror")).toHaveLength(1);
    await waitFor(() => expect(bottomOf(margin(editor))).toBeGreaterThan(base));
    changeMedia({});
    await waitFor(() => expect(toolbars().map((b) => b.getAttribute("data-ay-editor-dock"))).toEqual(["floating"]));
    expect(editor.state.selection.from).toBe(3);
    await waitFor(() => expect(bottomOf(margin(editor))).toBe(base));
  });
});

describe("contexts on a phone (D-07: diagrams are read-first; tables get the table tools, ALY-137.3)", () => {
  // ALY-137.3 (AC-04, AC-06): the dock's table tools replace the floating table controls, which phones had too.
  it("a table offers the same table tools as the floating dock", async () => {
    const { editor } = await mount(TABLE, accessory(kbProps()));
    place(editor, (e) => CellSelection.create(e.state.doc, posOf(e, "tableCell")));
    const bar = await toolbar();
    expect(bar).toHaveAttribute("data-ay-dock-context", "table");
    expect(names(bar)).toEqual([
      t.table.addRowBefore, t.table.addRowAfter, t.table.deleteRow, t.table.headerRow,
      t.table.addColumnBefore, t.table.addColumnAfter, t.table.deleteColumn,
      t.align.left, t.align.center, t.align.right, t.align.none,
      t.table.deleteTable,
    ]);
  });

  it("a diagram NodeSelection keeps the bar with Copy source and Delete block only", async () => {
    const { editor } = await mount(MERMAID, accessory(kbProps()));
    place(editor, (e) => NodeSelection.create(e.state.doc, posOf(e, "kbMermaid")));
    const bar = await toolbar();
    expect(bar).toHaveAttribute("data-ay-dock-context", "diagram");
    expect(names(bar)).toEqual([t.copySource, t.deleteBlock]);
  });
});

// ---- who renders which variant -------------------------------------------------------------------------------------

describe("variant choice (AC-07)", () => {
  async function mountDefault(preset: "base" | "kb") {
    const m = await mount("hello world\n", preset === "kb" ? kbProps() : {});
    caret(m.editor, 3);
    await toolbar();
    return m;
  }

  it("wide viewport and fine pointer: the floating dock only", async () => {
    await mountDefault("base");
    expect(toolbars().map((b) => b.getAttribute("data-ay-editor-dock"))).toEqual(["floating"]);
  });

  it.each([
    ["narrow viewport", { narrow: true }],
    ["coarse pointer", { coarse: true }],
  ])("%s: the accessory bar only, never both", async (_name, media) => {
    mockMedia(media);
    await mountDefault("base");
    expect(toolbars().map((b) => b.getAttribute("data-ay-editor-dock"))).toEqual(["accessory"]);
  });

  it("the kb preset gets it too", async () => {
    mockMedia({ coarse: true });
    await mountDefault("kb");
    expect(toolbars().map((b) => b.getAttribute("data-ay-editor-dock"))).toEqual(["accessory"]);
  });
});

// ---- per-preset matrix (AC-12) -------------------------------------------------------------------------------------

function Minimal({ content, marksOnly }: { content: string; marksOnly?: boolean }): ReactElement {
  const editor = useEditor({ extensions: [StarterKit.configure({ link: false, heading: false, blockquote: false, codeBlock: false, bulletList: false, orderedList: false, listItem: false, horizontalRule: false, strike: false, code: false } as never)], content });
  return (
    <>
      <EditorContent editor={editor} />
      {editor ? <EditorDock editor={editor} variant="accessory" marksOnly={marksOnly} /> : null}
    </>
  );
}
async function minimal(props: { marksOnly?: boolean }): Promise<TiptapEditor> {
  render(<Minimal content="<p>hello world</p>" {...props} />);
  await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull());
  return (document.querySelector(".ProseMirror") as unknown as { editor: TiptapEditor }).editor;
}

describe("per-preset matrix on the accessory (AC-12)", () => {
  it("base shows Table/Diagram/Callout/Divider/Task list on an empty line; kb adds Image", async () => {
    const base = await mount("", accessory());
    caret(base.editor, 1);
    expect(names(await toolbar())).toEqual(["Table", "Diagram", "Callout", "Divider", "Task list"]);
    cleanup();
    const kb = await mount("", accessory(kbProps()));
    caret(kb.editor, 1);
    expect(names(await toolbar())).toEqual(["Table", "Diagram", "Image", "Callout", "Divider", "Task list"]);
  });

  it("a minimal schema shows only the marks it has plus Turn into", async () => {
    const editor = await minimal({});
    caret(editor, 3);
    expect(names(await toolbar())).toEqual(["Bold", "Italic", "Turn into"]);
  });

  it("marksOnly (the future comment preset on coarse pointers): basic marks only, no Turn into, no Link", async () => {
    const editor = await minimal({ marksOnly: true });
    caret(editor, 3);
    expect(names(await toolbar())).toEqual(["Bold", "Italic"]);
  });

  it("marksOnly shows on an empty line too (marks apply to what is typed next)", async () => {
    render(<Minimal content="" marksOnly />);
    await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull());
    const editor = (document.querySelector(".ProseMirror") as unknown as { editor: TiptapEditor }).editor;
    caret(editor, 1);
    expect(names(await toolbar())).toEqual(["Bold", "Italic"]);
  });
});
