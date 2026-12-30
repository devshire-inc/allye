import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { IconButton } from "../IconButton";

describe("IconButton", () => {
  it("is named by its label and fires onClick", async () => {
    const onClick = vi.fn();
    render(<IconButton label="Close" icon={<i />} onClick={onClick} />);
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("label wins over a spread aria-label", () => {
    const props: Record<string, string> = { "aria-label": "other" };
    render(<IconButton {...props} label="Real" icon={<i />} />);
    expect(screen.getByRole("button", { name: "Real" })).toBeInTheDocument();
  });

  it("sm is square 28, drops button sizing, and goes 52 on coarse", () => {
    render(<IconButton label="S" icon={<i />} size="sm" />);
    const c = screen.getByRole("button", { name: "S" }).className;
    expect(c).toMatch(/\bh-ay-28\b/);
    expect(c).toMatch(/\bw-ay-28\b/);
    expect(c).not.toMatch(/\bh-ay-32\b|\bpx-ay-12\b/);
    expect(c).toContain("coarse:h-ay-52");
    expect(c).toContain("coarse:w-ay-52");
  });

  it("md is square 40 and drops px-16", () => {
    render(<IconButton label="M" icon={<i />} />);
    const c = screen.getByRole("button", { name: "M" }).className;
    expect(c).toMatch(/\bw-ay-40\b/);
    expect(c).toMatch(/\bpx-ay-0\b/);
    expect(c).not.toMatch(/\bpx-ay-16\b/);
  });

  it("does not fire when disabled", async () => {
    const onClick = vi.fn();
    render(<IconButton label="Go" icon={<i />} disabled onClick={onClick} />);
    await userEvent.click(screen.getByRole("button", { name: "Go" }));
    expect(onClick).not.toHaveBeenCalled();
  });

  it("reports an empty label in dev", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    render(<IconButton label="" icon={<i />} />);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("forwards the ref", () => {
    const ref = { current: null as HTMLButtonElement | null };
    render(<IconButton ref={ref} label="R" icon={<i />} />);
    expect(ref.current).toBeInstanceOf(HTMLButtonElement);
  });
});
