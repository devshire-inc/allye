import { act, render, screen, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/react";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { DocumentBody } from "../DocumentBody";

// Editing focus across the editor's portaled floating controls (ALY-73.17 correction; AC-02): the code block header,
// table controls, block menu, handle, slash and bubble menus are portaled to document.body, so moving focus from
// ProseMirror into one is a move inside the editor, never "left the editor" (a false then true report would flicker
// the mobile dock). Real editor, no mock.

const emptyRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }) as unknown as DOMRectList;
Range.prototype.getClientRects = emptyRects;
Range.prototype.getBoundingClientRect = () => new DOMRect();
Element.prototype.getClientRects = Element.prototype.getClientRects ?? emptyRects;

beforeAll(() => import("@v2/patterns/document/editor-module"), 20_000);
const SLOW = { timeout: 10_000 };

describe("DocumentBody editing focus with portaled editor controls", () => {
  it("keeps the editing focus (no false report) when focus moves from ProseMirror into the code block language input", async () => {
    const onEditorFocusChange = vi.fn();
    const { container } = render(
      <div>
        <DocumentBody value={"```\ncode\n```\n"} readOnly={false} onChange={vi.fn()} onEditorFocusChange={onEditorFocusChange} />
        <button type="button">Outside</button>
      </div>,
    );
    const root = await waitFor(() => {
      const element = container.querySelector<HTMLElement & { editor?: Editor }>(".ProseMirror");
      expect(element?.editor).toBeDefined();
      return element as HTMLElement & { editor: Editor };
    }, SLOW);
    act(() => {
      root.editor.commands.setTextSelection(3);
      root.editor.view.focus();
    });
    await waitFor(() => expect(onEditorFocusChange).toHaveBeenCalledWith(true));
    const input = await screen.findByRole("combobox", { name: /language/i });
    expect(container.contains(input)).toBe(false); // portaled to document.body

    act(() => input.focus());
    expect(onEditorFocusChange.mock.calls).toEqual([[true]]);

    // Leaving for something that is not an editor control still reports the blur.
    act(() => screen.getByRole("button", { name: "Outside" }).focus());
    expect(onEditorFocusChange.mock.calls).toEqual([[true], [false]]);
  });
});
