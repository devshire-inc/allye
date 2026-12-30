import { act } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { Editor } from "../Editor";
import { md, mountEditor } from "./editor-harness";

// IME composition on the v2 Editor (ALY-143 AC-14). jsdom + ProseMirror DO simulate it: `compositionstart` on the editor
// DOM sets `view.composing`, and a DOM text mutation flushed through the view's DOM observer is read as composing text.
//
// What the code does (observed, not assumed): ProseMirror applies the composing text to the document as it arrives, and
// the Editor emits `onChange` for each of those transactions, so "no onChange while composing" is NOT a property of the
// editor. What holds, and is asserted here, is that the Markdown layer never interprets the composing text: the block
// structure does not change (an input rule such as `# ` does not turn the paragraph into a heading) and the document is the
// literal text until `compositionend`; an outside value never replaces the document meanwhile; and `compositionend` ends in
// exactly one more change with the final Markdown. The control test shows the same DOM edit WITHOUT composition converts at
// once, so these assertions can fail.

vi.setConfig({ testTimeout: 30_000 });
const TIMEOUT = 30_000;

interface ComposingView {
  composing: boolean;
  domObserver: { flush: () => void };
}

const flush = (view: ComposingView) =>
  act(async () => {
    view.domObserver.flush();
    await new Promise((done) => setTimeout(done, 20));
  });

const nodeTypes = (editor: { getJSON: () => { content?: Array<{ type?: string }> } }) => editor.getJSON().content?.map((node) => node.type);

/** The browser's text change inside the (empty) paragraph, as an IME writes it. */
function writeText(dom: HTMLElement, text: string) {
  const paragraph = dom.querySelector("p") as HTMLElement;
  paragraph.textContent = text;
}

describe("IME composition (AC-14)", () => {
  it("control: the same DOM edit without a composition is interpreted at once (a heading)", async () => {
    const { editor } = await mountEditor("");
    const view = editor.view as unknown as ComposingView;
    act(() => {
      editor.commands.focus("end");
    });
    expect(view.composing).toBe(false);
    writeText(editor.view.dom, "# ");
    await flush(view);
    expect(nodeTypes(editor)).toContain("heading");
  }, TIMEOUT);

  it("while composing the structure stays literal and an outside value does not replace the document; compositionend ends in one change with the final Markdown", async () => {
    const { editor, onChange, rerender } = await mountEditor("");
    const view = editor.view as unknown as ComposingView;
    const dom = editor.view.dom;
    act(() => {
      editor.commands.focus("end");
    });
    act(() => {
      dom.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
    });
    expect(view.composing).toBe(true);

    writeText(dom, "# ");
    await flush(view);
    expect(view.composing).toBe(true);
    expect(nodeTypes(editor)).toEqual(["paragraph"]); // `# ` is not turned into a heading mid-composition
    expect(md(editor)).toBe("\\# \n"); // the composing text is held as literal text

    rerender(<Editor value={"server value\n"} onChange={onChange} />);
    await flush(view);
    expect(md(editor)).toBe("\\# \n"); // an outside value does not replace the document under the composition
    expect(view.composing).toBe(true);

    const before = onChange.mock.calls.length;
    act(() => {
      dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "# " }));
    });
    await flush(view);
    expect(view.composing).toBe(false);
    expect(nodeTypes(editor)).toContain("heading"); // interpreted when the composition ends
    expect(onChange.mock.calls.length - before).toBe(1);
    expect(onChange).toHaveBeenLastCalledWith("# \n");
    expect(md(editor)).toBe("# \n");
  }, TIMEOUT);

  it("composed CJK text ends as exactly that text", async () => {
    const { editor, onChange } = await mountEditor("");
    const view = editor.view as unknown as ComposingView;
    const dom = editor.view.dom;
    act(() => {
      editor.commands.focus("end");
      dom.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
    });
    for (const step of ["に", "にほ", "にほん"]) {
      writeText(dom, step);
      await flush(view);
    }
    act(() => {
      dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "にほん" }));
    });
    await flush(view);
    expect(md(editor)).toBe("にほん\n");
    expect(onChange).toHaveBeenLastCalledWith("にほん\n");
  }, TIMEOUT);
});
