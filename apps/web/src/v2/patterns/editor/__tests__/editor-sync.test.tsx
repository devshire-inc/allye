import { act, fireEvent, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { Editor } from "../Editor";
import { focusEditor, md, mountEditor, typeText } from "./editor-harness";

// Controlled sync of the v2 Editor (ALY-73.14; AC-02, BR-03, D-07). Ported as BEHAVIOR from
// components/ui/__tests__/markdown-editor-sync.test.tsx (drawer crash, React #185), against the v2 component.

describe("Editor controlled sync", () => {
  it("ignores a late echo of its own onChange instead of writing it back (no ping-pong)", async () => {
    const { editor, onChange, rerender } = await mountEditor("");
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText("a"));
      editor.view.dispatch(editor.state.tr.insertText("b"));
    });
    expect(onChange).toHaveBeenLastCalledWith("ab\n");
    onChange.mockClear();
    rerender(<Editor value="a" onChange={onChange} />);
    expect(md(editor)).toBe("ab\n");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("applies a real external change without emitting onChange", async () => {
    const { editor, onChange, rerender } = await mountEditor("first\n");
    rerender(<Editor value={"second\n"} onChange={onChange} />);
    expect(md(editor)).toBe("second\n");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("Esc inside the editor calls onEscape; a handled Esc and an Esc outside do not", async () => {
    const onEscape = vi.fn();
    const { editor } = await mountEditor("x", { onEscape });
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onEscape).not.toHaveBeenCalled();
    const handled = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    handled.preventDefault();
    editor.view.dom.dispatchEvent(handled);
    expect(onEscape).not.toHaveBeenCalled();
    fireEvent.keyDown(editor.view.dom, { key: "Escape" });
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it("an external value never overwrites the editor while the user is typing; it lands on blur", async () => {
    const { editor, onChange, rerender } = await mountEditor("start\n");
    focusEditor(editor);
    await waitFor(() => expect(editor.isFocused).toBe(true));
    typeText(editor, "!");
    rerender(<Editor value={"server value\n"} onChange={onChange} />);
    expect(md(editor)).toBe("start!\n");
    act(() => {
      editor.view.dom.dispatchEvent(new FocusEvent("blur"));
    });
    expect(md(editor)).toBe("server value\n");
  });

  it("applies the deferred external value once typing pauses (TYPING_IDLE_MS), without a blur", async () => {
    const { editor, onChange, rerender } = await mountEditor("start\n");
    vi.useFakeTimers();
    try {
      focusEditor(editor);
      typeText(editor, "!");
      rerender(<Editor value={"server value\n"} onChange={onChange} />);
      expect(md(editor)).toBe("start!\n");
      act(() => {
        vi.advanceTimersByTime(1100);
      });
      expect(md(editor)).toBe("server value\n");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Editor changeDebounceMs", () => {
  it("coalesces onChange to one call per pause with the latest value", async () => {
    const { editor, onChange } = await mountEditor("", { changeDebounceMs: 50 });
    typeText(editor, "hello world");
    expect(onChange).not.toHaveBeenCalled();
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(onChange).toHaveBeenLastCalledWith("hello world\n");
  });

  it("flushes the pending value on blur, Esc and unmount (never loses the last edit)", async () => {
    const onEscape = vi.fn();
    const { editor, onChange, unmount } = await mountEditor("", { changeDebounceMs: 10_000, onEscape });
    focusEditor(editor);
    await waitFor(() => expect(editor.isFocused).toBe(true));
    typeText(editor, "a");
    act(() => {
      editor.view.dom.dispatchEvent(new FocusEvent("blur"));
    });
    expect(onChange).toHaveBeenLastCalledWith("a\n");

    typeText(editor, "b");
    fireEvent.keyDown(editor.view.dom, { key: "Escape" });
    expect(onChange).toHaveBeenLastCalledWith("ab\n");
    expect(onEscape).toHaveBeenCalledTimes(1);

    typeText(editor, "c");
    unmount();
    expect(onChange).toHaveBeenLastCalledWith("abc\n");
  });

  it("Cmd/Ctrl+S flushes the pending change and then calls onSave with the markdown", async () => {
    const onSave = vi.fn();
    const calls: string[] = [];
    const { editor, onChange } = await mountEditor("", {
      changeDebounceMs: 10_000,
      onSave: (markdown) => {
        calls.push(`save:${markdown}`);
        onSave(markdown);
      },
      onChange: (markdown) => calls.push(`change:${markdown}`),
    });
    typeText(editor, "x");
    fireEvent.keyDown(editor.view.dom, { key: "s", metaKey: true });
    expect(calls).toEqual(["change:x\n", "save:x\n"]);
    fireEvent.keyDown(editor.view.dom, { key: "s", ctrlKey: true });
    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onChange).not.toHaveBeenCalled(); // replaced by the recording onChange above
  });
});
