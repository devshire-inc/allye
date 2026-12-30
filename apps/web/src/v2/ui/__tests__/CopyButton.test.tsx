import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { notifyError } from "../errors/notify-error";
import { COPY_FEEDBACK_MS, CopyButton } from "../CopyButton";

vi.mock("../errors/notify-error", () => ({ notifyError: vi.fn() }));

// CopyButton (ALY-254.1, AC-15, AC-30, D-13): clipboard write, "copy" -> "copied ✓" for 2 s, polite "Copied"
// announcement, notifyError (operation "copy") on failure with the label and onCopied untouched.

function stubClipboard(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
}

async function press(name: RegExp | string) {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
}

describe("CopyButton", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(notifyError).mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes exactly the text, shows copied for COPY_FEEDBACK_MS then goes back, and fires onCopied once", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard(writeText);
    const onCopied = vi.fn();
    render(<CopyButton text={"  claude plugin add allye\n"} onCopied={onCopied} />);
    expect(screen.getByRole("button")).toHaveTextContent("copy");
    await press("Copy");
    expect(writeText).toHaveBeenCalledWith("  claude plugin add allye\n");
    expect(onCopied).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button")).toHaveTextContent("copied ✓");
    expect(screen.getByRole("button").className).toMatch(/text-ay-a\b/);
    expect(COPY_FEEDBACK_MS).toBe(2000);
    act(() => {
      vi.advanceTimersByTime(COPY_FEEDBACK_MS - 1);
    });
    expect(screen.getByRole("button")).toHaveTextContent("copied ✓");
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByRole("button")).toHaveTextContent(/^copy$/);
  });

  it("announces Copied once through one polite live region", async () => {
    stubClipboard(vi.fn().mockResolvedValue(undefined));
    render(<CopyButton text="x" />);
    const regions = screen.getAllByRole("status");
    expect(regions).toHaveLength(1);
    expect(regions[0]).toHaveAttribute("aria-live", "polite");
    expect(regions[0]).toBeEmptyDOMElement();
    await press("Copy");
    expect(screen.getByRole("status")).toHaveTextContent("Copied");
    act(() => {
      vi.advanceTimersByTime(COPY_FEEDBACK_MS);
    });
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("on a clipboard failure shows notifyError (operation copy), keeps the label and does not call onCopied", async () => {
    const cause = new Error("denied");
    stubClipboard(vi.fn().mockRejectedValue(cause));
    const onCopied = vi.fn();
    render(<CopyButton text="x" onCopied={onCopied} />);
    await press("Copy");
    expect(notifyError).toHaveBeenCalledWith(cause, { operation: "copy" });
    expect(onCopied).not.toHaveBeenCalled();
    expect(screen.getByRole("button")).toHaveTextContent(/^copy$/);
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("fails the same way when the Clipboard API is missing", async () => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    const onCopied = vi.fn();
    render(<CopyButton text="x" onCopied={onCopied} />);
    await press("Copy");
    expect(notifyError).toHaveBeenCalledTimes(1);
    expect(onCopied).not.toHaveBeenCalled();
  });

  it("icon variant is named by label, swaps the glyph, and has no visible text", async () => {
    stubClipboard(vi.fn().mockResolvedValue(undefined));
    render(<CopyButton variant="icon" label="Copy link" text="https://x" />);
    const button = screen.getByRole("button", { name: "Copy link" });
    expect(button).not.toHaveTextContent(/copy/i);
    const before = button.innerHTML;
    await press("Copy link");
    expect(button.innerHTML).not.toBe(before);
    expect(screen.getByRole("status")).toHaveTextContent("Copied");
  });

  it("text variant keeps the label as accessible name and uses the canvas chrome tokens", () => {
    stubClipboard(vi.fn().mockResolvedValue(undefined));
    render(<CopyButton label="Copy command" text="x" className="extra" />);
    const button = screen.getByRole("button", { name: "Copy command" });
    expect(button).toHaveClass("h-ay-connect-copy", "px-ay-8", "rounded-ay-8", "bg-ay-p", "border-ay-b2", "font-mono", "extra");
    expect(button).toHaveAttribute("type", "button");
  });

  it("text variant shows the copy glyph before the label and swaps it for the check glyph while copied (canvas)", async () => {
    stubClipboard(vi.fn().mockResolvedValue(undefined));
    render(<CopyButton text="x" />);
    const button = screen.getByRole("button", { name: "Copy" });
    const glyph = () => button.querySelector("svg")?.getAttribute("data-glyph");
    expect(glyph()).toBe("copy");
    expect(button.firstElementChild?.tagName.toLowerCase()).toBe("svg");
    await press("Copy");
    expect(glyph()).toBe("check");
    expect(button).toHaveTextContent("copied ✓");
    act(() => {
      vi.advanceTimersByTime(COPY_FEEDBACK_MS);
    });
    expect(glyph()).toBe("copy");
  });

  it("text variant takes a visible label and a link glyph (phone copy link) and stays named by label", async () => {
    stubClipboard(vi.fn().mockResolvedValue(undefined));
    render(<CopyButton text="https://x" label="Copy link" visibleLabel="copy link" icon="link" />);
    const button = screen.getByRole("button", { name: "Copy link" });
    expect(button).toHaveTextContent(/^copy link$/);
    expect(button.querySelector("svg")?.getAttribute("data-glyph")).toBe("link");
    await press("Copy link");
    expect(button).toHaveTextContent("copied ✓");
    expect(button.querySelector("svg")?.getAttribute("data-glyph")).toBe("check");
    act(() => {
      vi.advanceTimersByTime(COPY_FEEDBACK_MS);
    });
    expect(button).toHaveTextContent(/^copy link$/);
    expect(button.querySelector("svg")?.getAttribute("data-glyph")).toBe("link");
  });

  it("forwards its ref to the button", () => {
    stubClipboard(vi.fn().mockResolvedValue(undefined));
    const ref = { current: null as HTMLButtonElement | null };
    render(<CopyButton ref={ref} text="x" />);
    expect(ref.current).toBe(screen.getByRole("button"));
  });

  it("clears its timer on unmount", async () => {
    stubClipboard(vi.fn().mockResolvedValue(undefined));
    const { unmount } = render(<CopyButton text="x" />);
    await press("Copy");
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does nothing when the write resolves after unmount (no onCopied, no timer)", async () => {
    let resolve: () => void = () => {};
    stubClipboard(vi.fn().mockReturnValue(new Promise<void>((done) => (resolve = done))));
    const onCopied = vi.fn();
    const { unmount } = render(<CopyButton text="x" onCopied={onCopied} />);
    fireEvent.click(screen.getByRole("button"));
    unmount();
    await act(async () => {
      resolve();
    });
    expect(onCopied).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
