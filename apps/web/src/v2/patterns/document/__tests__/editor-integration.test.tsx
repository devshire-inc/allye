import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/react";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { Document, type DocumentProps } from "@v2/patterns";

// Document with the REAL editor chunk (ALY-70.2; AC-02, NFR-01): no mock of ./editor-module, so TipTap
// runs in jsdom as in markdown-editor-sync.test.tsx. Mermaid itself is mocked (it needs a real layout) and
// counted, to prove it loads on demand. The v2 Mermaid view reads `data-theme` of the document element (no provider needed).

const mermaid = vi.hoisted(() => ({
  loads: 0,
  initialize: vi.fn(),
  render: vi.fn(async () => ({ svg: '<svg data-testid="mermaid-svg"></svg>' })),
}));
vi.mock("mermaid", () => {
  mermaid.loads += 1;
  return { default: { initialize: mermaid.initialize, render: mermaid.render } };
});

// ProseMirror measures ranges when focusing / scrolling the selection; jsdom has no layout.
const emptyRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }) as unknown as DOMRectList;
Range.prototype.getClientRects = emptyRects;
Range.prototype.getBoundingClientRect = () => new DOMRect();
Element.prototype.getClientRects = Element.prototype.getClientRects ?? emptyRects;

// The first test used to pay the cold import of the real editor chunk (TipTap, marked) inside RTL's 1000 ms
// waitFor, which a loaded 4-worker run can exceed: warm the module once (it does not import mermaid, which only
// loads when a diagram renders, so the AC-02 load count below is unaffected), and give the waits more room.
beforeAll(() => import("@v2/patterns/document/editor-module"), 20_000);
const SLOW = { timeout: 10_000 };

function base(overrides: Partial<DocumentProps> = {}): DocumentProps {
  return { title: "Doc", icon: { text: "DO" }, value: "Body", ...overrides };
}

/** The live TipTap editor of the rendered body (Tiptap sets `editor` on its ProseMirror root). */
async function liveEditor(container: HTMLElement): Promise<Editor> {
  const root = await waitFor(() => {
    const element = container.querySelector<HTMLElement & { editor?: Editor }>(".ProseMirror");
    expect(element?.editor).toBeDefined();
    return element as HTMLElement & { editor: Editor };
  }, SLOW);
  return root.editor;
}

const type = (editor: Editor, text: string) =>
  act(() => {
    editor.view.dispatch(editor.state.tr.insertText(text, editor.state.doc.content.size - 1));
  });

