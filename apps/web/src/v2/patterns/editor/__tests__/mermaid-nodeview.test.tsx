import { closeHistory } from "@tiptap/pm/history";
import { TextSelection } from "@tiptap/pm/state";
import { EditorContent, useEditor, type Editor } from "@tiptap/react";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { KbMermaid } from "@/components/kb/editor/blocks";

import { resetMermaidRuntime } from "../mermaid/render";
import { mermaidExtension } from "../mermaid/mermaid-extension";
import { buildEditorExtensions } from "../schema/extensions";
import { getEditorMarkdown } from "../schema/stable-markdown";

// The KbMermaid-only-via-extend enforcement (ALY-73.13; D-01, BR-02): the registered Mermaid extension of the
// v2 list is the KB node extended with a v2 NodeView, never the v1 NodeView; its parse and serialize rules (and
// so the Markdown) are the KB node's. The lint allow-list cannot tell the two apart, this test does.

const mermaidMock = vi.hoisted(() => ({ initialize: vi.fn(), render: vi.fn() }));
vi.mock("mermaid", () => ({ default: mermaidMock }));

const emptyRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }) as unknown as DOMRectList;
Range.prototype.getClientRects = emptyRects;
Range.prototype.getBoundingClientRect = () => new DOMRect();

afterEach(() => {
  mermaidMock.render.mockReset();
  resetMermaidRuntime();
});

