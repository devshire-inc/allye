import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { Tooltip, TooltipProvider } from "../Tooltip";

describe("Tooltip", () => {
  it("shows on keyboard focus and hides on Escape", async () => {
    const user = userEvent.setup();
    render(
      <TooltipProvider delayDuration={0}>
        <Tooltip content="Full project name">
          <button type="button">Short…</button>
        </Tooltip>
      </TooltipProvider>,
    );
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    await user.tab();
    expect(screen.getByRole("button", { name: /Short/ })).toHaveFocus();
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Full project name");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("shows on hover", async () => {
    const user = userEvent.setup();
    render(
      <TooltipProvider delayDuration={0}>
        <Tooltip content="Hint">
          <button type="button">Target</button>
        </Tooltip>
      </TooltipProvider>,
    );
    await user.hover(screen.getByRole("button", { name: "Target" }));
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Hint");
  });

  it("works without an external provider, with the token animation and shadow", async () => {
    const user = userEvent.setup();
    render(
      <Tooltip content="Alone">
        <button type="button">Solo</button>
      </Tooltip>,
    );
    await user.tab();
    const tip = await screen.findByRole("tooltip");
    expect(tip).toHaveTextContent("Alone");
    const content = tip.closest("[data-radix-popper-content-wrapper]")?.firstElementChild ?? tip;
    expect(content.className).toContain("animate-ay-dim");
    expect(content.className).toContain("shadow-ay-menu");
    expect(content.className).not.toContain("animate-in");
  });

  it("uses the caller-level provider delay instead of adding its own", async () => {
    const user = userEvent.setup();
    render(
      <TooltipProvider delayDuration={0}>
        <Tooltip content="Shared">
          <button type="button">One</button>
        </Tooltip>
      </TooltipProvider>,
    );
    await user.hover(screen.getByRole("button", { name: "One" }));
    // An internal provider (default 700ms delay) would not have opened it yet.
    expect(screen.getByRole("tooltip")).toHaveTextContent("Shared");
  });

  it("supports defaultOpen and a controlled open with onOpenChange", () => {
    const onOpenChange = vi.fn();
    const { rerender } = render(
      <Tooltip content="Open tip" defaultOpen>
        <button>a</button>
      </Tooltip>,
    );
    expect(screen.getAllByText("Open tip").length).toBeGreaterThan(0);
    rerender(
      <Tooltip content="Closed tip" open={false} onOpenChange={onOpenChange}>
        <button>a</button>
      </Tooltip>,
    );
    expect(screen.queryByText("Closed tip")).toBeNull();
  });
});
