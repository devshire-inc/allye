import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { TitleField } from "../parts";

// TitleField on its own (ALY-70.6), outside the Composer's form (whose keydown guard would also
// prevent a bubbled repeat): Enter moves on once, a held Enter is default-prevented and does nothing, a
// composing or modified Enter is left alone.

function renderTitle() {
  const onEnter = vi.fn();
  render(
    <TitleField
      layout="desktop"
      onEnter={onEnter}
      title={{ value: "", label: "Title", required: false, messageId: "title-message", onChange: vi.fn() }}
    />,
  );
  return { onEnter, input: screen.getByRole("textbox", { name: "Title" }) };
}

describe("TitleField keyboard", () => {
  it("Enter calls onEnter once and is default-prevented", () => {
    const { onEnter, input } = renderTitle();
    expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(false);
    expect(onEnter).toHaveBeenCalledTimes(1);
  });

  it("a held Enter is default-prevented and does not call onEnter", () => {
    const { onEnter, input } = renderTitle();
    expect(fireEvent.keyDown(input, { key: "Enter", repeat: true })).toBe(false);
    expect(onEnter).not.toHaveBeenCalled();
  });

  it("a composing Enter, or Cmd/Ctrl+Enter (the form's submit shortcut), is left to the browser and the form", () => {
    const { onEnter, input } = renderTitle();
    expect(fireEvent.keyDown(input, { key: "Enter", isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "Enter", isComposing: true, repeat: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "Enter", metaKey: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "Enter", ctrlKey: true })).toBe(true);
    expect(onEnter).not.toHaveBeenCalled();
  });

  it("Shift+Enter and Alt+Enter behave like a plain Enter: default-prevented (no implicit submission), onEnter once", () => {
    const { onEnter, input } = renderTitle();
    expect(fireEvent.keyDown(input, { key: "Enter", shiftKey: true })).toBe(false);
    expect(onEnter).toHaveBeenCalledTimes(1);
    expect(fireEvent.keyDown(input, { key: "Enter", altKey: true })).toBe(false);
    expect(onEnter).toHaveBeenCalledTimes(2);
    // Held, they are default-prevented and do nothing, like a held plain Enter.
    expect(fireEvent.keyDown(input, { key: "Enter", shiftKey: true, repeat: true })).toBe(false);
    expect(onEnter).toHaveBeenCalledTimes(2);
  });

  it("Safari: the Enter that commits an IME candidate (keyCode 229 right after compositionend) is left alone", () => {
    const { onEnter, input } = renderTitle();
    fireEvent.compositionStart(input);
    // During the composition (isComposing not reported, keyCode 229).
    expect(fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })).toBe(true);
    fireEvent.compositionEnd(input);
    // Safari ends the composition first, then sends the commit Enter.
    expect(fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "Enter", keyCode: 229, repeat: true })).toBe(true);
    expect(onEnter).not.toHaveBeenCalled();
  });

  it("Android: a keyCode 229 Enter with no composition seen is a real Enter: it moves on", () => {
    const { onEnter, input } = renderTitle();
    expect(fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })).toBe(false);
    expect(onEnter).toHaveBeenCalledTimes(1);
  });

  it("a keyCode 229 Enter long after the last composition (over 100 ms) is a real Enter", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(10_000);
      const { onEnter, input } = renderTitle();
      fireEvent.compositionStart(input);
      fireEvent.compositionEnd(input);
      vi.setSystemTime(10_100);
      expect(fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })).toBe(true);
      vi.setSystemTime(10_101);
      expect(fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })).toBe(false);
      expect(onEnter).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
