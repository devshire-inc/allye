import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { CodeBlock } from "../CodeBlock";

// CodeBlock (ALY-254.1, AC-15, AC-30, D-13): mono <pre> with a CopyButton that copies exactly the code.

function stubClipboard(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
}

describe("CodeBlock", () => {
  it("renders the code in a mono pre that wraps and breaks long words, with the canvas tokens", () => {
    stubClipboard(vi.fn().mockResolvedValue(undefined));
    const { container } = render(<CodeBlock code={"claude mcp add\n  allye"} />);
    const pre = container.querySelector("pre");
    expect(pre).not.toBeNull();
    expect(pre?.textContent).toBe("claude mcp add\n  allye");
    expect(pre).toHaveClass("font-mono", "whitespace-pre-wrap", "break-all", "text-ay-t2");
    expect(container.firstElementChild).toHaveClass("rounded-ay-12", "bg-ay-bg", "border-ay-b");
  });

  it("copies exactly the code through a button named Copy command by default and forwards onCopied", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard(writeText);
    const onCopied = vi.fn();
    render(<CodeBlock code="npx allye" onCopied={onCopied} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy command" }));
    });
    expect(writeText).toHaveBeenCalledWith("npx allye");
    expect(onCopied).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status")).toHaveTextContent("Copied");
  });

  it("accepts a custom copyLabel, className and ref", () => {
    stubClipboard(vi.fn().mockResolvedValue(undefined));
    const ref = { current: null as HTMLDivElement | null };
    const { container } = render(<CodeBlock ref={ref} code="x" copyLabel="Copy prompt" className="mt-ay-8" />);
    expect(screen.getByRole("button", { name: "Copy prompt" })).toBeInTheDocument();
    expect(ref.current).toBe(container.firstElementChild);
    expect(ref.current).toHaveClass("mt-ay-8");
  });
});