/** The editor mounted through EditorContent (React NodeViews render in its portals). */
function Harness({ content, onEditor, editable = true }: { content: string; onEditor: (editor: Editor) => void; editable?: boolean }) {
  const editor = useEditor({ extensions: buildEditorExtensions(), content, editable });
  if (editor) onEditor(editor);
  return <EditorContent editor={editor} />;
}
const SVG = { svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>ok</text></svg>' };
const viewButtons = (root: ParentNode) => Array.from(root.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Diagram view"] button'));
const pressed = (root: ParentNode) => viewButtons(root).filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.textContent);

describe("Mermaid NodeView of the v2 list", () => {
  it("registers the KB node with a v2 NodeView (extend), not the v1 one", () => {
    expect(mermaidExtension.name).toBe(KbMermaid.name);
    expect(mermaidExtension.config.addNodeView).toBeDefined();
    expect(mermaidExtension.config.addNodeView).not.toBe(KbMermaid.config.addNodeView);
    expect(mermaidExtension.parent).toBe(KbMermaid);
    const registered = buildEditorExtensions().filter((extension) => extension.name === "kbMermaid");
    expect(registered).toEqual([mermaidExtension]);
  });

  it("mounts the v2 NodeView in the editor DOM (data-ay-mermaid-node, no v1 classes) and keeps the KB contract", async () => {
    mermaidMock.render.mockResolvedValue(SVG);
    let editor: Editor | undefined;
    const { container } = render(<Harness content={"```mermaid\ngraph TD\n  A-->B\n```\n"} onEditor={(e) => (editor = e)} />);
    await waitFor(() => expect(container.querySelector("[data-ay-mermaid-node]")).not.toBeNull());
    const node = container.querySelector("[data-ay-mermaid-node]")!;
    expect(node.hasAttribute("data-kb-mermaid")).toBe(true);
    // AC-01: a non-empty block opens on the diagram alone (Preview), the source hidden.
    expect(node.getAttribute("data-kb-mermaid-view")).toBe("preview");
    expect(pressed(node)).toEqual(["Preview"]);
    expect(node.querySelector("pre")?.className).toContain("hidden");
    expect(container.innerHTML).not.toMatch(/kb-mermaid |bg-muted|text-muted-foreground|hover:bg-accent/);
    expect(node.querySelector('[role="group"][aria-label="Diagram view"]')).not.toBeNull();
    expect(node.querySelector('pre[aria-label="Mermaid diagram source"] code.language-mermaid')?.textContent).toBe("graph TD\n  A-->B");
    // The preview is debounced (400 ms), then rendered by the v2 view.
    await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg] svg")).not.toBeNull(), { timeout: 3000 });
    expect(mermaidMock.render.mock.calls[0][1]).toBe("graph TD\n  A-->B");
    expect(getEditorMarkdown(editor!)).toBe("```mermaid\ngraph TD\n  A-->B\n```\n");
  });

  it("switches between Code, Split and Preview with aria-pressed; the active button stays active", async () => {
    mermaidMock.render.mockResolvedValue(SVG);
    const { container } = render(<Harness content={"```mermaid\ngraph TD\n```\n"} onEditor={() => undefined} />);
    await waitFor(() => expect(container.querySelector("[data-ay-mermaid-node]")).not.toBeNull());
    const node = container.querySelector("[data-ay-mermaid-node]")!;
    const [code, split, preview] = Array.from(node.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Diagram view"] button'));
    expect([code, split, preview].map((b) => b.textContent)).toEqual(["Code", "Split", "Preview"]);
    expect(node.getAttribute("data-kb-mermaid-view")).toBe("preview");
    expect(pressed(node)).toEqual(["Preview"]);
    await act(async () => code.click());
    expect(node.getAttribute("data-kb-mermaid-view")).toBe("code");
    expect(pressed(node)).toEqual(["Code"]);
    expect(node.querySelector('[aria-label="Diagram preview"]')?.className).toContain("hidden");
    await act(async () => code.click());
    expect(node.getAttribute("data-kb-mermaid-view")).toBe("code");
    await act(async () => preview.click());
    expect(node.getAttribute("data-kb-mermaid-view")).toBe("preview");
    expect(node.querySelector("pre")?.className).toContain("hidden");
    expect(pressed(node)).toEqual(["Preview"]);
    await act(async () => split.click());
    expect(node.getAttribute("data-kb-mermaid-view")).toBe("split");
    expect(pressed(node)).toEqual(["Split"]);
    expect(node.querySelector("pre")?.className).not.toContain("hidden");
  });

  describe("default view (ALY-255.1)", () => {
    it("opens a non-empty block of a read-only editor in Preview with the view group available", async () => {
      mermaidMock.render.mockResolvedValue(SVG);
      let editor: Editor | undefined;
      const { container } = render(<Harness content={"```mermaid\ngraph TD\n  A-->B\n```\n"} editable={false} onEditor={(e) => (editor = e)} />);
      await waitFor(() => expect(container.querySelector("[data-ay-mermaid-node]")).not.toBeNull());
      const node = container.querySelector("[data-ay-mermaid-node]")!;
      expect(node.getAttribute("data-kb-mermaid-view")).toBe("preview");
      expect(viewButtons(node).map((b) => b.textContent)).toEqual(["Code", "Split", "Preview"]);
      expect(pressed(node)).toEqual(["Preview"]);
      await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg] svg")).not.toBeNull(), { timeout: 3000 });
      // A read-only editor never reveals the source on its own (BR-04 applies to editable editors).
      act(() => {
        editor!.view.dispatch(editor!.state.tr.setSelection(TextSelection.create(editor!.state.doc, 3)));
      });
      expect(node.getAttribute("data-kb-mermaid-view")).toBe("preview");
      await act(async () => viewButtons(node)[0].click());
      expect(node.getAttribute("data-kb-mermaid-view")).toBe("code");
    });

    it("opens an empty block of a read-only editor in Preview with the placeholder and no template chips", async () => {
      const { container } = render(<Harness content={"```mermaid\n```\n"} editable={false} onEditor={() => undefined} />);
      await waitFor(() => expect(container.querySelector("[data-ay-mermaid-node]")).not.toBeNull());
      const node = container.querySelector("[data-ay-mermaid-node]")!;
      expect(node.getAttribute("data-kb-mermaid-view")).toBe("preview");
      expect(pressed(node)).toEqual(["Preview"]);
      expect(container.textContent).toContain("Write a diagram to see its preview.");
      expect(container.querySelector("[data-ay-mermaid-template]")).toBeNull();
    });

    it("keeps a pressed view for the block instance and leaves the Markdown byte-for-byte unchanged", async () => {
      mermaidMock.render.mockResolvedValue(SVG);
      let editor: Editor | undefined;
      const source = "```mermaid\ngraph TD\n  A-->B\n```\n\nafter\n";
      const { container } = render(<Harness content={source} onEditor={(e) => (editor = e)} />);
      await waitFor(() => expect(container.querySelector("[data-ay-mermaid-node]")).not.toBeNull());
      const node = container.querySelector("[data-ay-mermaid-node]")!;
      const before = getEditorMarkdown(editor!);
      await act(async () => viewButtons(node)[0].click());
      // An edit elsewhere in the document does not reset the choice.
      act(() => {
        editor!.view.dispatch(editor!.state.tr.insertText("!", editor!.state.doc.content.size - 1));
      });
      expect(node.getAttribute("data-kb-mermaid-view")).toBe("code");
      await act(async () => viewButtons(node)[1].click());
      expect(getEditorMarkdown(editor!)).toBe(before.replace("after", "after!"));
    });
  });

  describe("reveal of a hidden source (ALY-255.1; BR-04, D-04)", () => {
    const content = "```mermaid\ngraph TD\n  A-->B\n```\n\nafter\n";
    const mount = async () => {
      mermaidMock.render.mockResolvedValue(SVG);
      let editor: Editor | undefined;
      const view = render(<Harness content={content} onEditor={(e) => (editor = e)} />);
      await waitFor(() => expect(view.container.querySelector("[data-ay-mermaid-node]")).not.toBeNull());
      const node = view.container.querySelector<HTMLElement>("[data-ay-mermaid-node]")!;
      const mermaidSize = editor!.state.doc.firstChild!.nodeSize;
      return { editor: editor!, node, mermaidSize };
    };
    const select = (editor: Editor, pos: number) =>
      act(() => {
        editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos)));
      });

    it("switches a Preview block to Split when the selection enters its source, before any text is inserted", async () => {
      const { editor, node, mermaidSize } = await mount();
      select(editor, mermaidSize + 2);
      expect(node.getAttribute("data-kb-mermaid-view")).toBe("preview");
      select(editor, 4);
      expect(node.getAttribute("data-kb-mermaid-view")).toBe("split");
      expect(pressed(node)).toEqual(["Split"]);
      expect(node.querySelector("pre")?.className).not.toContain("hidden");
    });

    it("stays in Preview when the editor gains focus or the caret lands outside the source (fresh editor, caret at start)", async () => {
      const { editor, node, mermaidSize } = await mount();
      // A fresh editor starts with its selection at the start of the document, inside the first block's source.
      expect(editor.state.selection.from).toBeLessThan(mermaidSize);
      act(() => {
        fireEvent.focus(editor.view.dom);
      });
      expect(node.getAttribute("data-kb-mermaid-view")).toBe("preview");
      select(editor, mermaidSize + 2);
      expect(node.getAttribute("data-kb-mermaid-view")).toBe("preview");
    });

    it("moves the caret out of the source when Preview is pressed, so Enter or typing never edits the hidden source", async () => {
      const { editor, node, mermaidSize } = await mount();
      select(editor, 4);
      expect(node.getAttribute("data-kb-mermaid-view")).toBe("split");
      const source = editor.state.doc.firstChild!.textContent;
      await act(async () => viewButtons(node)[2].click());
      expect(node.getAttribute("data-kb-mermaid-view")).toBe("preview");
      expect(editor.state.selection.from).toBeGreaterThanOrEqual(mermaidSize);
      act(() => {
        editor.commands.keyboardShortcut("Enter");
        editor.commands.insertContent("x");
      });
      expect(editor.state.doc.firstChild!.textContent).toBe(source);
      expect(node.getAttribute("data-kb-mermaid-view")).toBe("preview");
    });

    it("never leaves the caret in the hidden source of a document holding only the diagram", async () => {
      mermaidMock.render.mockResolvedValue(SVG);
      let editor: Editor | undefined;
      const { container } = render(<Harness content={"```mermaid\ngraph TD\n  A-->B\n```\n"} onEditor={(e) => (editor = e)} />);
      await waitFor(() => expect(container.querySelector("[data-ay-mermaid-node]")).not.toBeNull());
      const node = container.querySelector<HTMLElement>("[data-ay-mermaid-node]")!;
      select(editor!, 4);
      expect(node.getAttribute("data-kb-mermaid-view")).toBe("split");
      await act(async () => viewButtons(node)[2].click());
      expect(node.getAttribute("data-kb-mermaid-view")).toBe("preview");
      act(() => {
        editor!.commands.keyboardShortcut("Enter");
      });
      expect(editor!.state.doc.firstChild!.textContent).toBe("graph TD\n  A-->B");
      expect(node.getAttribute("data-kb-mermaid-view")).toBe("preview");
    });

    it("opens in Split a block that mounts in a focused editor with the caret already inside its source", async () => {
      mermaidMock.render.mockResolvedValue(SVG);
      let editor: Editor | undefined;
      const { container } = render(<Harness content={"<p>before</p>"} onEditor={(e) => (editor = e)} />);
      await waitFor(() => expect(editor).toBeDefined());
      act(() => {
        fireEvent.focus(editor!.view.dom);
      });
      expect(editor!.isFocused).toBe(true);
      // One transaction replaces the document with a diagram and puts the caret inside it (a paste or an upgrade).
      act(() => {
        const { schema } = editor!.state;
        const diagram = schema.nodes.kbMermaid.create(null, schema.text("graph TD"));
        const tr = editor!.state.tr.replaceWith(0, editor!.state.doc.content.size, diagram);
        editor!.view.dispatch(tr.setSelection(TextSelection.create(tr.doc, 3)));
      });
      await waitFor(() => expect(container.querySelector("[data-ay-mermaid-node]")).not.toBeNull());
      expect(container.querySelector("[data-ay-mermaid-node]")!.getAttribute("data-kb-mermaid-view")).toBe("split");
    });

    it("does not switch a block the user put in Code, nor reveal again after the user goes back to Preview and leaves", async () => {
      const { editor, node, mermaidSize } = await mount();
      await act(async () => viewButtons(node)[0].click());
      select(editor, 4);
      expect(node.getAttribute("data-kb-mermaid-view")).toBe("code");
      select(editor, mermaidSize + 2);
      await act(async () => viewButtons(node)[2].click());
      expect(node.getAttribute("data-kb-mermaid-view")).toBe("preview");
      select(editor, mermaidSize + 3);
      expect(node.getAttribute("data-kb-mermaid-view")).toBe("preview");
      select(editor, mermaidSize - 2);
      expect(node.getAttribute("data-kb-mermaid-view")).toBe("split");
    });
  });

  it("shows the placeholder for an empty diagram", async () => {
    let editor: Editor | undefined;
    const { container } = render(<Harness content="" onEditor={(e) => (editor = e)} />);
    await waitFor(() => expect(editor).toBeDefined());
    act(() => {
      editor!.commands.insertContent({ type: "kbMermaid" });
    });
    await waitFor(() => expect(container.querySelector("[data-ay-mermaid-node]")).not.toBeNull());
    expect(container.textContent).toContain("Write a diagram to see its preview.");
  });

  describe("templates (ALY-138.1)", () => {
    async function mountEmpty() {
      let editor: Editor | undefined;
      const view = render(<Harness content="" onEditor={(e) => (editor = e)} />);
      await waitFor(() => expect(editor).toBeDefined());
      act(() => {
        editor!.commands.insertContent({ type: "kbMermaid" });
      });
      await waitFor(() => expect(view.container.querySelector("[data-ay-mermaid-node]")).not.toBeNull());
      return { editor: editor!, ...view };
    }

    it("shows five template chips (buttons in a labelled group) for an empty diagram", async () => {
      const { container } = await mountEmpty();
      // AC-03: an empty block of an editable editor opens in Split (chips, editable source, live preview).
      const node = container.querySelector("[data-ay-mermaid-node]")!;
      expect(node.getAttribute("data-kb-mermaid-view")).toBe("split");
      expect(pressed(node)).toEqual(["Split"]);
      expect(node.querySelector("pre")?.className).not.toContain("hidden");
      const group = container.querySelector('[role="group"][aria-label="Start from a template"]')!;
      expect(Array.from(group.querySelectorAll("button")).map((b) => b.textContent)).toEqual([
        "Flowchart",
        "Sequence",
        "State",
        "Entity relationship",
        "Gantt",
      ]);
    });

    it("fills the source with one undo step and removes the chips", async () => {
      mermaidMock.render.mockResolvedValue(SVG);
      const { container, editor } = await mountEmpty();
      // Separate the node insertion from the template fill so undo shows only the fill.
      act(() => editor.view.dispatch(closeHistory(editor.state.tr)));
      const before = editor.state.doc.childCount;
      await act(async () => container.querySelector<HTMLButtonElement>('[data-ay-mermaid-template="sequence"]')!.click());
      expect(editor.state.doc.firstChild?.textContent.startsWith("sequenceDiagram")).toBe(true);
      expect(container.querySelector("[data-ay-mermaid-template]")).toBeNull();
      // AC-03: the block stays in Split once its source is no longer empty.
      expect(container.querySelector("[data-ay-mermaid-node]")?.getAttribute("data-kb-mermaid-view")).toBe("split");
      expect(getEditorMarkdown(editor)).toContain("```mermaid\nsequenceDiagram");
      await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg] svg")).not.toBeNull(), { timeout: 3000 });
      act(() => {
        editor.commands.undo();
      });
      expect(editor.state.doc.childCount).toBe(before);
      expect(editor.state.doc.firstChild?.textContent).toBe("");
    });

    it("stays in Split when the user types into an empty diagram", async () => {
      mermaidMock.render.mockResolvedValue(SVG);
      const { container, editor } = await mountEmpty();
      act(() => {
        editor.view.dispatch(editor.state.tr.insertText("graph TD", 1));
      });
      expect(container.querySelector("[data-ay-mermaid-node]")?.getAttribute("data-kb-mermaid-view")).toBe("split");
    });

    it("shows no chips when the diagram has text", async () => {
      mermaidMock.render.mockResolvedValue(SVG);
      const { container } = render(<Harness content={"```mermaid\ngraph TD\n```\n"} onEditor={() => undefined} />);
      await waitFor(() => expect(container.querySelector("[data-ay-mermaid-node]")).not.toBeNull());
      expect(container.querySelector("[data-ay-mermaid-template]")).toBeNull();
    });
  });

  describe("container width (ALY-138.2)", () => {
    // A ResizeObserver whose callbacks the test fires, and a wrapper whose measured width it controls.
    const observers: Array<() => void> = [];
    let width = 800;
    const originalObserver = globalThis.ResizeObserver;
    const originalRect = Element.prototype.getBoundingClientRect;
    beforeEach(() => {
      observers.length = 0;
      width = 800;
      globalThis.ResizeObserver = class {
        private callback: ResizeObserverCallback;
        constructor(callback: ResizeObserverCallback) {
          this.callback = callback;
        }
        observe(target: Element) {
          observers.push(() => this.callback([{ target, contentRect: { width } } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver));
        }
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
      Element.prototype.getBoundingClientRect = function rect() {
        return (this.hasAttribute("data-ay-mermaid-node") ? new DOMRect(0, 0, width, 100) : originalRect.call(this)) as DOMRect;
      };
    });
    afterEach(() => {
      globalThis.ResizeObserver = originalObserver;
      Element.prototype.getBoundingClientRect = originalRect;
    });
    const resizeTo = async (next: number) => {
      width = next;
      await act(async () => observers.forEach((fire) => fire()));
    };
    const mount = async () => {
      mermaidMock.render.mockResolvedValue(SVG);
      const view = render(<Harness content={"```mermaid\ngraph TD\n```\n"} onEditor={() => undefined} />);
      await waitFor(() => expect(view.container.querySelector("[data-ay-mermaid-node]")).not.toBeNull());
      return view.container.querySelector<HTMLElement>("[data-ay-mermaid-node]")!;
    };
    const body = (node: HTMLElement) => node.querySelector("[data-ay-mermaid-body]")!;
    const pressSplit = async (node: HTMLElement) => act(async () => viewButtons(node)[1].click());

    it("is Split side by side when the container is at least 560px wide", async () => {
      width = 560;
      const node = await mount();
      await pressSplit(node);
      expect(node.getAttribute("data-ay-mermaid-layout")).toBe("row");
      expect(body(node).className).toContain("flex-row");
      expect(body(node).className).not.toContain("invisible");
    });

    it("stacks code first, preview below, in a narrow container even when the viewport is wide", async () => {
      window.innerWidth = 1852;
      width = 400;
      const node = await mount();
      await pressSplit(node);
      expect(node.getAttribute("data-ay-mermaid-layout")).toBe("stacked");
      expect(body(node).className).toContain("flex-col");
      const [first, second] = Array.from(body(node).children);
      expect(first.tagName).toBe("PRE");
      expect(second.getAttribute("aria-label")).toBe("Diagram preview");
    });

    it("follows a resize across the threshold in Split; a pressed view sticks across resizes", async () => {
      width = 400;
      const node = await mount();
      await pressSplit(node);
      await resizeTo(900);
      expect(node.getAttribute("data-ay-mermaid-layout")).toBe("row");
      expect(body(node).className).toContain("flex-row");
      await resizeTo(300);
      expect(node.getAttribute("data-ay-mermaid-layout")).toBe("stacked");
      expect(body(node).className).toContain("flex-col");
      const [code] = Array.from(node.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Diagram view"] button'));
      await act(async () => code.click());
      await resizeTo(900);
      expect(node.getAttribute("data-kb-mermaid-view")).toBe("code");
      await resizeTo(300);
      expect(node.getAttribute("data-kb-mermaid-view")).toBe("code");
    });

    it("measures in the commit phase: the first committed layout is stacked and invisible, the measured one is not", async () => {
      // getBoundingClientRect runs from the layout effect, after the DOM commit and before paint: record what it saw.
      const seen: Array<{ layout: string | null; invisible: boolean }> = [];
      const rect = Element.prototype.getBoundingClientRect;
      Element.prototype.getBoundingClientRect = function recorded() {
        if (this.hasAttribute("data-ay-mermaid-node")) {
          seen.push({
            layout: this.getAttribute("data-ay-mermaid-layout"),
            invisible: !!this.querySelector("[data-ay-mermaid-body]")?.className.includes("invisible"),
          });
        }
        return rect.call(this);
      };
      width = 800;
      const node = await mount();
      expect(seen[0]).toEqual({ layout: "stacked", invisible: true });
      await pressSplit(node);
      expect(node.getAttribute("data-ay-mermaid-layout")).toBe("row");
      expect(body(node).className).not.toContain("invisible");
    });

    it("keeps the last valid diagram when the view is switched Code -> Split", async () => {
      mermaidMock.render.mockResolvedValueOnce(SVG).mockRejectedValue(new Error("Parse error"));
      let editor: Editor | undefined;
      const { container } = render(<Harness content={"```mermaid\ngraph TD\n  A-->B\n```\n"} onEditor={(e) => (editor = e)} />);
      await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg] svg text")).not.toBeNull(), { timeout: 3000 });
      act(() => {
        editor!.view.dispatch(editor!.state.tr.insertText("-", editor!.state.doc.firstChild!.nodeSize - 1));
      });
      await waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull(), { timeout: 3000 });
      const [code, split] = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Diagram view"] button'));
      await act(async () => code.click());
      await act(async () => split.click());
      expect(container.querySelector("[data-ay-mermaid-svg] svg text")?.textContent).toBe("ok");
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
    });

    it("never changes the stored Markdown", async () => {
      let editor: Editor | undefined;
      mermaidMock.render.mockResolvedValue(SVG);
      const { container } = render(<Harness content={"```mermaid\ngraph TD\n```\n"} onEditor={(e) => (editor = e)} />);
      await waitFor(() => expect(container.querySelector("[data-ay-mermaid-node]")).not.toBeNull());
      const before = getEditorMarkdown(editor!);
      const [code] = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Diagram view"] button'));
      await act(async () => code.click());
      await resizeTo(300);
      expect(getEditorMarkdown(editor!)).toBe(before);
    });
  });

  describe("last valid preview and error pin (ALY-138.3)", () => {
    it("keeps the last valid diagram and pins the error when the source breaks, in split mode", async () => {
      mermaidMock.render.mockResolvedValueOnce(SVG).mockRejectedValue(new Error("Parse error on line 2"));
      let editor: Editor | undefined;
      const { container } = render(<Harness content={"```mermaid\ngraph TD\n  A-->B\n```\n"} onEditor={(e) => (editor = e)} />);
      await waitFor(() => expect(container.querySelector("[data-ay-mermaid] svg text")).not.toBeNull(), { timeout: 3000 });
      await act(async () => viewButtons(container)[1].click());
      act(() => {
        editor!.view.dispatch(editor!.state.tr.insertText("-", editor!.state.doc.firstChild!.nodeSize - 1));
      });
      await waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain("Parse error on line 2"), { timeout: 3000 });
      expect(container.querySelector("[data-ay-mermaid-svg] svg text")?.textContent).toBe("ok");
      expect(container.querySelector("[data-ay-mermaid-svg]")?.className).toContain("opacity-50");
      // The source stays editable next to the pin.
      expect(container.querySelector("pre code.language-mermaid")).not.toBeNull();
    });

    it("keeps the last valid diagram dimmed with the pinned error in Preview, and stays in Preview", async () => {
      mermaidMock.render.mockResolvedValueOnce(SVG).mockRejectedValue(new Error("Parse error on line 2"));
      let editor: Editor | undefined;
      const { container } = render(<Harness content={"```mermaid\ngraph TD\n  A-->B\n```\n"} onEditor={(e) => (editor = e)} />);
      await waitFor(() => expect(container.querySelector("[data-ay-mermaid] svg text")).not.toBeNull(), { timeout: 3000 });
      const node = container.querySelector("[data-ay-mermaid-node]")!;
      expect(node.getAttribute("data-kb-mermaid-view")).toBe("preview");
      act(() => {
        editor!.view.dispatch(editor!.state.tr.insertText("-", editor!.state.doc.firstChild!.nodeSize - 1));
      });
      await waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain("Parse error on line 2"), { timeout: 3000 });
      expect(container.querySelector("[data-ay-mermaid-svg] svg text")?.textContent).toBe("ok");
      expect(container.querySelector("[data-ay-mermaid-svg]")?.className).toContain("opacity-50");
      expect(node.querySelector('[aria-label="Diagram preview"]')?.className).not.toContain("hidden");
      expect(node.getAttribute("data-kb-mermaid-view")).toBe("preview");
      expect(pressed(node)).toEqual(["Preview"]);
    });

    it("renders through the hardened options (strict, caps) in the node view too", async () => {
      mermaidMock.initialize.mockReset();
      resetMermaidRuntime();
      mermaidMock.render.mockResolvedValue(SVG);
      const { container } = render(<Harness content={"```mermaid\n%%{init: {\"securityLevel\":\"loose\"}}%%\ngraph TD\n  A-->B\n```\n"} onEditor={() => undefined} />);
      await waitFor(() => expect(container.querySelector("[data-ay-mermaid-svg] svg")).not.toBeNull(), { timeout: 3000 });
      expect(mermaidMock.initialize).toHaveBeenLastCalledWith(
        expect.objectContaining({ securityLevel: "strict", htmlLabels: false, maxTextSize: 50_000, maxEdges: 500 }),
      );
      expect(mermaidMock.render.mock.calls.at(-1)?.[1]).not.toContain("securityLevel");
    });
  });
});
