import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { Button } from "../Button";
import { buttonVariants } from "../button-variants";

const STRUCTURAL =
  /^(inline-flex|items-center|justify-center|font-semibold|whitespace-nowrap|select-none|border|border-transparent|bg-transparent|bg-current|flex|sr-only|opacity-\d+|scale-\d+|transition-transform|transition-none|cursor-not-allowed)$/;
const isToken = (cls: string) => {
  const base = cls.split(":").pop() as string;
  return /ay(-|$)/.test(base) || STRUCTURAL.test(base) || base === "outline" || /^outline-(\d|offset-\d)$/.test(base);
};

describe("Button", () => {
  it("renders a button that fires onClick", async () => {
    const onClick = vi.fn();
    render(<Button onClick={onClick}>Save</Button>);
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("activates with Enter and Space", async () => {
    const onClick = vi.fn();
    render(<Button onClick={onClick}>Go</Button>);
    screen.getByRole("button").focus();
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(" ");
    expect(onClick).toHaveBeenCalledTimes(2);
  });

  it("defaults to type=button and merges className", () => {
    render(<Button className="custom">Go</Button>);
    const b = screen.getByRole("button", { name: "Go" });
    expect(b).toHaveAttribute("type", "button");
    expect(b).toHaveClass("custom");
  });

  it.each(["primary", "secondary", "ghost", "danger"] as const)(
    "%s uses only tokens and allowed structure",
    (variant) => {
      for (const size of ["sm", "md", "lg"] as const) {
        const classes = buttonVariants({ variant, size }).split(/\s+/);
        for (const cls of classes) expect(isToken(cls), cls).toBe(true);
      }
    },
  );

  it("resolves to the 52 step on coarse pointers (NFR-01)", () => {
    for (const size of ["sm", "md"] as const) {
      expect(buttonVariants({ size })).toContain("coarse:h-ay-52");
    }
    expect(buttonVariants({ size: "lg" })).toContain("h-ay-52");
  });

  it("animates only transform with motion tokens and respects reduced motion (AC-10)", () => {
    const cls = buttonVariants({});
    expect(cls).not.toMatch(/transition-all|transition-colors|\btransition\b(?!-)/);
    expect(cls).toContain("transition-transform");
    expect(cls).toContain("duration-ay-pop");
    expect(cls).toContain("ease-ay");
    expect(cls).toContain("motion-reduce:transition-none");
    expect(cls).toContain("disabled:opacity-50");
    expect(cls).toContain("focus-visible:outline-ay-a");
  });

  it("keeps the exact accessible name when a reason is given, and exposes it as description", () => {
    render(
      <>
        <Button disabled disabledReason="No permission">
          Edit
        </Button>
        <Button disabled disabledReason="Locked">
          Edit
        </Button>
      </>,
    );
    const [a, b] = screen.getAllByRole("button", { name: "Edit" });
    expect(a).toHaveAccessibleDescription("No permission");
    expect(b).toHaveAccessibleDescription("Locked");
    expect(a).toHaveAttribute("aria-disabled", "true");
  });

  it("stays focusable and swallows click and keys when disabled with a reason", async () => {
    const onClick = vi.fn();
    render(
      <Button disabled disabledReason="No permission" onClick={onClick}>
        Edit
      </Button>,
    );
    const b = screen.getByRole("button", { name: "Edit" });
    await userEvent.tab();
    expect(b).toHaveFocus();
    await userEvent.click(b);
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(" ");
    expect(onClick).not.toHaveBeenCalled();
  });

  it("is natively disabled without a reason", async () => {
    const onClick = vi.fn();
    render(
      <Button disabled onClick={onClick}>
        Edit
      </Button>,
    );
    const b = screen.getByRole("button", { name: "Edit" });
    expect(b).toBeDisabled();
    await userEvent.click(b);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("is busy, aria-disabled and inert while loading", async () => {
    const onClick = vi.fn();
    render(
      <Button loading onClick={onClick}>
        Send
      </Button>,
    );
    const b = screen.getByRole("button", { name: "Send" });
    expect(b).toHaveAttribute("aria-busy", "true");
    expect(b).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(b);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("animates the three loading squares with the pulse token", () => {
    render(<Button loading>Send</Button>);
    const squares = screen.getByRole("button", { name: "Send" }).querySelectorAll("span > span");
    expect(squares).toHaveLength(3);
    for (const s of squares) {
      expect(s).toHaveClass("animate-ay-pulse", "motion-reduce:animate-none");
    }
  });

  it("asChild blocked: the child's own onKeyDown is swallowed in capture", () => {
    const childKey = vi.fn();
    render(
      <Button asChild loading>
        <a onKeyDown={childKey}>Go</a>
      </Button>,
    );
    const a = screen.getByText("Go");
    fireEvent.keyDown(a, { key: "Enter" });
    fireEvent.keyDown(a, { key: " " });
    expect(childKey).not.toHaveBeenCalled();
  });

  it("merges a consumer aria-describedby with the reason", () => {
    render(
      <>
        <p id="hint">Hint</p>
        <Button disabled disabledReason="why" aria-describedby="hint">
          X
        </Button>
      </>,
    );
    expect(screen.getByRole("button", { name: "X" })).toHaveAccessibleDescription("Hint why");
  });

  it("renders the leading icon", () => {
    render(<Button leadingIcon={<i data-testid="ic" />}>Add</Button>);
    expect(screen.getByTestId("ic")).toBeInTheDocument();
  });

  it("renders the child element with asChild", () => {
    render(
      <Button asChild>
        <a href="/x">Link</a>
      </Button>,
    );
    const a = screen.getByRole("link", { name: "Link" });
    expect(a).toHaveAttribute("href", "/x");
    expect(a.className).toMatch(/ay-/);
  });

  it("asChild blocked: out of tab order, aria-disabled, child onClick not run", async () => {
    const childClick = vi.fn();
    render(
      <Button asChild loading>
        <a href="#x" onClick={childClick}>
          Link
        </a>
      </Button>,
    );
    const a = screen.getByRole("link", { name: "Link" });
    expect(a).toHaveAttribute("tabindex", "-1");
    expect(a).toHaveAttribute("aria-disabled", "true");
    expect(a).toHaveAttribute("aria-busy", "true");
    await userEvent.click(a);
    expect(childClick).not.toHaveBeenCalled();
  });

  it("forwards the ref", () => {
    const ref = { current: null as HTMLButtonElement | null };
    render(<Button ref={ref}>R</Button>);
    expect(ref.current).toBeInstanceOf(HTMLButtonElement);
  });

  it("asChild with a reason: reason resolves, name stays exact, title/keydown forwarded", async () => {
    const onKeyDown = vi.fn();
    const childClick = vi.fn();
    const { rerender } = render(
      <Button asChild disabled disabledReason="Locked" onKeyDown={onKeyDown}>
        <a onClick={childClick}>Open</a>
      </Button>,
    );
    const a = screen.getByText("Open");
    expect(a).toHaveAccessibleDescription("Locked");
    expect(a).toHaveAttribute("title", "Locked");
    expect(a).toHaveAttribute("aria-disabled", "true");
    a.focus();
    await userEvent.keyboard("{Enter}");
    expect(onKeyDown).not.toHaveBeenCalled();
    rerender(
      <Button asChild onKeyDown={onKeyDown} title="Tip">
        <a href="/x">Open</a>
      </Button>,
    );
    const link = screen.getByRole("link", { name: "Open" });
    expect(link).toHaveAttribute("title", "Tip");
    link.focus();
    await userEvent.keyboard("a");
    expect(onKeyDown).toHaveBeenCalledTimes(1);
  });

  it("composes consumer onClickCapture when not blocked and skips it when blocked", async () => {
    const capture = vi.fn();
    const { rerender } = render(<Button onClickCapture={capture}>Go</Button>);
    await userEvent.click(screen.getByRole("button", { name: "Go" }));
    expect(capture).toHaveBeenCalledTimes(1);
    rerender(
      <Button asChild loading onClickCapture={capture}>
        <a href="#y">Go</a>
      </Button>,
    );
    await userEvent.click(screen.getByRole("link", { name: "Go" }));
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it("preserves a consumer aria-disabled when not blocked", () => {
    render(<Button aria-disabled="true">K</Button>);
    expect(screen.getByRole("button", { name: "K" })).toHaveAttribute("aria-disabled", "true");
  });

  it("danger is a solid red button (prototype destructive style)", () => {
    render(<Button variant="danger">Delete</Button>);
    const cls = screen.getByRole("button", { name: "Delete" }).className;
    expect(cls).toContain("bg-ay-red");
    expect(cls).toContain("text-ay-ar");
    expect(cls).not.toContain("text-ay-bg");
    expect(cls).not.toContain("bg-transparent");
  });
});