describe("Document editable body, real editor", () => {
  it("is the v2 Editor with the base preset: strict images come from the preset default", async () => {
    // The v2 list: the schema, the Mermaid block and the menus come from the editor's `base` preset; the Document
    // adds only the inert images of the strict policy. Adding one changes this contract: update the docs with it.
    const { extensionsForPreset } = await import("@v2/patterns/editor/presets/registry");
    const names = extensionsForPreset("base").map((extension) => extension.name);
    expect(names).toContain("kbMermaid");
    // The strict images are the editor's own default now (ALY-73.25): the Document passes only `images`.
    expect(names).toContain("editorStrictImages");
    expect(extensionsForPreset("base", {}, undefined, "trusted").map((extension) => extension.name)).not.toContain("editorStrictImages");
  });

  it("renders a mermaid fence of an editable body as a live diagram, loading mermaid only then (AC-02)", async () => {
    const loadsBefore = mermaid.loads;
    const { container } = render(<Document {...base({ value: "```mermaid\ngraph TD; A-->B\n```", onChange: vi.fn() })} />);
    await liveEditor(container);
    // The NodeView is a React portal of EditorContent: it can commit a tick after the editor itself.
    await waitFor(() => expect(container.querySelector("[data-kb-mermaid]")).not.toBeNull(), SLOW);
    await waitFor(() => expect(mermaid.render).toHaveBeenCalledWith(expect.any(String), "graph TD; A-->B"), SLOW);
    expect(mermaid.loads).toBe(loadsBefore + 1);
    expect(await screen.findByTestId("mermaid-svg")).toBeInTheDocument();
    // No `data-theme` on the document element: the v2 default (dark) applies, on the Allye base theme (ALY-255 D-11).
    expect(mermaid.initialize).toHaveBeenCalledWith(expect.objectContaining({ theme: "base", darkMode: true }));
  });

  it("never loads a remote image under the strict default, and keeps it in the markdown", async () => {
    const value = "Before\n\n![leak](https://evil.example/x.png)\n\nAfter";
    const { container } = render(<Document {...base({ value, onChange: vi.fn() })} />);
    const editor = await liveEditor(container);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByRole("img", { name: "leak" }).tagName).toBe("SPAN");
    const markdown = (editor.storage as unknown as { markdown: { getMarkdown: () => string } }).markdown.getMarkdown();
    expect(markdown).toContain("![leak](https://evil.example/x.png)");
  });

  it.each(["", "   "])("names an inert image without alt text (alt %j) instead of an empty, nameless img", async (alt) => {
    const { container } = render(<Document {...base({ value: `![${alt}](https://evil.example/x.png)`, onChange: vi.fn() })} />);
    await liveEditor(container);
    expect(container.querySelector("img")).toBeNull();
    const chip = screen.getByRole("img", { name: "Image" });
    expect(chip.tagName).toBe("SPAN");
    expect(chip).toHaveTextContent("image");
  });

  it.each([
    ["kb=\"default\"", { kb: "default" as const }],
    ["anchors", { anchors: {} }],
  ])("in the trusted historical mode (%s) shows our own images and only the text of a remote one (ALY-368)", async (_mode, policy) => {
    const { container } = render(<Document {...base({ value: "![logo](/logo.png)\n\n![far](https://cdn.example/far.png)", onChange: vi.fn(), ...policy })} />);
    await liveEditor(container);
    expect([...container.querySelectorAll("img[src]")].map((img) => img.getAttribute("src"))).toEqual(["/logo.png"]);
    expect(container.querySelector('[data-editor-image="inert"]')?.textContent).toBe("far");
  });

  it("reports the latest text exactly once on Cmd/Ctrl+S (flush only)", async () => {
    const onChange = vi.fn();
    const { container } = render(<Document {...base({ onChange })} />);
    const editor = await liveEditor(container);
    type(editor, " one");
    type(editor, " two");
    expect(onChange).not.toHaveBeenCalled();
    // The editor's save is async (isSaving): settle it inside act.
    await act(async () => {
      fireEvent.keyDown(container.querySelector(".ProseMirror")!, { key: "s", ctrlKey: true });
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("Body one two");
  });

  it("coalesces typing into one onChange after the 300 ms pause (the debounced path)", async () => {
    const onChange = vi.fn();
    const { container } = render(<Document {...base({ onChange })} />);
    const editor = await liveEditor(container);
    // Only the debounce timers are faked, after the chunk loaded with real timers.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      type(editor, " one");
      act(() => {
        vi.advanceTimersByTime(200);
      });
      type(editor, " two");
      act(() => {
        vi.advanceTimersByTime(299);
      });
      expect(onChange).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenCalledWith("Body one two");
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(onChange).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes the pending edit through onChange before the read-only viewer shows", async () => {
    const onChange = vi.fn();
    const { container, rerender } = render(<Document {...base({ onChange })} />);
    const editor = await liveEditor(container);
    type(editor, " edited");
    expect(onChange).not.toHaveBeenCalled();
    rerender(<Document {...base({ onChange, readOnly: true })} />);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("Body edited");
    expect(container.querySelector(".ProseMirror")).toBeNull();
  });
});

describe("Document read-only body, real v2 viewer (ALY-73.23; AC-02, BR-02)", () => {
  const viewerRoot = async (container: HTMLElement) =>
    waitFor(() => {
      const root = container.querySelector<HTMLElement>('[data-ay-editor="viewer"]');
      expect(root).not.toBeNull();
      return root as HTMLElement;
    }, SLOW);

  it("renders the v2 viewer prose scope (data-ay-editor), not the v1 prose, and no editor", async () => {
    const { container } = render(<Document {...base({ value: "# Title\n\nSome **bold** text", readOnly: true })} />);
    const root = await viewerRoot(container);
    expect(root.querySelector("h1")).toHaveTextContent("Title");
    expect(root.querySelector("strong")).toHaveTextContent("bold");
    expect(container.querySelector(".ProseMirror")).toBeNull();
    // The v1 viewer's wrapper classes never reach the v2 body.
    expect(container.querySelector(".prose, .markdown-viewer")).toBeNull();
  });

  it("is the viewer too when the body has no onChange", async () => {
    const { container } = render(<Document {...base({ value: "plain" })} />);
    expect(await viewerRoot(container)).toHaveTextContent("plain");
  });

  it("sanitizes under the strict default: raw HTML as text, no remote image, unsafe links dropped", async () => {
    const value = "<script>alert(1)</script>\n\n![leak](https://evil.example/x.png)\n\n[bad](javascript:alert(1))";
    const { container } = render(<Document {...base({ value, readOnly: true })} />);
    const root = await viewerRoot(container);
    expect(root.querySelector("script")).toBeNull();
    expect(root.querySelector('img[src^="http"]')).toBeNull();
    expect(root.querySelector('a[href^="javascript"]')).toBeNull();
    expect(root).toHaveTextContent("<script>alert(1)</script>");
  });

  it("routes kb-page links through the KB page policy (pageHref, onPageNavigate) and hands attachments to the binder", async () => {
    const onPageNavigate = vi.fn();
    const cleanup = vi.fn();
    const bindAttachments = vi.fn((_root: HTMLElement, _resolver: { url: (id: string) => Promise<string> }) => cleanup);
    const attachments = { url: vi.fn(async () => "https://files.example/a.png") };
    const kb = { pageHref: (shortId: string) => `/kb/${shortId}`, onPageNavigate, attachments, bindAttachments };
    const value = "[Other](kb-page:k7Xp3mQ9ab)\n\n![pic](kb-attachment:3f2b8c1e-9d4a-4c7e-8a55-0b6f1d2e7a90)";
    const { container } = render(<Document {...base({ value, readOnly: true, kb })} />);
    const root = await viewerRoot(container);
    const link = root.querySelector<HTMLAnchorElement>("a[data-kb-page]");
    expect(link).not.toBeNull();
    await waitFor(() => expect(bindAttachments).toHaveBeenCalledTimes(1));
    expect(bindAttachments.mock.calls[0]![1]).toBe(attachments);
    act(() => {
      fireEvent.click(link!);
    });
    expect(onPageNavigate).toHaveBeenCalledWith("k7Xp3mQ9ab", null);
  });

  it("renders the trusted historical body for kb=\"default\" (our own image kept, a remote one as a link: ALY-368) and anchor chips for anchors", async () => {
    const trusted = render(<Document {...base({ value: "![logo](/logo.png) ![far](https://cdn.example/far.png)", readOnly: true, kb: "default" })} />);
    const root = await viewerRoot(trusted.container);
    expect([...root.querySelectorAll("img")].map((img) => img.getAttribute("src"))).toEqual(["/logo.png"]);
    expect(root.querySelector('a[href="https://cdn.example/far.png"]')?.textContent).toBe("far (cdn.example)");
    trusted.unmount();
    const anchored = render(<Document {...base({ value: "- [AC-01] WHEN x THE SYSTEM SHALL y", readOnly: true, anchors: {} })} />);
    const anchorRoot = await viewerRoot(anchored.container);
    expect(anchorRoot.querySelector("[data-anchor]")).not.toBeNull();
    expect(anchorRoot.querySelector("[class]:not([data-ay-editor]), [style]")).toBeNull();
  });
});
