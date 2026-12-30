import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { editorSurface } from "../../editor/styles/editor-classes";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";

import { Document, type DocumentProps } from "../..";

// Editable Document body (ALY-70.2, AC-02, BR-02, D-02): with `onChange` and not `readOnly`, the body is the
// v2 Editor (same lazy chunk as the viewer), always editing, and every edit reaches
// `onChange`. jsdom never loads TipTap: both components are mocked and their props recorded.

interface EditorProps {
  value: string;
  onChange?: (markdown: string) => void;
  onSave: (markdown: string) => Promise<void>;
  mode?: string;
  preset?: string;
  changeDebounceMs?: number;
  extensions?: unknown[];
  placeholder?: string;
  onEditorReady?: (editor: unknown) => void;
}
const editor = vi.hoisted(() => ({ props: [] as EditorProps[], fake: null as unknown }));

vi.mock("../editor-module", () => ({
  EDITOR_CHUNK_MARKER: "mock-chunk-marker",
  MarkdownViewer: ({ content }: { content: string }) => <div data-testid="markdown-viewer">{content}</div>,
  Editor: (props: EditorProps) => {
    editor.props.push(props);
    useEffect(() => {
      if (editor.fake) props.onEditorReady?.(editor.fake);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return (
      <textarea aria-label="Body editor" defaultValue={props.value} onChange={(event) => props.onChange?.(event.target.value)} />
    );
  },
}));

const lastEditor = () => editor.props[editor.props.length - 1];

const original = window.matchMedia;
/** jsdom has no layout: answer the md breakpoint query explicitly (desktop = md and up). */
function setViewport(desktop: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: query === MD_MEDIA_QUERY ? desktop : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}
afterEach(() => {
  window.matchMedia = original;
  editor.props.length = 0;
});

function base(overrides: Partial<DocumentProps> = {}): DocumentProps {
  return { title: "Notes", icon: { text: "NO" }, value: "Body", ...overrides };
}

describe("Document editable body (AC-02)", () => {
  it("lazy-loads the v2 Editor for an editable body and reports every edit through onChange", async () => {
    setViewport(true);
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Document {...base({ onChange })} />);
    const input = await screen.findByRole("textbox", { name: "Body editor" });
    expect(screen.queryByTestId("markdown-viewer")).not.toBeInTheDocument();
    await user.type(input, " more");
    expect(onChange).toHaveBeenLastCalledWith("Body more");
  });

  it("forwards the optional placeholder to the editor and leaves it undefined by default", async () => {
    setViewport(true);
    const first = render(<Document {...base({ onChange: vi.fn(), placeholder: "Type here" })} />);
    await screen.findByRole("textbox", { name: "Body editor" });
    expect(lastEditor().placeholder).toBe("Type here");
    first.unmount();
    editor.props.length = 0;
    render(<Document {...base({ onChange: vi.fn() })} />);
    await screen.findByRole("textbox", { name: "Body editor" });
    expect(lastEditor().placeholder).toBeUndefined();
  });

  it("passes the base preset by default, the caller's preset when given, and keeps debounced controlled changes", async () => {
    setViewport(true);
    render(<Document {...base({ value: "# Spec\n\n- [AC-01] text", onChange: vi.fn() })} />);
    await screen.findByRole("textbox", { name: "Body editor" });
    const props = lastEditor();
    expect(props.value).toBe("# Spec\n\n- [AC-01] text");
    expect(props.preset).toBe("base");
    expect(props.mode ?? "controlled").toBe("controlled");
    expect(props.changeDebounceMs).toBe(300);
  });

  it("forwards an explicit non-default preset prop to the editor, and remounts it when the preset changes", async () => {
    setViewport(true);
    // No second preset exists yet (`kb` lands with ALY-73.18): a cast name detects a dropped prop.
    const other = "other-preset" as unknown as NonNullable<DocumentProps["preset"]>;
    const { rerender } = render(<Document {...base({ onChange: vi.fn(), preset: other })} />);
    const first = await screen.findByRole("textbox", { name: "Body editor" });
    expect(lastEditor().preset).toBe("other-preset");
    rerender(<Document {...base({ onChange: vi.fn(), preset: "base" })} />);
    const second = await screen.findByRole("textbox", { name: "Body editor" });
    expect(lastEditor().preset).toBe("base");
    expect(second).not.toBe(first);
  });

  it("swallows Cmd/Ctrl+S pressed in the title (no browser save dialog) without reporting anything; read-only keeps the browser default", async () => {
    setViewport(true);
    const onChange = vi.fn();
    const { rerender } = render(<Document {...base({ onChange, onTitleChange: vi.fn() })} />);
    await screen.findByRole("textbox", { name: "Body editor" });
    const title = screen.getByRole("textbox", { name: "Title" });
    expect(fireEvent.keyDown(title, { key: "s", ctrlKey: true })).toBe(false);
    expect(fireEvent.keyDown(title, { key: "S", metaKey: true })).toBe(false);
    expect(fireEvent.keyDown(title, { key: "s" })).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
    rerender(<Document {...base({ onChange, readOnly: true })} />);
    expect(fireEvent.keyDown(screen.getByRole("heading", { level: 1 }), { key: "s", ctrlKey: true })).toBe(true);
  });

  it("treats Cmd/Ctrl+S as a flush only: onSave resolves without reporting the markdown twice", async () => {
    setViewport(true);
    const onChange = vi.fn();
    render(<Document {...base({ onChange })} />);
    await screen.findByRole("textbox", { name: "Body editor" });
    await expect(lastEditor().onSave("Body")).resolves.toBeUndefined();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("renders the viewer, never the editor, when read-only or without onChange", async () => {
    setViewport(true);
    const { unmount } = render(<Document {...base({ readOnly: true, onChange: vi.fn() })} />);
    expect(await screen.findByTestId("markdown-viewer")).toHaveTextContent("Body");
    expect(screen.queryByRole("textbox", { name: "Body editor" })).not.toBeInTheDocument();
    unmount();
    render(<Document {...base()} />);
    expect(await screen.findByTestId("markdown-viewer")).toHaveTextContent("Body");
    expect(screen.queryByRole("textbox", { name: "Body editor" })).not.toBeInTheDocument();
    expect(editor.props).toHaveLength(0);
  });

  it("keeps the editor (whose sticky menu bar is z-20) inside the isolated scroller, under the z-10 dock", async () => {
    setViewport(true);
    const { container } = render(<Document {...base({ onChange: vi.fn(), dockActions: [{ id: "a", label: "A", onSelect: () => {} }] })} />);
    const input = await screen.findByRole("textbox", { name: "Body editor" });
    const classes = (element: Element | null) => (element?.className ?? "").split(/\s+/);
    const root = container.firstElementChild;
    const scroller = container.querySelector('[data-part="scroll"]');
    const toolbar = screen.getByRole("toolbar", { name: "Panels" });
    // The scroller is a stacking context: any z-index inside it (the editor's sticky z-20 MenuBar) only
    // orders content within it, and the dock, a later positioned sibling with z-10, paints above it all.
    expect(scroller?.contains(input)).toBe(true);
    expect(classes(scroller)).toContain("isolate");
    expect(toolbar.parentElement).toBe(root);
    expect(classes(toolbar)).toContain("z-10");
    // The root is a stacking context too, so the dock's z-10 never competes with the page around it.
    expect(classes(root)).toEqual(expect.arrayContaining(["relative", "isolate", "h-full", "overflow-hidden"]));
  });

  it("swaps the editor for the viewer when the Document turns read-only", async () => {
    setViewport(true);
    const onChange = vi.fn();
    const { rerender } = render(<Document {...base({ onChange })} />);
    await screen.findByRole("textbox", { name: "Body editor" });
    rerender(<Document {...base({ onChange, readOnly: true })} />);
    expect(await screen.findByTestId("markdown-viewer")).toHaveTextContent("Body");
    expect(screen.queryByRole("textbox", { name: "Body editor" })).not.toBeInTheDocument();
  });
});

describe("Document editing on mobile (KB-Mobile-Note: the format bar replaces the dock)", () => {
  const DOCK = [{ id: "links", label: "Links", onSelect: () => {} }];

  it("hides the dock below md while the body editor has focus, and brings it back on blur", async () => {
    setViewport(false);
    const user = userEvent.setup();
    render(<Document {...base({ onChange: vi.fn(), dockActions: DOCK })} />);
    const input = await screen.findByRole("textbox", { name: "Body editor" });
    expect(screen.getByRole("toolbar", { name: "Panels" })).toBeInTheDocument();
    await user.click(input);
    expect(screen.queryByRole("toolbar", { name: "Panels" })).not.toBeInTheDocument();
    act(() => input.blur());
    expect(screen.getByRole("toolbar", { name: "Panels" })).toBeInTheDocument();
  });

  it("keeps the dock while focus is elsewhere on mobile (title), and while editing at md and up", async () => {
    setViewport(false);
    const user = userEvent.setup();
    const { unmount } = render(<Document {...base({ onChange: vi.fn(), onTitleChange: vi.fn(), dockActions: DOCK })} />);
    await screen.findByRole("textbox", { name: "Body editor" });
    await user.click(screen.getByRole("textbox", { name: "Title" }));
    expect(screen.getByRole("toolbar", { name: "Panels" })).toBeInTheDocument();
    unmount();

    setViewport(true);
    render(<Document {...base({ onChange: vi.fn(), dockActions: DOCK })} />);
    await user.click(await screen.findByRole("textbox", { name: "Body editor" }));
    expect(screen.getByRole("toolbar", { name: "Panels" })).toBeInTheDocument();
  });

  it("does not keep a stale editing focus: editor focused -> read-only -> editable again shows the dock", async () => {
    setViewport(false);
    const user = userEvent.setup();
    const onChange = vi.fn();
    const { rerender } = render(<Document {...base({ onChange, dockActions: DOCK })} />);
    await user.click(await screen.findByRole("textbox", { name: "Body editor" }));
    expect(screen.queryByRole("toolbar", { name: "Panels" })).not.toBeInTheDocument();
    rerender(<Document {...base({ onChange, dockActions: DOCK, readOnly: true })} />);
    rerender(<Document {...base({ onChange, dockActions: DOCK })} />);
    await screen.findByRole("textbox", { name: "Body editor" });
    expect(screen.getByRole("toolbar", { name: "Panels" })).toBeInTheDocument();
  });

  it("shows the dock again when focus moves from the editor to the title or to a property popover", async () => {
    setViewport(false);
    const user = userEvent.setup();
    const status = {
      id: "status",
      label: "Status",
      value: "Draft",
      editable: true as const,
      renderEditor: () => <button type="button">Done</button>,
      onSave: vi.fn(),
    };
    render(<Document {...base({ onChange: vi.fn(), onTitleChange: vi.fn(), dockActions: DOCK, properties: [status] })} />);
    const input = await screen.findByRole("textbox", { name: "Body editor" });
    await user.click(input);
    expect(screen.queryByRole("toolbar", { name: "Panels" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("textbox", { name: "Title" }));
    expect(screen.getByRole("toolbar", { name: "Panels" })).toBeInTheDocument();
    await user.click(input);
    expect(screen.queryByRole("toolbar", { name: "Panels" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Status: Draft" }));
    expect(await screen.findByRole("dialog", { name: "Status" })).toBeInTheDocument();
    expect(screen.getByRole("toolbar", { name: "Panels" })).toBeInTheDocument();
  });

  it("does not keep a stale editing focus when the image policy flips (the editor remounts under a new key)", async () => {
    setViewport(false);
    const user = userEvent.setup();
    const onChange = vi.fn();
    const { rerender } = render(<Document {...base({ onChange, dockActions: DOCK })} />);
    const strict = await screen.findByRole("textbox", { name: "Body editor" });
    await user.click(strict);
    expect(screen.queryByRole("toolbar", { name: "Panels" })).not.toBeInTheDocument();
    rerender(<Document {...base({ onChange, dockActions: DOCK, kb: "default" })} />);
    const trusted = screen.getByRole("textbox", { name: "Body editor" });
    expect(trusted).not.toBe(strict);
    expect(screen.getByRole("toolbar", { name: "Panels" })).toBeInTheDocument();
    // Tracking goes on for the remounted editor.
    await user.click(trusted);
    expect(screen.queryByRole("toolbar", { name: "Panels" })).not.toBeInTheDocument();
  });

  it("brings the dock back when the Document turns read-only while the editor had focus", async () => {
    setViewport(false);
    const user = userEvent.setup();
    const onChange = vi.fn();
    const { rerender } = render(<Document {...base({ onChange, dockActions: DOCK })} />);
    await user.click(await screen.findByRole("textbox", { name: "Body editor" }));
    expect(screen.queryByRole("toolbar", { name: "Panels" })).not.toBeInTheDocument();
    rerender(<Document {...base({ onChange, dockActions: DOCK, readOnly: true })} />);
    expect(screen.getByRole("toolbar", { name: "Panels" })).toBeInTheDocument();
  });
});

// ALY-133 (AC-04, AC-05, AC-09): the loading body is the viewer's markup, the editor chunk preloads on idle or on
// intent, and the caret lands where the person clicked. jsdom has no layout or real caret: real-browser checks owed.
describe("Document editable body: loading, preload and caret", () => {
  const idle = { callbacks: [] as Array<() => void> };
  const textNodeOf = (root: Element) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    return walker.nextNode() as Text;
  };
  const body = () => document.querySelector('[data-part="body"]') as HTMLElement;
  const setup = () => {
    setViewport(true);
    idle.callbacks = [];
    vi.stubGlobal("requestIdleCallback", (cb: () => void) => idle.callbacks.push(cb));
    vi.stubGlobal("cancelIdleCallback", () => {});
  };
  const fakeEditor = () => {
    const calls = { select: vi.fn(), focus: vi.fn() };
    editor.fake = {
      isDestroyed: false,
      state: {
        doc: {
          descendants: (visit: (node: { isText: boolean; text: string }, pos: number) => boolean | void) => {
            visit({ isText: true, text: "Hello world" }, 1);
          },
        },
      },
      commands: { setTextSelection: calls.select, focus: calls.focus },
    };
    return calls;
  };
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    editor.fake = null;
    Reflect.deleteProperty(document, "caretRangeFromPoint");
  });

  it("shows the viewer's markup (same root classes, no skeleton) while the editor loads", () => {
    setup();
    render(<Document {...base({ value: "Hello world", onChange: vi.fn() })} />);
    expect(body()).toHaveAttribute("aria-busy", "true");
    const root = body().querySelector('[data-ay-editor^="viewer"].ay-editor');
    expect(root).not.toBeNull();
    expect(root).toHaveTextContent("Hello world");
    expect(root?.className).toBe(editorSurface({ mode: "viewer" }));
    expect(screen.queryByRole("textbox", { name: "Body editor" })).not.toBeInTheDocument();
  });

  it("loads the editor chunk when the browser is idle, not before", async () => {
    setup();
    render(<Document {...base({ onChange: vi.fn() })} />);
    expect(idle.callbacks).toHaveLength(1);
    expect(screen.queryByRole("textbox", { name: "Body editor" })).not.toBeInTheDocument();
    act(() => idle.callbacks[0]());
    expect(await screen.findByRole("textbox", { name: "Body editor" })).toBeInTheDocument();
  });

  it("loads the editor chunk on hover intent without waiting for idle", async () => {
    setup();
    render(<Document {...base({ onChange: vi.fn() })} />);
    fireEvent.pointerEnter(body());
    expect(await screen.findByRole("textbox", { name: "Body editor" })).toBeInTheDocument();
    expect(idle.callbacks.length).toBeGreaterThan(0);
  });

  it("loads the editor chunk on focus intent", async () => {
    setup();
    render(<Document {...base({ onChange: vi.fn() })} />);
    fireEvent.focus(body());
    expect(await screen.findByRole("textbox", { name: "Body editor" })).toBeInTheDocument();
  });

  it("places the caret at the clicked text offset once the editor has loaded", async () => {
    setup();
    const calls = fakeEditor();
    render(<Document {...base({ value: "Hello world", onChange: vi.fn() })} />);
    const text = textNodeOf(body());
    // "Hello |world": five non-blank characters precede the click.
    document.caretRangeFromPoint = () => {
      const range = document.createRange();
      range.setStart(text, 6);
      range.collapse(true);
      return range;
    };
    pointer(body(), "pointerdown", 10, 5);
    pointer(body(), "pointerup", 10, 5);
    await screen.findByRole("textbox", { name: "Body editor" });
    await waitFor(() => expect(calls.select).toHaveBeenCalledWith(6));
    expect(calls.focus).toHaveBeenCalled();
  });

  it("starts editing on a tap (coarse pointer): the pointer-down loads the chunk and the caret follows (AC-09)", async () => {
    setup();
    const calls = fakeEditor();
    render(<Document {...base({ value: "Hello world", onChange: vi.fn() })} />);
    const text = textNodeOf(body());
    document.caretRangeFromPoint = () => {
      const range = document.createRange();
      // End of the text: ten non-blank characters precede it (the position is 1 + 11 characters).
      range.setStart(text, 11);
      range.collapse(true);
      return range;
    };
    pointer(body(), "pointerdown", 90, 5);
    pointer(body(), "pointerup", 90, 5);
    await screen.findByRole("textbox", { name: "Body editor" });
    await waitFor(() => expect(calls.select).toHaveBeenCalledWith(12));
  });

  const pointer = (target: Element, type: string, clientX: number, clientY: number) =>
    fireEvent(target, new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY }));
  const clickAt = (offsetInText: number) => {
    const text = textNodeOf(body());
    document.caretRangeFromPoint = () => {
      const range = document.createRange();
      range.setStart(text, offsetInText);
      range.collapse(true);
      return range;
    };
  };

  it.each([
    ["moves beyond the slop (a scroll or a selection drag)", (el: HTMLElement) => {
      pointer(el, "pointermove", 10, 60);
      pointer(el, "pointerup", 10, 60);
    }],
    ["is cancelled", (el: HTMLElement) => {
      fireEvent(el, new Event("pointercancel", { bubbles: true }));
      pointer(el, "pointerup", 10, 5);
    }],
    ["is released far from where it started", (el: HTMLElement) => {
      pointer(el, "pointerup", 80, 5);
    }],
  ])("drops the pending caret when the press %s: focus is not stolen", async (_name, finish) => {
    setup();
    const calls = fakeEditor();
    render(<Document {...base({ value: "Hello world", onChange: vi.fn() })} />);
    clickAt(6);
    pointer(body(), "pointerdown", 10, 5);
    finish(body());
    await screen.findByRole("textbox", { name: "Body editor" });
    expect(calls.select).not.toHaveBeenCalled();
    expect(calls.focus).not.toHaveBeenCalled();
  });

  it("does not commit the caret on a press that was never released", async () => {
    setup();
    const calls = fakeEditor();
    render(<Document {...base({ value: "Hello world", onChange: vi.fn() })} />);
    clickAt(6);
    pointer(body(), "pointerdown", 10, 5);
    await screen.findByRole("textbox", { name: "Body editor" });
    expect(calls.select).not.toHaveBeenCalled();
  });

  it("does not move the caret when the editor loads without a click (autofocus and ?edit=1 stay the screen's)", async () => {
    setup();
    const calls = fakeEditor();
    render(<Document {...base({ value: "Hello world", onChange: vi.fn() })} />);
    act(() => idle.callbacks[0]());
    await screen.findByRole("textbox", { name: "Body editor" });
    expect(calls.select).not.toHaveBeenCalled();
    expect(calls.focus).not.toHaveBeenCalled();
  });
});
