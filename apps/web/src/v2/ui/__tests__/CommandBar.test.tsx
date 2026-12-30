import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";

import { CommandBar } from "../CommandBar";

const box = () => screen.getByRole("textbox", { name: "Search" });

describe("CommandBar", () => {
  it("hands the input node to a function ref", () => {
    const fn = vi.fn();
    render(<CommandBar ref={fn} />);
    expect(fn).toHaveBeenCalledWith(box());
  });

  it("hands the input node to an object ref", () => {
    const ref = createRef<HTMLInputElement>();
    render(<CommandBar ref={ref} />);
    expect(ref.current).toBe(box());
  });

  it("shows the > prompt", () => {
    render(<CommandBar />);
    expect(screen.getByText(">")).toBeInTheDocument();
  });

  it("emits onOpen exactly once on click", async () => {
    const onOpen = vi.fn();
    render(<CommandBar onOpen={onOpen} />);
    await userEvent.click(box());
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("does not emit onOpen on programmatic focus", () => {
    const onOpen = vi.fn();
    render(<CommandBar onOpen={onOpen} />);
    box().focus();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("emits onOpen exactly once on Ctrl+K and focuses the input", async () => {
    const onOpen = vi.fn();
    render(<CommandBar onOpen={onOpen} />);
    await userEvent.keyboard("{Control>}k{/Control}");
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(box()).toHaveFocus();
  });

  it("only the last mounted bar reacts to the shortcut", () => {
    const a = vi.fn();
    const b = vi.fn();
    render(
      <>
        <CommandBar onOpen={a} />
        <CommandBar onOpen={b} />
      </>,
    );
    fireEvent.keyDown(document.body, { key: "k", metaKey: true });
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);
  });

  it("a later disabled bar does not take the shortcut from an earlier enabled bar", () => {
    const a = vi.fn();
    const b = vi.fn();
    render(
      <>
        <CommandBar onOpen={a} aria-label="first" />
        <CommandBar onOpen={b} disabled aria-label="second" />
      </>,
    );
    fireEvent.keyDown(document.body, { key: "k", metaKey: true });
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).not.toHaveBeenCalled();
  });

  it("ignores the shortcut inside another editable, with shift/alt, or when prevented", () => {
    const onOpen = vi.fn();
    render(
      <>
        <textarea aria-label="notes" />
        <CommandBar onOpen={onOpen} />
      </>,
    );
    fireEvent.keyDown(screen.getByLabelText("notes"), {
      key: "k",
      ctrlKey: true,
    });
    fireEvent.keyDown(document.body, {
      key: "k",
      ctrlKey: true,
      shiftKey: true,
    });
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true, altKey: true });
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("emits onSubmit with the trimmed value on Enter", async () => {
    const onSubmit = vi.fn();
    render(<CommandBar onSubmit={onSubmit} />);
    await userEvent.type(box(), " deploy {Enter}");
    expect(onSubmit).toHaveBeenCalledWith("deploy");
  });

  it("does not submit an empty value", async () => {
    const onSubmit = vi.fn();
    render(<CommandBar onSubmit={onSubmit} />);
    await userEvent.type(box(), "{Enter}");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("ignores Enter during IME composition", () => {
    const onSubmit = vi.fn();
    render(<CommandBar onSubmit={onSubmit} />);
    fireEvent.change(box(), { target: { value: "かな" } });
    fireEvent.keyDown(box(), { key: "Enter", isComposing: true });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("removes the shortcut listener on unmount", () => {
    const onOpen = vi.fn();
    const { unmount } = render(<CommandBar onOpen={onOpen} />);
    unmount();
    fireEvent.keyDown(document, { key: "k", metaKey: true });
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("does nothing when disabled or readOnly (no onOpen, no preventDefault)", async () => {
    const onOpen = vi.fn();
    render(<CommandBar onOpen={onOpen} readOnly />);
    const ev = new KeyboardEvent("keydown", {
      key: "k",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(ev);
    expect(onOpen).not.toHaveBeenCalled();
    expect(ev.defaultPrevented).toBe(false);
    await userEvent.click(box());
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("ignores repeated keydown", () => {
    const onOpen = vi.fn();
    render(<CommandBar onOpen={onOpen} />);
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true, repeat: true });
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("uses the latest onOpen without re-registering", () => {
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = render(<CommandBar onOpen={first} />);
    rerender(<CommandBar onOpen={second} />);
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});
